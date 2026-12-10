import fs from "node:fs";
import path from "node:path";
import type { AppPaths } from "../config";
import { agentChanges, compareWithTested, diskState, isBinaryFile, listFolderFiles, type EditorSnapshotResult, type TestedRecord } from "../core/editorSnapshot";
import { appendEvent, getRun, insertRun, listEvents, TERMINAL_STATUSES, type Db, type RunRow } from "../store/db";
import { addDiscards, discardsOf, latestAgentTurn, latestBaselineOf, snapshotOf, testedOf } from "../store/editor";
import { decideApproval, getApproval, listApprovals, STALE_AFTER_MS, workerStatus } from "../store/queue";
import { liveTextOf } from "../store/liveText";
import { listLocks, lockFor } from "../store/locks";
import type { Constraint } from "../core/constraints";
import { getChatImport } from "./contextService";
import { chatHistory, listQueue } from "./chat";
import { enqueueRun, newRunId, planRoute } from "./runService";

// Milestone 17: what the VS Code extension needs from the engine. Every route that uses these is
// token-protected (see security.ts). The extension never writes into AJS's copies; it applies
// changes to the user's folder itself, through VS Code.

export class EditorError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export const exclude = (paths: AppPaths) => [paths.dataDir];

export function realFolder(folder: unknown): string {
  const raw = typeof folder === "string" ? folder.trim() : "";
  if (!raw || !path.isAbsolute(raw)) throw new EditorError("Send the folder as an absolute path.");
  if (!fs.existsSync(raw) || !fs.statSync(raw).isDirectory()) throw new EditorError(`Folder not found: ${raw}`, 404);
  return fs.realpathSync.native(raw);
}

export function chatTurns(db: Db, id: string) {
  const run = getRun(db, id);
  if (!run) throw new EditorError("Chat not found.", 404);
  const turns = chatHistory(db, id);
  const root = getRun(db, turns[0].id)!;
  if (!root.editor_folder) throw new EditorError("That chat was not started from VS Code.", 400);
  const latest = getRun(db, turns[turns.length - 1].id)!;
  return { root, turns, latest };
}

/** How big a snapshot of this folder is (shown before sending; large folders get a warning). */
/**
 * Milestone 18: above this many project files the panel says turns will start slowly. Measured on
 * this PC (docs/VSCODE.md) at 5,000 files with the worker's 16 file threads: a later turn's snapshot
 * 6.1–6.7 s (it links your unchanged files but still makes the agent's own copy), the first 14.9–16.5 s.
 */
export const LARGE_FOLDER_FILES = 5000;

export function folderInfo(paths: AppPaths, folder: unknown) {
  const real = realFolder(folder);
  const listing = listFolderFiles(real, { exclude: exclude(paths) });
  return { folder: real, files: listing.files.length, bytes: listing.bytes, git: listing.git, skippedLinks: listing.skippedLinks.length, largeAbove: LARGE_FOLDER_FILES, large: listing.files.length > LARGE_FOLDER_FILES };
}

/** This folder's VS Code chats, newest first. */
export function listEditorChats(db: Db, folder: unknown) {
  const real = realFolder(folder);
  const roots = db.prepare(`
    SELECT r.id, r.task AS title, r.created_at FROM runs r
    WHERE r.editor_folder = ? COLLATE NOCASE AND NOT EXISTS (SELECT 1 FROM chat_turns t WHERE t.run_id = r.id) AND r.alternative_of IS NULL
    ORDER BY r.created_at DESC, r.rowid DESC LIMIT 100
  `).all(real) as { id: string; title: string; created_at: string }[];
  return roots.map((r) => {
    const turns = chatHistory(db, r.id);
    const last = turns[turns.length - 1];
    return { id: r.id, title: r.title.slice(0, 120), createdAt: r.created_at, latestId: last.id, status: last.status, modelId: last.model_id, turns: turns.length };
  });
}

/** Start a new chat about the folder (the worker snapshots its saved files when the turn starts). */
export function startEditorChat(db: Db, paths: AppPaths, body: Record<string, unknown>) {
  const folder = realFolder(body.folder);
  const started = enqueueRun(db, paths, {
    task: String(body.message ?? ""),
    source: { kind: "path", path: folder, editor: true },
    modelId: String(body.modelId || "auto"),
    incognito: body.incognito === true,
    // Milestone 21: "Fix with Runback" (routed as light work on Auto).
    quickFix: body.quickFix === true,
    // Milestone 20: "Branch from here" starts the chat with the conversation before that message.
    ...(importedSnapshot(body.importedContext) ? { importedContext: { snapshotId: importedSnapshot(body.importedContext) } } : {}),
    commands: commandsChoice(body.commands),
    autoApprove: body.autoApprove === true,
    // Milestone 24: a new project started from the website (the link command sets it).
    saveToFolder: body.saveToFolder === true,
    // Milestone 22: the Agent picker (Auto / One agent / Team).
    settings: { orchestration: agentChoice(body.orchestration) },
  });
  return { runId: started.runId, modelId: started.route.modelId };
}

/** Milestone 22: "auto" (Runback decides), "direct" (one agent) or "team" (planner, coder ∥ test writer, reviewer). */
export function agentChoice(v: unknown): "auto" | "direct" | "team" {
  return v === "direct" || v === "team" ? v : "auto";
}

/** The chat's Agent choice from its next message on (a reply that's running keeps the one it started with). */
export function setEditorAgent(db: Db, id: string, value: unknown) {
  if (value !== "auto" && value !== "direct" && value !== "team") throw new EditorError('orchestration must be "auto", "direct" or "team"', 400);
  const { latest } = chatTurns(db, id);
  const settings = { ...JSON.parse(latest.settings), orchestration: value };
  db.prepare(`UPDATE runs SET settings=? WHERE id=?`).run(JSON.stringify(settings), latest.id);
  return { orchestration: value };
}

function importedSnapshot(v: unknown): number | null {
  const id = v && typeof v === "object" ? Number((v as { snapshotId?: unknown }).snapshotId) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Which model a new chat's first message would use, why, and its estimated cost. Nothing is sent anywhere. */
export function previewEditorRoute(db: Db, paths: AppPaths, body: Record<string, unknown>) {
  const { decision } = planRoute(db, paths, { task: String(body.message ?? "") || "(empty)", source: { kind: "path", path: realFolder(body.folder), editor: true }, modelId: String(body.modelId || "auto"), quickFix: body.quickFix === true });
  return { modelId: decision.modelId, mode: decision.mode, tier: decision.tier, explanation: decision.explanation, estimate: decision.estimate, needsConnection: Boolean(decision.needsConnection) };
}

function testedSummary(run: RunRow | null, record: TestedRecord | null) {
  if (!run || !record) return null;
  return { runId: run.id, at: record.at, label: record.label, kind: record.kind, verdict: record.verdict, checks: record.checks, files: Object.keys(record.files).length };
}

/**
 * What "tested" means for the chat now: the latest turn in which the agent worked, or a later
 * "Re-run checks on my files" turn. An agent turn without checks → not tested (never an older result).
 */
function currentTested(db: Db, latest: RunRow): { run: RunRow; record: TestedRecord } | null {
  // Milestone 19: a turn whose alternative you use was tested as that alternative.
  const effective = (r: RunRow) => (r.adopted_alt ? (getRun(db, r.adopted_alt) ?? r) : r);
  for (let r: RunRow | undefined = latest; r; ) {
    const e = effective(r);
    const record = testedOf(e);
    if (record && e.status !== "cancelled") return { run: e, record };
    if (!r.check_only) return null; // the agent's latest work has no checks
    const link = db.prepare(`SELECT previous_id FROM chat_turns WHERE run_id=?`).get(r.id) as { previous_id: string } | undefined;
    r = link ? getRun(db, link.previous_id) : undefined;
  }
  return null;
}

/** The chat as the panel shows it. */
/** Where an editor chat's commands run: this computer (default) or a Docker container per reply. */
function commandsChoice(v: unknown): "computer" | "docker" {
  if (v === undefined || v === null || v === "computer") return "computer";
  if (v === "docker") return "docker";
  throw new EditorError('commands must be "computer" or "docker"', 400);
}

/** Change where the chat's commands run from the next turn on (follow-ups and re-checks copy the latest turn's settings). */
export function setEditorCommands(db: Db, id: string, value: unknown) {
  const commands = commandsChoice(value);
  const { latest } = chatTurns(db, id);
  const settings = { ...JSON.parse(latest.settings), commands };
  db.prepare(`UPDATE runs SET settings=? WHERE id=?`).run(JSON.stringify(settings), latest.id);
  return { commands };
}

/** The chat's "Approve: Auto" switch. Takes effect at once: a request already waiting is approved within a moment. */
export function setEditorAutoApprove(db: Db, id: string, value: unknown) {
  if (typeof value !== "boolean") throw new EditorError("autoApprove must be true or false", 400);
  const { latest } = chatTurns(db, id);
  const settings = { ...JSON.parse(latest.settings), autoApprove: value };
  db.prepare(`UPDATE runs SET settings=? WHERE id=?`).run(JSON.stringify(settings), latest.id);
  return { autoApprove: value };
}

export function editorChatView(db: Db, id: string) {
  const { root, turns, latest } = chatTurns(db, id);
  const agent = latestAgentTurn(db, latest.id);
  const tested = currentTested(db, latest);
  const background = getChatImport(db, root.id);
  return {
    id: root.id,
    folder: root.editor_folder,
    title: root.task.slice(0, 120),
    turns: turns.map((t) => {
      const row = getRun(db, t.id)!;
      return { ...t, checkOnly: Boolean(row.check_only), error: row.error, pausedReason: row.paused_reason, snapshot: snapshotOf(row) };
    }),
    latestId: latest.id,
    commands: (JSON.parse(latest.settings).commands ?? "sandbox") as "sandbox" | "computer" | "docker",
    autoApprove: JSON.parse(latest.settings).autoApprove === true,
    // Milestone 22: the Agent picker for the next message.
    orchestration: agentChoice(JSON.parse(latest.settings).orchestration),
    agentTurnId: agent?.id ?? null,
    totalCostUsd: turns.reduce((s, t) => s + (t.cost_usd || 0), 0),
    queue: listQueue(db, latest.id),
    tested: testedSummary(tested?.run ?? null, tested?.record ?? null),
    // Milestone 20: the rules this chat's messages set (pinned for every turn). The folder's locks come from /api/editor/locks.
    rules: (JSON.parse(latest.constraints ?? "[]") as Constraint[])
      .filter((c) => c.source !== "lock")
      .map((c) => ({ id: c.id, text: c.text, kind: c.kind, paths: c.paths, enforcement: c.enforcement, notes: c.notes })),
    // Milestone 20: the conversation this chat started from ("Branch from here", or an imported context).
    background: background ? { title: background.title, covers: background.covers, tokens: background.tokens, source: background.source, sourceChatId: background.source_chat_id } : null,
  };
}

/** Light progress for a running turn (no diffing): events after `afterSeq`, status, heartbeat. */
export function editorProgress(db: Db, runId: string, afterSeq: number) {
  const run = getRun(db, runId);
  if (!run) throw new EditorError("Run not found.", 404);
  const now = Date.now();
  return {
    run: {
      id: run.id,
      status: run.status,
      modelId: run.model_id,
      route: run.route ? JSON.parse(run.route) : null,
      costUsd: run.cost_usd,
      inputTokens: run.input_tokens,
      outputTokens: run.output_tokens,
      cachedTokens: run.cached_tokens,
      steps: run.steps,
      finalText: run.final_text,
      error: run.error,
      pausedReason: run.paused_reason,
      createdAt: run.created_at,
      startedAt: run.started_at,
      finishedAt: run.finished_at,
      checkOnly: Boolean(run.check_only),
    },
    events: listEvents(db, runId, afterSeq),
    // Milestone 18: the reply text the model is writing right now (also for clients that poll).
    liveText: TERMINAL_STATUSES.includes(run.status) ? null : liveTextOf(db, runId),
    // What the agent is waiting for you to decide (approve or deny in the panel).
    approvals: listApprovals(db, runId)
      .filter((a) => a.status === "pending")
      .map((a) => ({ id: a.id, tool: a.tool, args: JSON.parse(a.args) as Record<string, unknown>, reason: a.reason, createdAt: a.created_at })),
    heartbeatAgeMs: run.heartbeat_at ? now - run.heartbeat_at : null,
    staleAfterMs: STALE_AFTER_MS,
    worker: workerStatus(db),
    terminal: TERMINAL_STATUSES.includes(run.status),
  };
}

/** Approve or deny one of THIS run's pending tool calls (an approval of another run is refused). */
export function decideEditorApproval(db: Db, runId: string, approvalId: number, decision: unknown) {
  if (decision !== "approved" && decision !== "denied") throw new EditorError("decision must be approved or denied", 400);
  const run = getRun(db, runId);
  if (!run?.editor_folder) throw new EditorError("Run not found.", 404);
  const approval = getApproval(db, approvalId);
  if (!approval || approval.run_id !== runId) throw new EditorError("Approval not found for this run.", 404);
  if (!decideApproval(db, approval.id, decision)) throw new EditorError(`Already ${approval.status}.`, 409);
  return { ok: true, decision };
}

/** The agent's changes in the chat's latest agent turn, with the state of each file in your folder (on disk). */
export function editorChanges(db: Db, paths: AppPaths, id: string) {
  const { root, latest } = chatTurns(db, id);
  const agent = latestAgentTurn(db, latest.id);
  if (!agent) return { runId: null, status: latest.status, applyAllowed: false, files: [] };
  return changesOfRun(db, paths, agent, root.editor_folder!, TERMINAL_STATUSES.includes(latest.status) && TERMINAL_STATUSES.includes(agent.status));
}

/** One version's changes (a turn, or another model's try of it: Milestone 19), with the state of each file in your folder. */
export function changesOfRun(db: Db, paths: AppPaths, agent: RunRow, folder: string, applyAllowed: boolean) {
  const snap = snapshotOf(agent) as EditorSnapshotResult | null;
  if (!snap) return { runId: agent.id, status: agent.status, applyAllowed: false, files: [] };
  const discarded = discardsOf(db, agent.id);
  const locks = listLocks(db, folder);
  const files = agentChanges(agent.baseline, agent.workspace, folder, snap.git, { exclude: exclude(paths) })
    .filter((c) => !discarded.has(c.path))
    .map((c) => {
      const inBase = path.join(agent.baseline, ...c.path.split("/"));
      const inAgent = path.join(agent.workspace, ...c.path.split("/"));
      const binary = (c.agentKey !== null && isBinaryFile(inAgent)) || (c.baseKey !== null && isBinaryFile(inBase));
      return {
        ...c,
        binary,
        size: c.agentKey !== null ? fs.statSync(inAgent).size : 0,
        carried: snap.carried.includes(c.path),
        // Milestone 20: locked for the agent since: Apply skips it.
        locked: Boolean(lockFor(locks, c.path)),
        disk: diskState(path.join(folder, ...c.path.split("/")), c),
        agentPath: c.agentKey !== null ? inAgent : null,
      };
    });
  return { runId: agent.id, status: agent.status, applyAllowed, snapshot: { at: snap.at, files: snap.files, ms: snap.ms, dropped: snap.dropped, carried: snap.carried }, files };
}

function safeRel(rel: unknown): string {
  const r = typeof rel === "string" ? rel.replace(/\\/g, "/") : "";
  if (!r || r.startsWith("/") || /^[A-Za-z]:/.test(r) || r.split("/").some((s) => s === ".." || s === "." || s === "")) throw new EditorError("Invalid file path.");
  return r;
}

/** One file of a turn: the turn's starting version ("base") or the agent's version ("agent"). */
export function editorFile(db: Db, runId: string, rel: unknown, side: unknown): Buffer {
  const run = getRun(db, runId);
  if (!run?.editor_folder) throw new EditorError("Run not found.", 404);
  const r = safeRel(rel);
  const dir = side === "base" ? run.baseline : side === "agent" ? run.workspace : null;
  if (!dir) throw new EditorError('side must be "base" or "agent".');
  const file = path.join(dir, ...r.split("/"));
  const st = fs.existsSync(file) ? fs.lstatSync(file) : null;
  if (!st?.isFile()) throw new EditorError("No such file in that version.", 404);
  return fs.readFileSync(file);
}

export function requireIdle(db: Db, latest: RunRow) {
  if (!TERMINAL_STATUSES.includes(latest.status)) throw new EditorError("A reply in this chat is still running. Wait for it (or stop it) first.", 409);
  const waiting = db.prepare(`SELECT 1 FROM chat_queue WHERE root_id=(SELECT COALESCE((SELECT root_id FROM chat_turns WHERE run_id=?), ?)) AND status='waiting'`).get(latest.id, latest.id);
  if (waiting) throw new EditorError("A queued message is about to start. Wait for it first.", 409);
}

/** Discard changes: not shown anymore, not continued into the next turn. Your folder is not touched. */
export function discardChanges(db: Db, id: string, paths: unknown) {
  const { latest } = chatTurns(db, id);
  requireIdle(db, latest);
  const agent = latestAgentTurn(db, latest.id);
  if (!agent) throw new EditorError("Nothing to discard.", 409);
  if (!Array.isArray(paths) || !paths.length) throw new EditorError("Send the paths to discard.");
  const list = paths.map(safeRel);
  addDiscards(db, agent.id, list);
  appendEvent(db, agent.id, { type: "editor_discarded", payload: { paths: list } });
  return { discarded: list };
}

/** Compare your folder (saved files) with exactly what was tested. */
export function compareTested(db: Db, paths: AppPaths, id: string, overrides: unknown) {
  const { root, latest } = chatTurns(db, id);
  const tested = currentTested(db, latest);
  if (!tested) return { tested: null, comparison: null };
  const ov = overrides && typeof overrides === "object" ? Object.fromEntries(Object.entries(overrides as Record<string, unknown>).map(([k, v]) => [safeRel(k), typeof v === "string" ? v : null])) : undefined;
  const comparison = compareWithTested(root.editor_folder!, tested.record.files, { exclude: exclude(paths), overrides: ov, knownFrom: latestBaselineOf(db, root.editor_folder!, "") ?? undefined });
  return { tested: testedSummary(tested.run, tested.record), comparison };
}

/** "Re-run checks on my files": a check-only turn in the same chat (no model, $0). */
export function requestRecheck(db: Db, paths: AppPaths, id: string) {
  return db.transaction(() => {
    const { root, turns, latest } = chatTurns(db, id);
    requireIdle(db, latest);
    const runId = newRunId();
    const runDir = path.join(paths.runsDir, runId);
    const baseline = path.join(runDir, "baseline");
    const workspace = path.join(runDir, "workspace");
    for (const d of [baseline, workspace]) fs.mkdirSync(d, { recursive: true });
    const message = "Re-run checks on my saved files";
    insertRun(db, {
      id: runId,
      task: message,
      source_kind: latest.source_kind,
      source_label: latest.source_label,
      source_note: "Checks only: a snapshot of your saved files, no model.",
      model_id: latest.model_id,
      provider: latest.provider,
      settings: latest.settings,
      run_dir: runDir,
      baseline,
      workspace,
      // Kept so the next message continues the chat the same way (e.g. still on Auto).
      route: latest.route,
      data_policy: latest.data_policy,
      constraints: latest.constraints,
      rules: latest.rules,
      connection_id: latest.connection_id,
      editor_folder: root.editor_folder,
      check_only: 1,
    });
    db.prepare("INSERT INTO chat_turns(run_id, previous_id, root_id, message) VALUES (?, ?, ?, ?)").run(runId, latest.id, turns[0].id, message);
    appendEvent(db, runId, { type: "run_queued", payload: { source: latest.source_label, sourceKind: latest.source_kind, note: "Re-run checks on your saved files (no model, $0)." } });
    return { runId };
  }).immediate();
}
