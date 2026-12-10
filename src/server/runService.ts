import { execFileSync } from "node:child_process";
import { ensureChatMemory } from "../store/memory";
import crypto from "node:crypto";
import fs from "node:fs";
import { attachmentTokens, supportsAttachments, type AttachmentInfo } from "../core/attachments";
import { validateAttachment, requireAttachmentSupport, saveAttachment } from "../store/attachments";
import path from "node:path";
import type { AppPaths } from "../config";
import { buildLedger, lockConstraints, type Constraint } from "../core/constraints";
import { listLocks } from "../store/locks";
import { currentVersions } from "../eval/tasks";
import { gatherRepoContext } from "../core/context";
import { LIVE_PROVIDERS, type DataPolicy } from "../core/disclosure";
import { SYSTEM_PROMPT } from "../core/harness";
import { modelCatalog, type ModelInfo, type Tier } from "../core/models";
import { DEFAULT_SETTINGS, type RunSettings } from "../core/policy";
import { estimateTokensLocal, loadRoutingConfig, routeTask, withPrefs, type RouteDecision, type RoutingConfig } from "../core/router";
import { getRoutingPrefs, healthCheck, recordRouteDecision } from "../store/routing";
import { TOOL_SPECS } from "../core/tools";
import { checkOutputDir, createOutputDir, type OutputDirCheck } from "../core/outputDir";
import { inspectSource, prepareRunDirs } from "../core/workspace";
import { listFolderFiles } from "../core/editorSnapshot";
import { appendEvent, benchmarkSummaries, getRun, insertRun, type Db } from "../store/db";
import { resumeWithConnection, retryPausedRun, SqliteJournal, switchPausedRunModel } from "../store/queue";
import { catalogWith, connectionForModel, findModelWith } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import { attachImport, knownSecrets, prepareImport, type ImportInput } from "./contextService";

// Turns a "Run" request into a queued job. The worker does the rest.
// The source is snapshotted NOW: later edits to the user's folder don't affect the run,
// and the user's folder is never written to.

/**
 * "chat" = Just chat: a conversation with no project, no files and no tools.
 * "empty" = a new project: `outputDir` (required) is the folder the user chose; each finished turn is saved there.
 */
export type SourceInput =
  | { kind: "fixture"; name: string }
  /** `editor: true` (Milestone 17, VS Code): a LIVE folder: every turn starts from a fresh snapshot of its saved files. */
  | { kind: "path"; path: string; editor?: boolean }
  | { kind: "empty"; outputDir: string }
  | { kind: "chat" };

export interface EnqueueInput {
  task: string;
  source: SourceInput;
  /** "auto" or an exact model ID. */
  modelId: string;
  settings?: Partial<RunSettings>;
  /**
   * Where the agent's commands run, for VS Code chats only. NEVER read from a request's settings
   * (`sanitizeSettings` drops it): the hosted service shares this code, and "computer" runs commands
   * on the server's machine. Set only by the token-protected editor routes and copied by follow-ups
   * from the previous turn, which the server stored itself.
   */
  commands?: "computer" | "docker";
  /** VS Code chats only, like `commands`: approve everything without asking. Never from request settings. */
  autoApprove?: boolean;
  /** Milestone 24, VS Code chats only, like `commands`: save each finished turn into the folder (a new project from the website). */
  saveToFolder?: boolean;
  /** Which live providers may receive this run's data. Defaults to config/routing.json. */
  dataPolicy?: Partial<DataPolicy>;
  /** Extra rules, one per line (e.g. "Do not edit legacy/."). Pinned in the constraint ledger with source "rules". */
  rules?: string;
  /**
   * Milestone 11: review THIS turn's file changes with the run's model before they are saved to the
   * folder (Empty-folder projects only; the only turns that save files automatically). Off by default.
   */
  reviewBeforeSave?: boolean;
  /** Milestone 12: context to load as background into this NEW chat (a stored snapshot, or the contents of an exported file). */
  importedContext?: ImportInput;
  attachment?: unknown;
  /** Milestone 16: a NEW chat that is never remembered, never searched and uses no saved memory. */
  incognito?: boolean;
  /** Milestone 21: a VS Code quick fix ("Fix with Runback"): routed as light work on Auto. */
  quickFix?: boolean;
}

export function sanitizePolicy(input: Partial<DataPolicy> | undefined, config: RoutingConfig): DataPolicy {
  const list = Array.isArray(input?.allowedProviders) ? input!.allowedProviders : config.defaultAllowedProviders;
  return { allowedProviders: LIVE_PROVIDERS.filter((p) => list.includes(p)) };
}

/** Local estimate of the first model request (system + task + allowed repo context + tool specs). */
export function estimateFirstRequestTokens(task: string, sourceDir: string | null): number {
  const context = sourceDir ? gatherRepoContext(sourceDir).text : "The workspace is empty (new project).";
  return estimateTokensLocal(SYSTEM_PROMPT, task, context, JSON.stringify(TOOL_SPECS));
}

/** Decide the model for a run without creating anything (used by the UI preview and by enqueueRun). */
/** What a run would use: provider, model, connection method, billing basis (shown before every live run). */
export interface RunConnectionInfo {
  needsConnection: boolean;
  reason: string;
  connectionId?: string;
  connectionLabel?: string;
  method?: string;
  billing: { basis: string; label: string; checkedBy?: string };
  developer?: string;
  host?: string;
}

export function planRoute(
  db: Db,
  paths: AppPaths,
  input: EnqueueInput,
  continuation?: ChatContinuation,
  file?: AttachmentInfo,
): { decision: RouteDecision; policy: DataPolicy; settings: RunSettings; source: ResolvedSource; constraints: Constraint[]; connection: RunConnectionInfo } {
  const task = String(input.task ?? "").trim();
  if (!task) throw new Error("Task must not be empty.");
  const source = continuation?.source ?? resolveSource(paths, input.source);
  // Milestone 15: the install's Auto choices (Settings → Models & routing) over config/routing.json.
  const baseConfig = withPrefs(loadRoutingConfig(), getRoutingPrefs(db));
  // With nothing connected, a chat falls back to the scripted demo CHAT model (it says plainly that it is a demo).
  const config = source.kind === "chat" ? { ...baseConfig, scriptedFallbackModel: "mock-chat-v1" } : baseConfig;
  // Editor chats (Milestone 17) count only the files a snapshot would copy (Git's view of the project).
  const sourceInfo = source.editorFolder ? { files: listFolderFiles(source.editorFolder, { exclude: [paths.dataDir] }).files.length } : source.dir ? inspectSource(source.dir) : undefined; // throws if too large
  const settings: RunSettings = { ...sanitizeSettings(input.settings), ...(input.commands ? { commands: input.commands } : {}), ...(input.commands && input.autoApprove ? { autoApprove: true } : {}), ...(input.commands && input.saveToFolder ? { saveToFolder: true } : {}) };
  const policy = sanitizePolicy(input.dataPolicy, config);
  const connections = new ConnectionStore(db, paths.dataDir);
  if (file && input.modelId !== "auto") requireAttachmentSupport(findModelWith(connections, input.modelId)?.provider);
  // Rules are interpreted locally and shown before the run starts.
  const constraints = buildLedger(continuation?.message ?? task, String(input.rules ?? ""), source.dir);
  // A follow-up keeps the chat's connection for the chat's own model only (Auto may pick another model).
  const pinFor = (m: { id: string }) => (continuation?.connectionId && (!continuation.pinnedModelId || m.id === continuation.pinnedModelId) ? continuation.connectionId : undefined);
  const estimatedInputTokens = estimateFirstRequestTokens(task, source.dir) + attachmentTokens(file);
  const difficulty = {
    chatOnly: source.kind === "chat",
    hasAttachment: Boolean(file),
    fileCount: sourceInfo?.files ?? 0,
    ruleCount: constraints.length,
    historyTurns: continuation?.historyTurns ?? 0,
    previousFailed: continuation?.previousFailed ?? false,
    team: settings.orchestration === "team",
    // Milestone 21: "Fix with Runback" starts a new chat; follow-ups are routed as usual.
    quickFix: input.quickFix === true && !continuation,
  };
  const decision = routeTask({
    task,
    selection: String(input.modelId || "auto"),
    estimatedInputTokens,
    settings,
    policy,
    catalog: catalogWith(connections).filter(m => !file || supportsAttachments(m.provider)),
    connections: (m) => connectionForModel(connections, m, pinFor(m)),
    // Only results from the current fixture + grader versions are comparable; mock rows never count for live routing.
    benchmarks: benchmarkSummaries(db, safeCurrentVersions()),
    config,
    difficulty,
    sticky: continuation?.sticky,
    health: healthCheck(db),
  });
  // Kept with the decision so the worker can re-route after the tie-breaker answers.
  if (decision.mode === "auto") decision.routeInputs = { difficulty, estimatedInputTokens };
  // Milestone 20: the folder's locks (VS Code) as they are now, added after routing (a lock doesn't make a task harder).
  if (source.editorFolder) constraints.push(...lockConstraints(listLocks(db, source.editorFolder).map((l) => l.path), constraints.length));
  const model = findModelWith(connections, decision.modelId)!;
  const connection = connectionInfoFor(connections, model, pinFor(model), Boolean(decision.needsConnection));
  return { decision, policy, settings, source, constraints, connection };
}

/** Which connection a run of this model uses and how it is billed (stored with the route, shown before every live run). */
export function connectionInfoFor(connections: ConnectionStore, model: ModelInfo, connectionId?: string, needsConnection = false): RunConnectionInfo {
  const mc = connectionForModel(connections, model, connectionId);
  return {
    needsConnection,
    reason: mc.reason,
    connectionId: mc.available ? mc.connection?.id : undefined,
    connectionLabel: mc.connection?.label,
    method: mc.connection?.method,
    billing: mc.billing,
    developer: model.developer,
    host: model.host,
  };
}

export function safeCurrentVersions() {
  try {
    return currentVersions();
  } catch {
    return new Map(); // no evals folder: no comparable results
  }
}

export function listFixtures(paths: AppPaths): string[] {
  if (!fs.existsSync(paths.fixturesDir)) return [];
  return fs
    .readdirSync(paths.fixturesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

export function newRunId(): string {
  return `run_${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}_${crypto.randomBytes(3).toString("hex")}`;
}

export interface ChatContinuation {
  source: ResolvedSource;
  connectionId?: string;
  message: string;
  /** The worker assembles the earlier conversation for the answering model when this turn starts (Milestone 10). */
  chatHistory?: boolean;
  // ---- Milestone 15 (chat on Auto) ----
  /** `connectionId` applies to this model only (Auto may pick another one). */
  pinnedModelId?: string;
  /** The chat's current model, its tier and how long the chat has been idle. */
  sticky?: { modelId: string; tier: Tier; idleMs: number };
  historyTurns?: number;
  previousFailed?: boolean;
  rootId?: string;
}

interface ResolvedSource {
  dir: string | null;
  kind: SourceInput["kind"];
  label: string;
  note: string | null;
  /** Where finished turns are saved ("empty" projects only). */
  outputDir?: string;
  /** Set when the save folder still has to be created (first turn only). */
  outputCheck?: OutputDirCheck;
  /** Milestone 17: the live folder of a VS Code chat (snapshotted by the worker when each turn starts). */
  editorFolder?: string;
}

function resolveSource(paths: AppPaths, source: SourceInput): ResolvedSource {
  if (source.kind === "empty") {
    // Mandatory: a new project must have a place to be saved before the chat starts.
    const check = checkOutputDir((source as { outputDir?: unknown }).outputDir, paths.dataDir);
    return {
      dir: null,
      kind: "empty",
      label: check.dir,
      note: `New project. Each finished turn is saved to ${check.dir}${check.exists ? "" : " (created when the chat starts)"}.`,
      outputDir: check.dir,
      outputCheck: check,
    };
  }
  if (source.kind === "chat") return { dir: null, kind: "chat", label: "Just chat (no project)", note: "A conversation only: no files, no tools, no sandbox." };
  if (source.kind === "fixture") {
    if (!listFixtures(paths).includes(source.name)) throw new Error(`Unknown sample project "${source.name}".`);
    return { dir: path.join(paths.fixturesDir, source.name), kind: "fixture", label: source.name, note: null };
  }
  const dir = String(source.path ?? "").trim();
  if (!path.isAbsolute(dir)) throw new Error("Folder path must be absolute.");
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Folder not found: ${dir}`);
  if ((source as { editor?: unknown }).editor === true) return resolveEditorFolder(paths, dir);
  const real = fs.realpathSync(dir);
  const data = path.resolve(paths.dataDir);
  if (real === data || real.startsWith(data + path.sep) || data.startsWith(real + path.sep)) {
    throw new Error("That folder contains (or is inside) AJS's data directory; pick a different folder.");
  }
  return { dir: real, kind: "path", label: real, note: describeGitState(real) };
}

/**
 * Milestone 17: a VS Code folder. AJS's own data directory may be inside it (e.g. working on this
 * repository): it is never part of a snapshot, so that is allowed here. A folder INSIDE the data
 * directory is not.
 */
function resolveEditorFolder(paths: AppPaths, dir: string): ResolvedSource {
  const real = fs.realpathSync.native(dir);
  const data = path.resolve(paths.dataDir);
  if (real === data || real.startsWith(data + path.sep)) throw new Error("That folder is inside AJS's data directory; open a project folder instead.");
  return { dir: real, kind: "path", label: real, note: "VS Code folder: each turn starts from a fresh snapshot of your saved files.", editorFolder: real };
}

/** A short note about uncommitted changes in a git source (they are copied as-is). */
function describeGitState(dir: string): string | null {
  try {
    const out = execFileSync("git", ["-C", dir, "status", "--porcelain"], { timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
    if (!out) return "Git repository with a clean working tree.";
    const n = out.split("\n").length;
    return `Git repository with ${n} uncommitted change(s); they are included in the run's copy and kept out of the agent's diff.`;
  } catch {
    return null;
  }
}

export function sanitizeSettings(input: Partial<RunSettings> = {}): RunSettings {
  const num = (v: unknown, def: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };
  return {
    maxSteps: Math.round(num(input.maxSteps, DEFAULT_SETTINGS.maxSteps, 1, 200)),
    maxDurationMs: num(input.maxDurationMs, DEFAULT_SETTINGS.maxDurationMs, 5_000, 2 * 3600_000),
    maxCostUsd: num(input.maxCostUsd, DEFAULT_SETTINGS.maxCostUsd, 0, 100),
    maxModelRetries: Math.round(num(input.maxModelRetries, DEFAULT_SETTINGS.maxModelRetries, 0, 5)),
    writePolicy: input.writePolicy === "ask" ? "ask" : "auto",
    network: input.network === true,
    commandTimeoutMs: num(input.commandTimeoutMs, DEFAULT_SETTINGS.commandTimeoutMs, 1_000, 15 * 60_000),
    orchestration: input.orchestration === "direct" || input.orchestration === "team" ? input.orchestration : "auto",
    // 0 = the model's own window; otherwise a small harness-side budget (forces compaction/rollover).
    mcp: input.mcp === true,
    contextBudgetTokens: Number(input.contextBudgetTokens) > 0 ? Math.round(num(input.contextBudgetTokens, 0, 300, 2_000_000)) : 0,
  };
}

export function enqueueRun(db: Db, paths: AppPaths, input: EnqueueInput, continuation?: ChatContinuation): { runId: string; workspace: string; baseline: string; route: RouteDecision & { connection: RunConnectionInfo } } {
  const task = String(input.task ?? "").trim();
  const file = input.attachment == null ? undefined : validateAttachment(input.attachment, knownSecrets(db, paths));
  const { decision, policy, settings, source, constraints, connection } = planRoute(db, paths, input, continuation, file);
  const model = findModelWith(new ConnectionStore(db, paths.dataDir), decision.modelId)!;

  // Checked before anything is created, so a bad import never leaves a half-made chat.
  const imported = input.importedContext && !continuation ? prepareImport(db, paths, input.importedContext) : undefined;
  if (input.reviewBeforeSave === true && !source.outputDir) {
    throw new Error("“Review before saving” applies only to Empty-folder projects: they are the only ones whose changes are saved to your folder automatically. Use “Review changes” after the reply instead.");
  }
  // The save folder is checked again here (planRoute) and only now created, once the chat really starts.
  if (source.outputCheck) createOutputDir(source.outputCheck);
  const runId = newRunId();
  const runDir = path.join(paths.runsDir, runId);
  // Editor chats: nothing is copied now; the worker snapshots the folder's saved files when the turn starts.
  const { baseline, workspace } = source.editorFolder ? emptyRunDirs(runDir) : prepareRunDirs(source.dir, runDir);
  db.transaction(() => {
    insertRun(db, {
      id: runId,
      task,
      source_kind: source.kind,
      source_label: source.label,
      source_note: source.note,
      model_id: model.id,
      provider: model.provider,
      settings: JSON.stringify(settings),
      run_dir: runDir,
      baseline,
      workspace,
      route: JSON.stringify({ ...decision, connection }),
      data_policy: JSON.stringify(policy),
      constraints: JSON.stringify(constraints),
      rules: String(input.rules ?? "").trim() || null,
      // Pinned to ONE connection. A provider that isn't connected yet: the run waits, paused, task kept.
      connection_id: connection.connectionId ?? null,
      output_dir: source.outputDir ?? null,
      chat_history: continuation?.chatHistory || imported ? JSON.stringify({ state: "pending" }) : null,
      review_before_save: input.reviewBeforeSave === true ? 1 : 0,
      editor_folder: source.editorFolder ?? null,
      ...(connection.needsConnection
        ? { status: "paused", pause_kind: "needs_connection", paused_reason: `${connection.reason}. Connect it, then resume: the run starts from its checkpoint with the same provider and model.` }
        : {}),
    });
    if (file) saveAttachment(db, "run_id", runId, file);
    // Milestone 16: a new chat's memory state (incognito is decided here, once, for the whole chat).
    if (!continuation) ensureChatMemory(db, runId, { incognito: input.incognito === true, project: source.kind === "chat" ? null : `${source.kind}:${source.label}` });
    // Milestone 15: routing outcome log (decision now; status, verdict and cost when the turn ends).
    recordRouteDecision(db, runId, continuation?.rootId ?? runId, decision);
  }).immediate();
  appendEvent(db, runId, {
    type: "run_queued",
    payload: { source: source.label, sourceKind: source.kind, note: source.note, modelId: model.id, settings },
  });
  if (constraints.length) {
    appendEvent(db, runId, { type: "constraints_pinned", payload: { constraints, note: "Interpreted locally from your wording; enforced ones are checked by the harness on every write." } });
  }
  if (connection.needsConnection) {
    appendEvent(db, runId, { type: "waiting_for_connection", payload: { provider: model.provider, modelId: model.id, reason: connection.reason } });
  }
  appendEvent(db, runId, {
    type: "route_decided",
    payload: {
      mode: decision.mode,
      modelId: decision.modelId,
      basis: decision.basis,
      category: decision.classification.label,
      explanation: decision.explanation,
      allowedProviders: policy.allowedProviders,
      ...(decision.tier ? { tier: decision.tier, score: decision.difficulty?.score, workType: decision.difficulty?.workType, signals: decision.difficulty?.signals, sticky: decision.sticky, preference: decision.preference } : {}),
      note: decision.tieBreak?.state === "pending"
        ? "Decided locally for now; the local rules couldn't tell, so a small model judges this message just before the turn starts."
        : "Decided locally; the task was not sent to any provider to choose.",
    },
  });
  if (imported) attachImport(db, runId, imported);
  return { runId, workspace, baseline, route: { ...decision, connection } };
}

function emptyRunDirs(runDir: string): { baseline: string; workspace: string } {
  const baseline = path.join(runDir, "baseline");
  const workspace = path.join(runDir, "workspace");
  for (const d of [baseline, workspace]) fs.mkdirSync(d, { recursive: true });
  return { baseline, workspace };
}

/** Retry a paused run on the same model AND the same connection (e.g. after waiting for a quota to reset). */
export function retryRun(db: Db, runId: string, paths?: AppPaths): void {
  const run = getRun(db, runId);
  if (!run) throw new Error("Run not found.");
  if (run.status !== "paused") throw new Error(`Only paused runs can be retried (this run is ${run.status}).`);
  if (run.provider !== "mock" && paths) {
    const store = new ConnectionStore(db, paths.dataDir);
    if (!run.connection_id && run.pause_kind === "needs_connection") throw new Error("Connect the provider first, then choose which connection this run should use.");
    const conn = run.connection_id ? store.get(run.connection_id) : undefined;
    if (run.connection_id && conn?.status !== "ready") throw new Error(`${conn?.label ?? "The run's connection"} is ${conn?.status ?? "missing"}: reconnect it (or choose another connection) first.`);
  }
  retryPausedRun(db, runId);
}

/**
 * Resume a paused run with a connection the user explicitly chose: same provider and model,
 * continuing from the run's checkpoint. Refused if the connection isn't ready, belongs to
 * another provider, can't run this model, or is excluded by "Free API usage only".
 */
export function resumeRunWithConnection(db: Db, paths: AppPaths, runId: string, connectionId: string): RunConnectionInfo {
  const run = getRun(db, runId);
  if (!run) throw new Error("Run not found.");
  if (run.status !== "paused") throw new Error(`Only a paused run can be resumed (this run is ${run.status}).`);
  const store = new ConnectionStore(db, paths.dataDir);
  const conn = store.get(connectionId);
  if (!conn || conn.provider !== run.provider) throw new Error("Choose a connection for this run's provider; the provider and model never change on resume.");
  const model = findModelWith(store, run.model_id);
  if (!model) throw new Error(`Model ${run.model_id} is not available.`);
  const mc = connectionForModel(store, model, connectionId);
  if (!mc.available) throw new Error(`${conn.label} can't be used yet: ${mc.reason}.`);
  if (mc.billingBlocked) throw new Error(`${conn.label} is not allowed: ${mc.billingBlocked}.`);
  resumeWithConnection(db, runId, { id: conn.id, label: conn.label, method: conn.method, billing: mc.billing.label });
  return { needsConnection: false, reason: mc.reason, connectionId: conn.id, connectionLabel: conn.label, method: conn.method, billing: mc.billing };
}

/**
 * Switch a paused run to another model. Requires `approved: true` from the user.
 * The new model must satisfy the run's data policy and limits; the switch is recorded.
 */
export function switchRunModel(db: Db, runId: string, modelId: string, approved: boolean, paths?: AppPaths): RouteDecision {
  const run = getRun(db, runId);
  if (!run) throw new Error("Run not found.");
  if (run.status !== "paused") throw new Error(`Only a paused run can switch models (this run is ${run.status}).`);
  if (!approved) throw new Error("Switching models needs your explicit approval (approved: true).");
  if (modelId === run.model_id) throw new Error("That is the current model; use Retry instead.");
  const state = new SqliteJournal(db, runId).loadState();
  const estimatedInputTokens = state ? estimateTokensLocal(JSON.stringify(state.messages)) : estimateTokensLocal(run.task);
  const config = loadRoutingConfig();
  const store = paths ? new ConnectionStore(db, paths.dataDir) : undefined;
  const decision = routeTask({
    task: run.task,
    selection: modelId,
    estimatedInputTokens,
    settings: JSON.parse(run.settings),
    policy: run.data_policy ? JSON.parse(run.data_policy) : { allowedProviders: [] },
    catalog: store ? catalogWith(store) : modelCatalog(),
    benchmarks: [],
    config,
    ...(store ? { connections: (m: Parameters<typeof connectionForModel>[1]) => connectionForModel(store, m) } : {}),
  });
  if (db.prepare("SELECT 1 FROM attachments WHERE run_id=?").get(runId)) requireAttachmentSupport(decision.provider);
  if (decision.needsConnection) throw new Error(`${modelId}'s provider is not connected. Connect it first; a switch never connects anything by itself.`);
  const target = store ? connectionForModel(store, findModelWith(store, modelId)!) : undefined;
  decision.explanation = `Switched from ${run.model_id} to ${modelId} with your explicit approval after ${run.model_id} became unavailable. ${decision.explanation}`;
  switchPausedRunModel(db, runId, { modelId, provider: decision.provider, route: JSON.stringify({ ...decision, connection: target }), connectionId: target?.connection?.id ?? null }, run.model_id);
  return decision;
}
