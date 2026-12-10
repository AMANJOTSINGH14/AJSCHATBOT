import crypto from "node:crypto";
import os from "node:os";
import { DisclosureGate, type DataPolicy } from "../core/disclosure";
import { SHUTDOWN, type ApprovalGate } from "../core/harness";
import { runTask } from "../core/orchestrator";
import { connectMcp, type McpToolset } from "../mcp/toolset";
import { createProvider, type ProviderDeps } from "../core/providers/factory";
import { credentialValues } from "../env";
import { connectionForModel, findModelWith } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import { ProviderError } from "../core/types";
import { DEFAULT_SETTINGS, type RunSettings } from "../core/policy";
import type { ToolCall } from "../core/types";
import type { Sandbox } from "../sandbox/docker";
import { DockerSessionSandbox } from "../sandbox/dockerSession";
import { HostSandbox } from "../sandbox/host";
import path from "node:path";
import { describeBoundary, manifestHash, snapshotWorkspace } from "../core/checkpoints";
import { SaveFolderError, saveTurnToOutputDir, snapshotSaveFolder } from "../core/outputDir";
import { fingerprint, forkTurnSnapshot, takeTurnSnapshot } from "../core/editorSnapshot";
import { constraintFor, type Constraint } from "../core/constraints";
import { runProjectChecks, verdictOf, type CheckResult } from "../core/verify";
import { discardsOf, latestAgentTurn, latestBaselineOf, previousTurn, saveTested, snapshotOf } from "../store/editor";
import { compactChat, editorChats } from "./compaction";
import { LiveTextWriter } from "../store/liveText";
import { appPaths } from "../config";
import { dispatchQueuedMessages } from "../server/chat";
import { buildQueuedSnapshot, chatState, claimQueuedSnapshot, refreshPendingContext, type SnapshotRow } from "../server/contextService";
import { contextBudget } from "../core/contextManager";
import type { ModelInfo } from "../core/models";
import { MockSummarizer } from "../core/providers/mockSummarizer";
import type { ModelProvider } from "../core/types";
import { loadAttachment } from "../store/attachments";
import { prepareRunHistory } from "./chatHistory";
import { executeReview, reviewBeforeSave, type SaveDecision } from "./changeReview";
import { turnDiff } from "../core/changeReview";
import { MockJudge } from "../core/providers/mockJudge";
import { addReviewNote, claimQueuedReview, getReview, recoverOrphanedReviews, reviewUsage, type ReviewRow } from "../store/reviews";
import type { RunState } from "../core/journal";
import { appendEvent, getRun, insertCheckpoint, type Db, type RunRow } from "../store/db";
import { HealthGuard } from "../core/providers/healthGuard";
import { loadRoutingConfig } from "../core/router";
import { recordCallFailure, recordCallSuccess } from "../store/routing";
import { attemptFailover, maybeAutoEscalate, resolveTieBreak, tieBreakUsageOf } from "../server/routeService";
import { learnFromTurn, prepareTurnMemory, type PreparedMemory } from "../server/memoryService";
import {
  claimNextRun,
  decideApproval,
  failRun,
  finishRun,
  getApproval,
  HEARTBEAT_MS,
  isCancelRequested,
  markWorkerStopped,
  STALE_AFTER_MS,
  recoverOrphanedRuns,
  registerWorker,
  setRunStatus,
  SqliteJournal,
  upsertApproval,
  workerHeartbeat,
} from "../store/queue";

// The background worker: claims queued runs from SQLite and drives runAgent().
// Runs keep going when the browser closes (the browser only reads the DB).
// If the worker dies, the next worker re-queues orphaned runs and resumes them
// from their saved journal. Read startWorker() first.

export interface WorkerOptions {
  db: Db;
  sandbox: Sandbox;
  /** Take VS Code chats' runs (default true). The hosted service says false: they belong to the local worker. */
  editorRuns?: boolean;
  pollMs?: number;
  concurrency?: number;
  workerId?: string;
  /** A run that has crashed its worker this many times is failed instead of retried. */
  maxAttempts?: number;
  /** Transport/env overrides for live providers (tests inject fake HTTP here). */
  providerDeps?: Omit<ProviderDeps, "gate" | "connection">;
  /** Hosted calls share an operator budget and are charged to the workspace owner. */
  wrapProvider?: (model: ModelInfo, provider: ModelProvider) => ModelProvider;
  /** Test hook: the provider that writes chat summaries (default: the run's own provider; a mock summarizer for scripted models). */
  summarizerFor?: (model: ModelInfo, runProvider: ModelProvider) => ModelProvider | undefined;
  /** Test hook: the provider that judges file changes (default: the run's own provider; a mock judge for scripted models). */
  judgeFor?: (model: ModelInfo, runProvider: ModelProvider) => ModelProvider | undefined;
  /** Backoff base for retried summary calls (ms). */
  retryBackoffMs?: number;
  /** Data folder (for the connection store). Defaults to the folder that holds run directories. */
  dataDir?: string;
  log?: (msg: string) => void;
  /** Test hook: per-call timeout (ms) instead of config/routing.json failover.callTimeoutMs. */
  callTimeoutMs?: number;
  /** Milestone 16: set (with the reason) to turn memory off for this worker's runs (hosted: the operator's choice). */
  memoryDisabled?: string;
  /** Milestone 16: which models the memory extractor may use (hosted people: only the models the admin gave them). */
  memoryModelFilter?: (modelId: string) => boolean;
  /**
   * Milestone 25: finished VS Code turns that are no longer in use share their unchanged files with
   * their starting version (src/worker/compaction.ts). Default true; only in a worker that runs VS Code chats.
   */
  compactFinishedTurns?: boolean;
  /** Milestone 25: how long the worker must have been idle before compaction works (default 3000 ms). */
  compactIdleMs?: number;
}

export interface WorkerHandle {
  id: string;
  /** Stop claiming work; interrupt in-flight runs and re-queue them for the next worker. */
  stop(): Promise<void>;
  activeRunIds(): string[];
}

export function startWorker(opts: WorkerOptions): WorkerHandle {
  const { db, sandbox } = opts;
  const id = opts.workerId ?? `worker-${os.hostname()}-${process.pid}-${crypto.randomBytes(2).toString("hex")}`;
  const pollMs = opts.pollMs ?? 300;
  const concurrency = opts.concurrency ?? 2;
  const maxAttempts = opts.maxAttempts ?? 5;
  const log = opts.log ?? (() => {});
  const active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  let stopping = false;

  // Milestone 25: in the background, one chat at a time, after a VS Code run ends (and once at start
  // for older chats): its finished turns that are no longer in use keep one copy of unchanged files.
  let compaction: Promise<void> = Promise.resolve();
  const compactionQueued = new Set<string>();
  // Only once the worker has been idle a moment: measured at 5,000 files, compacting during a turn
  // slowed its snapshot up to 5x, and starting in the instant between two turns still cost ~20%.
  let lastBusy = Date.now();
  const busy = () => active.size > 0 || Date.now() - lastBusy < (opts.compactIdleMs ?? 3000);
  const compactLater = (runId: string) => {
    if (opts.editorRuns === false || opts.compactFinishedTurns === false || stopping || compactionQueued.has(runId)) return;
    compactionQueued.add(runId);
    compaction = compaction.then(async () => {
      compactionQueued.delete(runId);
      if (stopping) return;
      try {
        await compactChat(db, runId, { shouldStop: () => stopping, shouldPause: busy, log });
      } catch (err) {
        log(`compacting the older turns of ${runId}'s chat failed: ${(err as Error).message}`);
      }
    });
  };

  registerWorker(db, id, process.pid, { editorRuns: opts.editorRuns });
  const recovered = recoverOrphanedRuns(db, id);
  recoverOrphanedReviews(db, id, STALE_AFTER_MS);
  if (recovered.length) log(`re-queued ${recovered.length} orphaned run(s): ${recovered.join(", ")}`);

  type ProviderSetup =
    | { ok: true; model: ModelInfo; settings: RunSettings; provider: ModelProvider; pinned: ReturnType<ConnectionStore["get"]>; pricing: { inputPerMTok: number; outputPerMTok: number } }
    | { ok: false; kind: string; error: string; model?: ModelInfo };

  /** The run's ONE model through its pinned connection and its own disclosure gate (also used for its reviews). */
  const providerForRun = (run: RunRow, emit: (type: string, payload: Record<string, unknown>) => void): ProviderSetup => {
    const connections = new ConnectionStore(db, opts.dataDir ?? path.dirname(path.dirname(run.run_dir)));
    const model = findModelWith(connections, run.model_id);
    if (!model) return { ok: false, kind: "catalog", error: `Model "${run.model_id}" is not in the catalog.` };
    const settings: RunSettings = { ...DEFAULT_SETTINGS, ...JSON.parse(run.settings) };
    // The ONE connection this run is pinned to (key or account). Legacy runs (no connection) use the environment key.
    const pinned = run.connection_id ? connections.get(run.connection_id) : undefined;
    if (run.connection_id && !pinned) return { ok: false, kind: "auth", model, error: "The connection this run was started with was removed. Connect the provider again, then resume the run." };
    const policy: DataPolicy = run.data_policy ? JSON.parse(run.data_policy) : { allowedProviders: [] };
    // One gate per run: only the run's selected provider may receive anything,
    // and only if the run's data policy allows it. Every request is logged.
    const gate = new DisclosureGate({
      provider: model.provider,
      modelId: model.id,
      policy,
      secrets: [...credentialValues(), ...connections.secrets.allValues()],
      onTransmit: (t) => emit("provider_transmission", { ...t }),
      onBlocked: (reason, t) => emit("provider_transmission_blocked", { reason, provider: t.provider, url: t.url }),
    });
    try {
      const provider = createProvider(model, { gate, ...opts.providerDeps, connection: pinned ? { record: pinned, store: connections } : undefined });
      // ChatGPT plan usage counts against the plan's allowance, not per-token API billing.
      const pricing = pinned?.method === "chatgpt_plan" ? { inputPerMTok: 0, outputPerMTok: 0 } : model.pricing;
      return { ok: true, model, settings, provider: guard(model, opts.wrapProvider?.(model, provider) ?? provider, emit), pinned, pricing };
    } catch (err) {
      return { ok: false, kind: err instanceof ProviderError ? err.kind : "unavailable", model, error: (err as Error).message };
    }
  };

  /**
   * Milestone 15: every call gets a timeout and reports its health. A model whose calls keep failing
   * (rate limit / overload / server error / timeout) is skipped by Auto for a while (circuit breaker).
   */
  const routingConfig = loadRoutingConfig();
  const guard = (model: ModelInfo, provider: ModelProvider, emit: (type: string, payload: Record<string, unknown>) => void): ModelProvider => {
    const fo = routingConfig.failover;
    return new HealthGuard(provider, {
      timeoutMs: opts.callTimeoutMs ?? (model.capabilities.reasoning ? fo.reasoningCallTimeoutMs : fo.callTimeoutMs),
      onSuccess: () => recordCallSuccess(db, model.id),
      onFailure: (err) => {
        const row = recordCallFailure(db, model.id, err.message, fo.breaker);
        if (row.consecutive_failures === fo.breaker.failures) {
          emit("circuit_opened", { modelId: model.id, failures: row.consecutive_failures, openMs: fo.breaker.openMs, lastError: err.message, note: `Auto skips ${model.id} for ${Math.round(fo.breaker.openMs / 1000)} s after ${row.consecutive_failures} failed calls in a row.` });
        }
      },
    });
  };

  /** A provider for another model (the tie-breaker, the memory extractor), with its OWN disclosure gate under the run's data-sharing policy. */
  const providerForModel = (run: RunRow, model: ModelInfo, connectionId: string | undefined, emit: (type: string, payload: Record<string, unknown>) => void, purpose = "route_tiebreak"): ModelProvider => {
    const connections = new ConnectionStore(db, opts.dataDir ?? path.dirname(path.dirname(run.run_dir)));
    const policy: DataPolicy = run.data_policy ? JSON.parse(run.data_policy) : { allowedProviders: [] };
    const gate = new DisclosureGate({
      provider: model.provider,
      modelId: model.id,
      policy,
      secrets: [...credentialValues(), ...connections.secrets.allValues()],
      onTransmit: (t) => emit("provider_transmission", { ...t, purpose }),
      onBlocked: (reason, t) => emit("provider_transmission_blocked", { reason, provider: t.provider, url: t.url }),
    });
    const record = connectionId ? connections.get(connectionId) : undefined;
    const provider = createProvider(model, { gate, ...opts.providerDeps, connection: record ? { record, store: connections } : undefined });
    return guard(model, opts.wrapProvider?.(model, provider) ?? provider, emit);
  };
  const pathsFor = (run: RunRow) => appPaths(opts.dataDir ?? path.dirname(path.dirname(run.run_dir)));

  /** After a pause: an Auto run whose model kept failing continues on the same-tier failover model. */
  const tryFailover = (run: RunRow) => {
    try {
      const r = attemptFailover(db, pathsFor(run), run.id);
      if (r.to) log(`run ${run.id} failed over to ${r.to}: ${r.reason}`);
    } catch (err) {
      log(`failover check for ${run.id} failed: ${(err as Error).message}`);
    }
  };

  /**
   * Milestone 19, second opinion: the model you picked, through its provider's ready connection.
   * Only that provider may receive anything (asking for it is your consent for this one review).
   */
  const providerForReviewer = (run: RunRow, reviewerId: string, emit: (type: string, payload: Record<string, unknown>) => void): ProviderSetup => {
    const connections = new ConnectionStore(db, opts.dataDir ?? path.dirname(path.dirname(run.run_dir)));
    const model = findModelWith(connections, reviewerId);
    if (!model) return { ok: false, kind: "catalog", error: `Model "${reviewerId}" is not in the catalog.` };
    const conn = connectionForModel(connections, model);
    if (!conn.available) return { ok: false, kind: "unavailable", model, error: conn.reason };
    return providerForRun({ ...run, model_id: model.id, provider: model.provider, connection_id: conn.connection?.id ?? null, data_policy: JSON.stringify({ allowedProviders: [model.provider] }) }, emit);
  };

  const judgeFor = (model: ModelInfo, provider: ModelProvider): ModelProvider =>
    opts.judgeFor?.(model, provider) ?? (model.provider === "mock" ? new MockJudge(`${model.id} (mock judge)`) : provider);

  /** "Review changes" after a reply: read-only, never touches any file. Its call counts in the turn's totals. */
  const activeReviews = new Map<number, { controller: AbortController; done: Promise<void> }>();
  const processReview = async (claimed: ReviewRow, controller: AbortController) => {
    const emit = (type: string, payload: Record<string, unknown>) => appendEvent(db, claimed.run_id, { type, payload });
    const fail = (error: string) => {
      db.prepare(`UPDATE change_reviews SET status='failed', error=?, finished_at=? WHERE id=?`).run(error, new Date().toISOString(), claimed.id);
      emit("change_review_failed", { reviewId: claimed.id, trigger: claimed.trigger, error, calls: 0 });
    };
    try {
      const run = getRun(db, claimed.run_id);
      if (!run) return void db.prepare(`DELETE FROM change_reviews WHERE id=?`).run(claimed.id);
      const diff = turnDiff(run.baseline, run.workspace);
      if (diff.hash !== claimed.diff_hash) return fail("This turn's files changed after the review was requested; request it again.");
      const setup = claimed.reviewer ? providerForReviewer(run, claimed.reviewer, emit) : providerForRun(run, emit);
      if (!setup.ok) return fail(claimed.reviewer ? `The second opinion can't use ${claimed.reviewer}: ${setup.error}` : `The review can't use this turn's model: ${setup.error}`);
      await executeReview(
        {
          db,
          run,
          model: setup.model,
          judge: judgeFor(setup.model, setup.provider),
          pricing: setup.pricing,
          settings: setup.settings,
          remainingUsd: setup.settings.maxCostUsd - run.cost_usd,
          signal: controller.signal,
          emit,
          retryBackoffMs: opts.retryBackoffMs,
        },
        claimed,
        diff,
      );
    } catch (err) {
      fail(`Worker error: ${(err as Error).message}`);
    } finally {
      // Whatever this attempt spent (also if it was interrupted) is added to the turn's totals.
      const after = getReview(db, claimed.id);
      if (after) {
        const d = { calls: after.calls - claimed.calls, i: after.input_tokens - claimed.input_tokens, o: after.output_tokens - claimed.output_tokens, c: after.cost_usd - claimed.cost_usd };
        if (d.calls || d.i || d.o || d.c) db.prepare(`UPDATE runs SET model_calls=model_calls+?, input_tokens=input_tokens+?, output_tokens=output_tokens+?, cost_usd=cost_usd+? WHERE id=?`).run(d.calls, d.i, d.o, d.c, claimed.run_id);
      }
    }
  };

  /** Milestone 12: a context snapshot that needs the compactor, with the chat's own model, connection and spend limit. */
  let snapshotBusy = false;
  let contextRun: Promise<void> = Promise.resolve();
  const processSnapshot = async (row: SnapshotRow) => {
    const root = getRun(db, row.root_id);
    const paths = appPaths(opts.dataDir ?? (root ? path.dirname(path.dirname(root.run_dir)) : process.cwd()));
    let latest: RunRow | undefined;
    try {
      latest = chatState(db, paths, row.root_id, row.upto_turn_id).latest;
    } catch (err) {
      db.prepare(`UPDATE context_snapshots SET status='failed', error=?, finished_at=? WHERE id=?`).run((err as Error).message, new Date().toISOString(), row.id);
      return;
    }
    const emit = (type: string, payload: Record<string, unknown>) => appendEvent(db, latest!.id, { type, payload });
    const setup = providerForRun(latest, emit);
    if (!setup.ok) {
      db.prepare(`UPDATE context_snapshots SET status='failed', error=?, finished_at=? WHERE id=?`).run(`The chat's model can't be used to compact the context: ${setup.error}`, new Date().toISOString(), row.id);
      return;
    }
    const summarizer =
      opts.summarizerFor?.(setup.model, setup.provider) ??
      (setup.model.provider === "mock"
        ? new MockSummarizer(`${setup.model.id} (mock summarizer)`, contextBudget({ contextWindow: setup.model.contextWindow, maxOutputTokens: setup.model.maxOutputTokens }, setup.settings).inputLimit)
        : setup.provider);
    const built = await buildQueuedSnapshot(db, paths, row, {
      summarizer,
      pricing: setup.pricing,
      remainingUsd: () => setup.settings.maxCostUsd,
      retryBackoffMs: opts.retryBackoffMs,
      onCall: (e) => emit("context_snapshot_call", { snapshotId: row.id, ...e, modelId: setup.model.id }),
    });
    emit("context_snapshot_built", { snapshotId: row.id, status: built.status, tokens: built.tokens, calls: built.calls, costUsd: built.cost_usd, error: built.error ?? undefined });
  };
  const contextTick = async () => {
    if (snapshotBusy) return;
    snapshotBusy = true;
    try {
      for (let row = claimQueuedSnapshot(db, id); row; row = claimQueuedSnapshot(db, id)) await processSnapshot(row);
      const any = db.prepare(`SELECT 1 FROM runs LIMIT 1`).get() as unknown;
      if (any) {
        const sample = db.prepare(`SELECT run_dir FROM runs LIMIT 1`).get() as { run_dir: string };
        await refreshPendingContext(db, appPaths(opts.dataDir ?? path.dirname(path.dirname(sample.run_dir))));
      }
    } catch (err) {
      log(`context snapshot error: ${(err as Error).message}`);
    } finally {
      snapshotBusy = false;
    }
  };

  const executeRun = async (run: RunRow, controller: AbortController) => {
    const emit = (type: string, payload: Record<string, unknown>) => appendEvent(db, run.id, { type, payload });
    let commandRunner: Sandbox = sandbox;
    // Milestone 18: the reply text while the model writes it (shown live in VS Code).
    const liveText = new LiveTextWriter(db, run.id);
    try {
      if (run.attempts > maxAttempts) {
        failRun(db, run.id, `Run was interrupted ${run.attempts - 1} times; giving up to avoid a crash loop.`);
        return;
      }
      // Milestone 17: "Re-run checks on my files": no model at all, only the project's checks.
      if (run.check_only) return await executeCheckOnly(run, controller, emit);
      // Milestone 15: Auto couldn't classify this message locally → a small model judges it now,
      // before anything else is sent; the run may move to another model (it hasn't started yet).
      try {
        const usage = await resolveTieBreak(db, pathsFor(run), run.id, { providerFor: (m, c) => providerForModel(run, m, c, emit), signal: controller.signal });
        if (usage) run = getRun(db, run.id)!;
      } catch (err) {
        if (controller.signal.aborted) throw err;
        emit("route_tiebreak_skipped", { note: `tie-breaker error: ${(err as Error).message}; the provisional choice stands` });
      }
      const setup = providerForRun(run, emit);
      if (!setup.ok) {
        if (setup.kind === "catalog") failRun(db, run.id, setup.error);
        else pauseRun(db, run.id, setup.kind, setup.error, emit, setup.model!);
        return;
      }
      const { model, settings, provider } = setup;
      // Where the agent's commands run (VS Code chats can choose): the locked per-command sandbox,
      // this computer, or one Docker container for the reply. Automatic checks always use `sandbox`.
      commandRunner = runnerFor(run.id, settings);
      const sb = await commandRunner.status();
      emit("worker_claimed", { workerId: id, attempt: run.attempts, sandbox: { available: sb.available, detail: sb.detail } });
      if (!sb.available) {
        emit("sandbox_unavailable", {
          detail: sb.detail,
          effect: "File tools still work on the workspace copy, but every command (generated code) will be refused.",
        });
      }

      // "Empty folder" turns start from what is ACTUALLY in the save folder now (the user's own edits
      // since the last turn included). Taken once per turn: a resumed turn keeps its snapshot.
      if (run.output_dir && !run.output_snapshot) {
        const started = db.prepare(`SELECT 1 FROM run_state WHERE run_id=? UNION SELECT 1 FROM agent_state WHERE run_id=? LIMIT 1`).get(run.id, run.id);
        if (started) {
          // The agent already worked on this turn (started before this feature existed): never replace its workspace.
          db.prepare(`UPDATE runs SET output_snapshot=? WHERE id=?`).run(JSON.stringify({ skipped: "turn already started" }), run.id);
        } else {
          try {
            const info = snapshotSaveFolder(run.output_dir, run.baseline, run.workspace);
            db.prepare(`UPDATE runs SET output_snapshot=? WHERE id=?`).run(JSON.stringify({ at: new Date().toISOString(), ...info }), run.id);
            emit("save_folder_snapshot", { outputDir: run.output_dir, files: info.files, bytes: info.bytes, note: "This turn starts from the save folder as it is now, including your own edits." });
          } catch (err) {
            if (!(err instanceof SaveFolderError)) throw err;
            emit("save_folder_unavailable", { outputDir: run.output_dir, error: err.message });
            db.prepare(`UPDATE runs SET status='paused', paused_reason=?, pause_kind='save_folder', worker_id=NULL, worker_pid=NULL WHERE id=?`).run(err.message, run.id);
            log(`run ${run.id} paused: save folder unavailable`);
            return;
          }
        }
      }

      // Milestone 17: VS Code chats start every turn from a frozen snapshot of the folder's SAVED files
      // (your edits since the last turn included); the agent's unapplied changes from its previous turn
      // are carried forward only for files you didn't touch. Taken once per turn: a resumed turn keeps it.
      if (run.editor_folder && !run.editor_snapshot) {
        const started = db.prepare(`SELECT 1 FROM run_state WHERE run_id=? UNION SELECT 1 FROM agent_state WHERE run_id=? LIMIT 1`).get(run.id, run.id);
        if (started) {
          db.prepare(`UPDATE runs SET editor_snapshot=? WHERE id=?`).run(JSON.stringify({ skipped: "turn already started" }), run.id);
        } else if (!(await takeEditorSnapshot(run, emit))) return;
      }

      const pricing = setup.pricing;

      // Follow-up turns (Milestone 10): the earlier conversation, sized for THIS model, reusing the
      // chat's saved summary; summarized with this run's own model/connection/gate/spend limit only if needed.
      const summarizer =
        opts.summarizerFor?.(model, provider) ??
        (model.provider === "mock"
          ? new MockSummarizer(`${model.id} (mock summarizer)`, contextBudget({ contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens }, settings).inputLimit)
          : provider);
      const attachment = loadAttachment(db, "run_id", run.id);
      const prior = await prepareRunHistory({ db, run, model, attachment, summarizer, pricing, settings, signal: controller.signal, emit, retryBackoffMs: opts.retryBackoffMs });
      if (!prior.ok) {
        if (prior.status === "interrupted") {
          db.prepare(`UPDATE runs SET status='queued', worker_id=NULL, worker_pid=NULL WHERE id=?`).run(run.id);
          log(`run ${run.id} interrupted while preparing chat history; re-queued`);
          return;
        }
        if (prior.status === "paused") {
          pauseRun(db, run.id, prior.errorKind ?? "unavailable", prior.error, emit, model);
          tryFailover(run);
          return;
        }
        finishRun(db, run.id, {
          status: prior.status,
          finalText: prior.status === "budget_exceeded" ? `Stopped: ${prior.error}` : "",
          error: prior.status === "budget_exceeded" ? undefined : prior.error,
          usage: { inputTokens: prior.usage.inputTokens, outputTokens: prior.usage.outputTokens },
          costUsd: prior.usage.costUsd,
          steps: 0,
          modelCalls: prior.usage.calls,
        });
        log(`run ${run.id} stopped before starting: ${prior.status}`);
        return;
      }

      // Optional read-only MCP tools, only when this run asked for them.
      let mcp: McpToolset | undefined;
      if (settings.mcp) {
        try {
          mcp = await connectMcp();
          emit("mcp_connected", { servers: mcp.servers, tools: mcp.specs.map((s) => s.name) });
        } catch (err) {
          emit("mcp_unavailable", { error: (err as Error).message, effect: "The run continues without MCP tools." });
        }
      }

      // Milestone 16: saved memory for this turn (frozen part + this message's part) and the past-chat search.
      let memory: PreparedMemory | undefined;
      try {
        memory = prepareTurnMemory(db, pathsFor(run), run.id, { disabled: opts.memoryDisabled });
      } catch (err) {
        emit("memory_unavailable", { error: (err as Error).message, effect: "This turn runs without saved memory." });
      }

      // The orchestrator picks direct or team and drives every role with this ONE provider.
      const outcome = await runTask({
        task: run.task,
        provider,
        pricing,
        // Summary calls for this turn already used part of its spend limit.
        settings: prior.usage.costUsd > 0 ? { ...settings, maxCostUsd: Math.max(0, settings.maxCostUsd - prior.usage.costUsd) } : settings,
        history: prior.history,
        attachment,
        sandbox: commandRunner,
        checkSandbox: sandbox,
        runDir: run.run_dir,
        baseline: run.baseline,
        workspace: run.workspace,
        signal: controller.signal,
        emit,
        // Only VS Code chats show the text while it's written, so only they ask providers to stream
        // (other runs keep exactly the requests they always sent).
        onTextDelta: run.editor_folder ? (requestId, delta) => liveText.push(requestId, delta) : undefined,
        journalFor: (scope) => new SqliteJournal(db, run.id, scope),
        approvalsFor: (scope) => new DbApprovalGate(db, run.id, scope),
        state: {
          load: () => {
            const row = db.prepare(`SELECT orchestration FROM runs WHERE id=?`).get(run.id) as { orchestration: string | null };
            return row.orchestration ? JSON.parse(row.orchestration) : undefined;
          },
          save: (s) => db.prepare(`UPDATE runs SET orchestration=? WHERE id=?`).run(JSON.stringify(s), run.id),
        },
        teamCapable: model.teamCapable,
        chatOnly: run.source_kind === "chat",
        constraints: run.constraints ? JSON.parse(run.constraints) : [],
        contextLimits: { contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens },
        // Editor chats skip per-step checkpoints (each re-reads the whole copy); Compare comes to the editor in M19.
        onCheckpoint: run.editor_folder ? undefined : (state) => saveCheckpoint(db, run, state, emit),
        onChecksRun: run.editor_folder ? (label, checks) => recordTested(run, label, "agent", checks, emit) : undefined,
        alwaysVerify: Boolean(run.comparison_id),
        mcp,
        memory: memory?.blocks,
        pastChats: memory?.pastChats,
      }).finally(() => mcp?.close());

      if (outcome.status === "interrupted") {
        // Graceful shutdown: hand the run back to the queue to resume later.
        db.prepare(`UPDATE runs SET status='queued', worker_id=NULL, worker_pid=NULL WHERE id=?`).run(run.id);
        log(`run ${run.id} interrupted for shutdown; re-queued`);
        return;
      }
      // "Review before saving" (Milestone 11, only when the user asked for it on THIS message):
      // one judge call on the final diff (or the Team reviewer's verdict on that exact diff) BEFORE
      // anything is published. Not a Pass → nothing is saved; the user decides.
      let decision: SaveDecision = { publish: true };
      if (run.output_dir && outcome.status !== "paused" && run.review_before_save) {
        const spent = outcome.costUsd + prior.usage.costUsd + reviewUsage(db, run.id).costUsd;
        decision = await reviewBeforeSave({
          db,
          run: getRun(db, run.id)!, // fresh: the recorded checks are in its orchestration state now
          model,
          judge: judgeFor(model, provider),
          pricing,
          settings,
          remainingUsd: settings.maxCostUsd - spent,
          signal: controller.signal,
          emit,
          retryBackoffMs: opts.retryBackoffMs,
          finalReply: outcome.finalText,
          status: outcome.status,
          workerId: id,
        });
        if ("interrupted" in decision) {
          db.prepare(`UPDATE runs SET status='queued', worker_id=NULL, worker_pid=NULL WHERE id=?`).run(run.id);
          log(`run ${run.id} interrupted during its change review; re-queued`);
          return;
        }
      }
      // "Empty folder" projects: copy this turn's changes into the folder the user chose. Done
      // BEFORE finishRun so a crash in between re-runs it (the save is idempotent). Every finished
      // turn is saved (also failed/cancelled ones) so the folder always matches what the next
      // message builds on; a paused run saves when it finishes later. Files the user changed in the
      // folder during the turn are never overwritten (conflict), also after a passing review.
      if (run.output_dir && outcome.status !== "paused") {
        if (decision.publish) saveToOutputDir(db, run, outcome.status, emit, decision.reviewId);
        else holdSave(db, run, decision.reason, decision.reviewId, emit);
      }
      // Milestone 24: a new project started from the website: the same save, into the chat's folder on this computer.
      // (Read fresh: the snapshot was recorded after this run was claimed.)
      const fresh = run.editor_folder ? getRun(db, run.id) ?? run : run;
      if (savesToEditorFolder(fresh) && outcome.status !== "paused") saveToEditorFolder(fresh, outcome.status, emit);
      // Summary, review and tie-breaker calls count in the turn's totals (calls, tokens, cost).
      const reviews = reviewUsage(db, run.id);
      const tieBreak = tieBreakUsageOf(getRun(db, run.id) ?? run);
      for (const extra of [prior.usage, reviews, ...(tieBreak ? [tieBreak] : [])]) {
        if (!extra.calls) continue;
        outcome.usage = { inputTokens: outcome.usage.inputTokens + extra.inputTokens, outputTokens: outcome.usage.outputTokens + extra.outputTokens };
        outcome.costUsd += extra.costUsd;
        outcome.modelCalls += extra.calls;
      }
      finishRun(db, run.id, outcome);
      log(`run ${run.id} finished: ${outcome.status}`);
      if (outcome.status !== "paused") {
        // Milestone 16: after the reply is visible: what to remember from the user's message (one cheap call at most).
        try {
          await learnFromTurn(db, pathsFor(run), run.id, {
            providerFor: (m, c) => providerForModel(run, m, c, emit, "memory_extract"),
            signal: controller.signal,
            allowModel: opts.memoryModelFilter,
          });
        } catch (err) {
          log(`memory update for ${run.id} failed: ${(err as Error).message}`);
        }
      }
      if (outcome.status === "paused") tryFailover(run);
      else {
        // Opt-in: failed checks → one automatic retry on a stronger model (within the user's limit).
        try {
          const r = maybeAutoEscalate(db, pathsFor(run), run.id);
          if (r.runId) log(`run ${run.id}: automatic retry on a stronger model as ${r.runId}`);
        } catch (err) {
          log(`automatic retry for ${run.id} failed: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      const emitFailed = (type: string, payload: Record<string, unknown>) => appendEvent(db, run.id, { type, payload });
      if (run.output_dir && run.review_before_save) holdSave(db, run, "The reply stopped with an error before its changes could be reviewed. Nothing was saved to your folder.", undefined, emitFailed);
      else if (run.output_dir) saveToOutputDir(db, run, "failed", emitFailed);
      else if (run.editor_folder && savesToEditorFolder(getRun(db, run.id) ?? run)) saveToEditorFolder(getRun(db, run.id) ?? run, "failed", emitFailed);
      failRun(db, run.id, `Worker error: ${(err as Error).message}`);
      log(`run ${run.id} crashed: ${(err as Error).stack}`);
    } finally {
      liveText.close();
      if (commandRunner !== sandbox) await commandRunner.dispose?.().catch(() => undefined);
    }
  };

  const hostSandbox = new HostSandbox();
  const runnerFor = (runId: string, settings: RunSettings): Sandbox =>
    settings.commands === "computer" ? new HostSandbox() : settings.commands === "docker" ? new DockerSessionSandbox(runId) : sandbox; // one per reply: its background programs stop with it

  /** Milestone 17: the turn's frozen snapshot of the live folder. False = the run was paused (folder unusable). */
  const takeEditorSnapshot = async (run: RunRow, emit: (type: string, payload: Record<string, unknown>) => void, carry = true): Promise<boolean> => {
    const folder = run.editor_folder!;
    const exclude = [pathsFor(run).dataDir];
    emit("editor_snapshot_started", { folder, note: run.alternative_of ? "Preparing the files the turn started with (your folder isn't read)." : "Copying your saved files for this turn." });
    try {
      const prevAgent = carry && !run.alternative_of ? (() => {
        const prev = previousTurn(db, run.id);
        return prev ? latestAgentTurn(db, prev.id) : null;
      })() : null;
      // Milestone 19: an alternative of a turn starts from exactly that turn's starting files.
      const original = run.alternative_of ? getRun(db, run.alternative_of) : undefined;
      const originalSnap = original ? snapshotOf(original) : null;
      if (run.alternative_of && (!original || !originalSnap?.at)) throw new Error("The turn this alternative starts from has no snapshot.");
      // Milestone 20: an earlier unapplied change is never carried into a file this turn may not change.
      const ledger: Constraint[] = run.constraints ? JSON.parse(run.constraints) : [];
      const protectedBy = (rel: string): string | null => {
        const c = constraintFor(ledger, rel);
        if (!c) return null;
        return c.source === "lock" ? "it is locked for the agent (unlock it to continue from that change)" : `it is protected by the rule ${c.id} ("${c.text}")`;
      };
      const result = original && originalSnap
        ? await forkTurnSnapshot({
            original: { runId: original.id, baseline: original.baseline, snapshot: originalSnap },
            carriedFrom: originalSnap.fromRunId ? getRun(db, originalSnap.fromRunId)?.workspace : undefined,
            baseline: run.baseline,
            workspace: run.workspace,
            protectedBy,
          })
        : await takeTurnSnapshot({
            folder,
            baseline: run.baseline,
            workspace: run.workspace,
            previous: prevAgent ? { runId: prevAgent.id, baseline: prevAgent.baseline, workspace: prevAgent.workspace } : undefined,
            discarded: prevAgent ? discardsOf(db, prevAgent.id) : undefined,
            exclude,
            linkFrom: latestBaselineOf(db, folder, run.id) ?? undefined,
            protectedBy,
          });
      db.prepare(`UPDATE runs SET editor_snapshot=? WHERE id=?`).run(JSON.stringify(result), run.id);
      emit("editor_snapshot", {
        ...result,
        note: (result.forkOf
          ? `This alternative starts from exactly the same files as the turn it is an alternative of (${result.files} file${result.files === 1 ? "" : "s"}, ${(result.ms / 1000).toFixed(1)} s).`
          : `This turn starts from your saved files (${result.files} file${result.files === 1 ? "" : "s"}${result.linked ? `, ${result.copied} copied, ${result.linked} unchanged since the last snapshot` : ""}, ${(result.ms / 1000).toFixed(1)} s).`) +
          (result.carried.length ? ` Continued the agent's unapplied changes to ${result.carried.join(", ")}.` : "") +
          (result.dropped.length ? ` Not continued: ${result.dropped.map((d) => `${d.path} (${d.reason})`).join("; ")}.` : ""),
      });
      return true;
    } catch (err) {
      const reason = `Couldn't snapshot the folder ${folder}: ${(err as Error).message}. Fix the folder, then press Retry.`;
      emit("editor_snapshot_failed", { folder, error: (err as Error).message });
      db.prepare(`UPDATE runs SET status='paused', paused_reason=?, pause_kind='editor_folder', worker_id=NULL, worker_pid=NULL WHERE id=?`).run(reason, run.id);
      log(`run ${run.id} paused: editor folder unusable`);
      return false;
    }
  };

  /** Milestone 17: fingerprint exactly the files the checks just ran on. */
  const recordTested = (run: RunRow, label: string, kind: "agent" | "yours", checks: CheckResult[], emit: (type: string, payload: Record<string, unknown>) => void) => {
    // "Tested" means a check command actually ran (passed or failed). File comparisons alone, or
    // commands that couldn't run (no Docker), are not tests: the turn stays "not tested".
    const executed = checks.filter((c) => c.command && ["passed", "failed", "preexisting_failure"].includes(c.status));
    if (!executed.length) {
      db.prepare(`UPDATE runs SET tested=NULL WHERE id=?`).run(run.id);
      emit("not_tested", { label, reason: checks.length ? "No check command could run (see the checks above)." : "No checks found for this project." });
      return;
    }
    try {
      const snap = getRun(db, run.id)?.editor_snapshot;
      const git = snap ? Boolean(JSON.parse(snap).git) : false;
      const files = fingerprint(run.workspace, run.editor_folder!, git, { exclude: [pathsFor(run).dataDir] });
      saveTested(db, run.id, {
        at: new Date().toISOString(),
        label,
        kind,
        verdict: verdictOf(checks),
        checks: checks.map((c) => ({ label: c.label, status: c.status, command: c.command })),
        files,
      });
      emit("tested_recorded", { label, kind, files: Object.keys(files).length, verdict: verdictOf(checks) });
    } catch (err) {
      emit("tested_record_failed", { error: (err as Error).message });
    }
  };

  /** Milestone 17: "Re-run checks on my files": a snapshot of the saved files, the project's checks, nothing else ($0, no model). */
  const executeCheckOnly = async (run: RunRow, controller: AbortController, emit: (type: string, payload: Record<string, unknown>) => void) => {
    const sb = await sandbox.status();
    emit("worker_claimed", { workerId: id, attempt: run.attempts, sandbox: { available: sb.available, detail: sb.detail } });
    if (!(await takeEditorSnapshot(run, emit, false))) return;
    const settings: RunSettings = { ...DEFAULT_SETTINGS, ...JSON.parse(run.settings) };
    emit("verification_started", { label: "your saved files" });
    // You asked for this check run yourself, so with "this computer" it runs on this computer.
    const checks = await runProjectChecks({ dir: run.workspace, sandbox: settings.commands === "computer" ? hostSandbox : sandbox, timeoutMs: settings.commandTimeoutMs, signal: controller.signal });
    for (const c of checks) emit("check_result", { ...c, output: c.output?.slice(-1500), round: "your saved files" });
    if (controller.signal.aborted && controller.signal.reason === SHUTDOWN) {
      db.prepare(`UPDATE runs SET status='queued', worker_id=NULL, worker_pid=NULL WHERE id=?`).run(run.id);
      return;
    }
    const verdict = verdictOf(checks);
    if (checks.length) recordTested(run, "your saved files", "yours", checks, emit);
    const line: Record<string, string> = {
      verified: "All checks passed on your saved files.",
      checks_failed: "Some checks failed on your saved files.",
      unverified: "The checks could not all run (see below), so your files are not verified.",
      not_applicable: "No checks found for this project (Runback can run Node tests and npm scripts), so your files are not tested.",
    };
    const finalText = [line[verdict], ...checks.map((c) => `- ${c.status.toUpperCase()}: ${c.label}${c.command ? ` (\`${c.command}\`)` : ""}: ${c.detail}`)].join("\n");
    db.prepare(`UPDATE runs SET orchestration=? WHERE id=?`).run(
      JSON.stringify({ strategy: "direct", reason: "Re-run checks on your saved files (no model).", phase: "done", modelId: run.model_id, roles: {}, checks, verdict }),
      run.id,
    );
    emit("run_finished", { status: verdict === "checks_failed" ? "checks_failed" : "succeeded", verdict, steps: 0, modelCalls: 0, costUsd: 0 });
    finishRun(db, run.id, { status: controller.signal.aborted ? "cancelled" : verdict === "checks_failed" ? "checks_failed" : "succeeded", finalText, usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, steps: 0, modelCalls: 0 });
  };

  const tick = () => {
    if (stopping) return;
    // Messages sent while a reply was running go out now that it has finished (in order, one turn each).
    for (const runId of dispatchQueuedMessages(db, (root) => appPaths(opts.dataDir ?? path.dirname(path.dirname(root.run_dir))))) log(`queued message sent as ${runId}`);
    // Portable chat context: snapshots that need compaction, and refreshes after a pending reply.
    if (!snapshotBusy) contextRun = contextTick();
    // "Review changes" requests (one at a time per worker; they never block runs).
    while (activeReviews.size < 1) {
      const claimed = claimQueuedReview(db, id);
      if (!claimed) break;
      const controller = new AbortController();
      const done = processReview(claimed, controller).finally(() => activeReviews.delete(claimed.id));
      activeReviews.set(claimed.id, { controller, done });
    }
    while (active.size < concurrency) {
      const run = claimNextRun(db, id, process.pid, { editorRuns: opts.editorRuns });
      if (!run) break;
      log(`claimed ${run.id} (attempt ${run.attempts})`);
      const controller = new AbortController();
      if (run.cancel_requested) controller.abort("cancel");
      lastBusy = Date.now();
      const done = executeRun(run, controller).finally(() => {
        active.delete(run.id);
        lastBusy = Date.now();
        if (run.editor_folder) compactLater(run.id);
      });
      active.set(run.id, { controller, done });
    }
  };

  const heartbeat = () => {
    workerHeartbeat(db, id, [...active.keys()]);
    for (const [runId, { controller }] of active) {
      if (!controller.signal.aborted && isCancelRequested(db, runId)) controller.abort("cancel");
    }
  };

  let recoverCounter = 0;
  const pollTimer = setInterval(() => {
    try {
      tick();
      if (++recoverCounter % 20 === 0) {
        recoverOrphanedRuns(db, id);
        recoverOrphanedReviews(db, id, STALE_AFTER_MS);
      }
    } catch (err) {
      log(`poll error: ${(err as Error).message}`);
    }
  }, pollMs);
  const heartbeatTimer = setInterval(() => {
    try {
      heartbeat();
    } catch (err) {
      log(`heartbeat error: ${(err as Error).message}`);
    }
  }, HEARTBEAT_MS);
  tick();
  try {
    for (const chat of editorChats(db)) compactLater(chat);
  } catch (err) {
    log(`listing VS Code chats to compact failed: ${(err as Error).message}`);
  }

  return {
    id,
    activeRunIds: () => [...active.keys()],
    async stop() {
      stopping = true;
      clearInterval(pollTimer);
      for (const { controller } of [...active.values(), ...activeReviews.values()]) controller.abort(SHUTDOWN);
      await Promise.all([...active.values(), ...activeReviews.values()].map((a) => a.done));
      await contextRun;
      await compaction; // it stops between files
      clearInterval(heartbeatTimer);
      markWorkerStopped(db, id);
    },
  };
}

/** Milestone 24: a VS Code chat of a new project from the website (not another model's try of a turn: you choose those). */
function savesToEditorFolder(run: RunRow): boolean {
  if (!run.editor_folder || run.alternative_of || !run.editor_snapshot) return false;
  try {
    return (JSON.parse(run.settings) as { saveToFolder?: boolean }).saveToFolder === true;
  } catch {
    return false;
  }
}

/** Each finished turn of such a chat goes into its folder on this computer; files changed there since the turn started are kept (conflicts). */
function saveToEditorFolder(run: RunRow, status: string, emit: (type: string, payload: Record<string, unknown>) => void): void {
  try {
    const r = saveTurnToOutputDir(run.baseline, run.workspace, run.editor_folder!);
    emit("saved_to_folder", { ...r, status });
  } catch (err) {
    emit("save_to_folder_failed", { outputDir: run.editor_folder, error: (err as Error).message, effect: "The turn's files are still in Runback's copy: review and apply them in VS Code." });
  }
}

function saveToOutputDir(db: Db, run: RunRow, status: string, emit: (type: string, payload: Record<string, unknown>) => void, reviewId?: number): void {
  try {
    const r = saveTurnToOutputDir(run.baseline, run.workspace, run.output_dir!);
    emit("saved_to_folder", { ...r, status, reviewId });
    if (run.review_before_save) {
      db.prepare(`UPDATE runs SET save_state=? WHERE id=?`).run(JSON.stringify({ state: "saved", at: new Date().toISOString(), reviewId, result: { written: r.written, deleted: r.deleted, conflicts: r.conflicts, unchanged: r.unchanged } }), run.id);
    }
    // A passing review never overrides the user's own edits: report what was kept.
    if (reviewId !== undefined && r.conflicts.length) addReviewNote(db, reviewId, `Saved, except ${r.conflicts.join(", ")}: you changed ${r.conflicts.length === 1 ? "it" : "them"} in the folder while this reply ran, so your version was kept. AJS's version is in Proposed changes and the patch.`);
  } catch (err) {
    emit("save_to_folder_failed", {
      outputDir: run.output_dir,
      error: (err as Error).message,
      effect: "The turn's files are still in AJS's copy (Files tab / .patch); nothing in your folder was changed.",
    });
  }
}

/** The turn's changes stay in AJS's copy (Proposed changes / patch); the user decides whether to save them. */
function holdSave(db: Db, run: RunRow, reason: string, reviewId: number | undefined, emit: (type: string, payload: Record<string, unknown>) => void): void {
  db.prepare(`UPDATE runs SET save_state=? WHERE id=?`).run(JSON.stringify({ state: "held", reason, at: new Date().toISOString(), reviewId }), run.id);
  emit("save_held", { reason, reviewId, outputDir: run.output_dir, note: "Nothing was written to your folder. The changes are in Proposed changes: save them or keep them unsaved." });
}

/** Pause a run before or during a call; the user decides what happens next (never an automatic switch). */
function pauseRun(db: Db, runId: string, kind: string, reason: string, emit: (type: string, payload: Record<string, unknown>) => void, model: { provider: string; id: string }): void {
  emit("model_unavailable", { provider: model.provider, modelId: model.id, kind, error: reason });
  db.prepare(`UPDATE runs SET status='paused', paused_reason=?, pause_kind=?, worker_id=NULL, worker_pid=NULL WHERE id=?`).run(reason, kind, runId);
}

/**
 * Snapshot the workspace at a completed tool boundary (content-addressed, so
 * unchanged files are stored once) and record the checkpoint. Idempotent per step.
 */
export function saveCheckpoint(db: Db, run: RunRow, state: RunState, emit: (type: string, payload: Record<string, unknown>) => void): void {
  const manifest = snapshotWorkspace(run.workspace, path.join(run.run_dir, "objects"));
  const id = `cp_${run.id}_${state.steps}`;
  const label = describeBoundary(state);
  const inserted = insertCheckpoint(db, {
    id,
    run_id: run.id,
    scope: "main",
    step: state.steps,
    session: state.session ?? 1,
    label,
    file_count: Object.keys(manifest.files).length,
    manifest_hash: manifestHash(manifest),
    manifest: JSON.stringify(manifest),
    state: JSON.stringify(state),
  });
  if (inserted) emit("checkpoint_saved", { checkpointId: id, step: state.steps, label, files: Object.keys(manifest.files).length });
}

/** Approval gate backed by the approvals table. Survives worker restarts. */
export class DbApprovalGate implements ApprovalGate {
  /** Read fresh each time: the user can switch "Approve: Auto" on during the run. Editor chats only. */
  private autoApprove(): boolean {
    const run = getRun(this.db, this.runId);
    if (!run?.editor_folder) return false;
    try {
      return (JSON.parse(run.settings) as { autoApprove?: boolean }).autoApprove === true;
    } catch {
      return false;
    }
  }

  constructor(
    private readonly db: Db,
    private readonly runId: string,
    /** Orchestrator role; prefixes call IDs so roles never share an approval row. */
    private readonly scope = "main",
    private readonly pollMs = 300,
  ) {}

  request(call: ToolCall, reason: string, signal?: AbortSignal): Promise<"approved" | "denied"> {
    const scoped = this.scope === "main" ? call : { ...call, id: `${this.scope}:${call.id}` };
    const row = upsertApproval(this.db, this.runId, scoped, reason);
    if (row.status !== "pending") return Promise.resolve(row.status);
    // "Approve: Auto" (VS Code chats): approved at once, recorded like a click.
    if (this.autoApprove()) {
      decideApproval(this.db, row.id, "approved");
      return Promise.resolve("approved");
    }
    setRunStatus(this.db, this.runId, "awaiting_approval");
    return new Promise((resolve, reject) => {
      const check = () => {
        // Switched to Auto while this was waiting.
        if (this.autoApprove()) decideApproval(this.db, row.id, "approved");
        const current = getApproval(this.db, row.id);
        if (current && current.status !== "pending") {
          clearInterval(timer);
          if (getRun(this.db, this.runId)?.status === "awaiting_approval") setRunStatus(this.db, this.runId, "running");
          resolve(current.status);
        }
      };
      const timer = setInterval(check, this.pollMs);
      signal?.addEventListener(
        "abort",
        () => {
          clearInterval(timer);
          reject(new Error("aborted while waiting for approval"));
        },
        { once: true },
      );
    });
  }
}
