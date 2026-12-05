import crypto from "node:crypto";
import os from "node:os";
import { DisclosureGate, type DataPolicy } from "../core/disclosure";
import { SHUTDOWN, type ApprovalGate } from "../core/harness";
import { runTask } from "../core/orchestrator";
import { connectMcp, type McpToolset } from "../mcp/toolset";
import { createProvider, type ProviderDeps } from "../core/providers/factory";
import { credentialValues } from "../env";
import { findModelWith } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import { ProviderError } from "../core/types";
import { DEFAULT_SETTINGS, type RunSettings } from "../core/policy";
import type { ToolCall } from "../core/types";
import type { Sandbox } from "../sandbox/docker";
import path from "node:path";
import { describeBoundary, manifestHash, snapshotWorkspace } from "../core/checkpoints";
import type { RunState } from "../core/journal";
import { appendEvent, getRun, insertCheckpoint, type Db, type RunRow } from "../store/db";
import {
  claimNextRun,
  failRun,
  finishRun,
  getApproval,
  HEARTBEAT_MS,
  isCancelRequested,
  markWorkerStopped,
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
  pollMs?: number;
  concurrency?: number;
  workerId?: string;
  /** A run that has crashed its worker this many times is failed instead of retried. */
  maxAttempts?: number;
  /** Transport/env overrides for live providers (tests inject fake HTTP here). */
  providerDeps?: Omit<ProviderDeps, "gate" | "connection">;
  /** Data folder (for the connection store). Defaults to the folder that holds run directories. */
  dataDir?: string;
  log?: (msg: string) => void;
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

  registerWorker(db, id, process.pid);
  const recovered = recoverOrphanedRuns(db, id);
  if (recovered.length) log(`re-queued ${recovered.length} orphaned run(s): ${recovered.join(", ")}`);

  const executeRun = async (run: RunRow, controller: AbortController) => {
    const emit = (type: string, payload: Record<string, unknown>) => appendEvent(db, run.id, { type, payload });
    try {
      if (run.attempts > maxAttempts) {
        failRun(db, run.id, `Run was interrupted ${run.attempts - 1} times; giving up to avoid a crash loop.`);
        return;
      }
      const connections = new ConnectionStore(db, opts.dataDir ?? path.dirname(path.dirname(run.run_dir)));
      const model = findModelWith(connections, run.model_id);
      if (!model) {
        failRun(db, run.id, `Model "${run.model_id}" is not in the catalog.`);
        return;
      }
      const settings: RunSettings = { ...DEFAULT_SETTINGS, ...JSON.parse(run.settings) };
      // The ONE connection this run is pinned to (key or account). Legacy runs (no connection) use the environment key.
      const pinned = run.connection_id ? connections.get(run.connection_id) : undefined;
      if (run.connection_id && !pinned) {
        pauseRun(db, run.id, "auth", "The connection this run was started with was removed. Connect the provider again, then resume the run.", emit, model);
        return;
      }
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
      let provider;
      try {
        provider = createProvider(model, { gate, ...opts.providerDeps, connection: pinned ? { record: pinned, store: connections } : undefined });
      } catch (err) {
        pauseRun(db, run.id, err instanceof ProviderError ? err.kind : "unavailable", (err as Error).message, emit, model);
        return;
      }
      const sb = await sandbox.status();
      emit("worker_claimed", { workerId: id, attempt: run.attempts, sandbox: { available: sb.available, detail: sb.detail } });
      if (!sb.available) {
        emit("sandbox_unavailable", {
          detail: sb.detail,
          effect: "File tools still work on the workspace copy, but every command (generated code) will be refused.",
        });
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

      // The orchestrator picks direct or team and drives every role with this ONE provider.
      const outcome = await runTask({
        task: run.task,
        provider,
        // ChatGPT plan usage counts against the plan's allowance, not per-token API billing.
        pricing: pinned?.method === "chatgpt_plan" ? { inputPerMTok: 0, outputPerMTok: 0 } : model.pricing,
        settings,
        sandbox,
        runDir: run.run_dir,
        baseline: run.baseline,
        workspace: run.workspace,
        signal: controller.signal,
        emit,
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
        onCheckpoint: (state) => saveCheckpoint(db, run, state, emit),
        alwaysVerify: Boolean(run.comparison_id),
        mcp,
      }).finally(() => mcp?.close());

      if (outcome.status === "interrupted") {
        // Graceful shutdown: hand the run back to the queue to resume later.
        db.prepare(`UPDATE runs SET status='queued', worker_id=NULL, worker_pid=NULL WHERE id=?`).run(run.id);
        log(`run ${run.id} interrupted for shutdown; re-queued`);
        return;
      }
      finishRun(db, run.id, outcome);
      log(`run ${run.id} finished: ${outcome.status}`);
    } catch (err) {
      failRun(db, run.id, `Worker error: ${(err as Error).message}`);
      log(`run ${run.id} crashed: ${(err as Error).stack}`);
    }
  };

  const tick = () => {
    if (stopping) return;
    while (active.size < concurrency) {
      const run = claimNextRun(db, id, process.pid);
      if (!run) break;
      log(`claimed ${run.id} (attempt ${run.attempts})`);
      const controller = new AbortController();
      if (run.cancel_requested) controller.abort("cancel");
      const done = executeRun(run, controller).finally(() => active.delete(run.id));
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
      if (++recoverCounter % 20 === 0) recoverOrphanedRuns(db, id);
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

  return {
    id,
    activeRunIds: () => [...active.keys()],
    async stop() {
      stopping = true;
      clearInterval(pollTimer);
      for (const { controller } of active.values()) controller.abort(SHUTDOWN);
      await Promise.all([...active.values()].map((a) => a.done));
      clearInterval(heartbeatTimer);
      markWorkerStopped(db, id);
    },
  };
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
    setRunStatus(this.db, this.runId, "awaiting_approval");
    return new Promise((resolve, reject) => {
      const check = () => {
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
