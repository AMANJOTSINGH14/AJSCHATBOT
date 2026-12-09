import fs from "node:fs";
import path from "node:path";
import type { AppPaths } from "../config";
import { agentChanges, compareWithTested, diskState, isBinaryFile, listFolderFiles, type EditorSnapshotResult, type TestedRecord } from "../core/editorSnapshot";
import { appendEvent, getRun, insertRun, listEvents, TERMINAL_STATUSES, type Db, type RunRow } from "../store/db";
import { addDiscards, discardsOf, latestAgentTurn, snapshotOf, testedOf } from "../store/editor";
import { decideApproval, getApproval, listApprovals, STALE_AFTER_MS, workerStatus } from "../store/queue";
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

const exclude = (paths: AppPaths) => [paths.dataDir];

function realFolder(folder: unknown): string {
  const raw = typeof folder === "string" ? folder.trim() : "";
  if (!raw || !path.isAbsolute(raw)) throw new EditorError("Send the folder as an absolute path.");
  if (!fs.existsSync(raw) || !fs.statSync(raw).isDirectory()) throw new EditorError(`Folder not found: ${raw}`, 404);
  return fs.realpathSync.native(raw);
}

function chatTurns(db: Db, id: string) {
  const run = getRun(db, id);
  if (!run) throw new EditorError("Chat not found.", 404);
  const turns = chatHistory(db, id);
  const root = getRun(db, turns[0].id)!;
  if (!root.editor_folder) throw new EditorError("That chat was not started from VS Code.", 400);
  const latest = getRun(db, turns[turns.length - 1].id)!;
  return { root, turns, latest };
}

/** How big a snapshot of this folder is (shown before sending; large folders get a warning). */
export function folderInfo(paths: AppPaths, folder: unknown) {
  const real = realFolder(folder);
  const listing = listFolderFiles(real, { exclude: exclude(paths) });
  return { folder: real, files: listing.files.length, bytes: listing.bytes, git: listing.git, skippedLinks: listing.skippedLinks.length, largeAbove: 2000, large: listing.files.length > 2000 };
}

/** This folder's VS Code chats, newest first. */
export function listEditorChats(db: Db, folder: unknown) {
  const real = realFolder(folder);
  const roots = db.prepare(`
    SELECT r.id, r.task AS title, r.created_at FROM runs r
    WHERE r.editor_folder = ? COLLATE NOCASE AND NOT EXISTS (SELECT 1 FROM chat_turns t WHERE t.run_id = r.id)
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
    commands: commandsChoice(body.commands),
    autoApprove: body.autoApprove === true,
  });
  return { runId: started.runId, modelId: started.route.modelId };
}

/** Which model a new chat's first message would use, why, and its estimated cost. Nothing is sent anywhere. */
export function previewEditorRoute(db: Db, paths: AppPaths, body: Record<string, unknown>) {
  const { decision } = planRoute(db, paths, { task: String(body.message ?? "") || "(empty)", source: { kind: "path", path: realFolder(body.folder), editor: true }, modelId: String(body.modelId || "auto") });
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
  for (let r: RunRow | undefined = latest; r; ) {
    const record = testedOf(r);
    if (record && r.status !== "cancelled") return { run: r, record };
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
    agentTurnId: agent?.id ?? null,
    totalCostUsd: turns.reduce((s, t) => s + (t.cost_usd || 0), 0),
    queue: listQueue(db, latest.id),
    tested: testedSummary(tested?.run ?? null, tested?.record ?? null),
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
  const folder = root.editor_folder!;
  if (!agent) return { runId: null, status: latest.status, applyAllowed: false, files: [] };
  const snap = snapshotOf(agent) as EditorSnapshotResult | null;
  const applyAllowed = TERMINAL_STATUSES.includes(latest.status) && TERMINAL_STATUSES.includes(agent.status);
  if (!snap) return { runId: agent.id, status: agent.status, applyAllowed: false, files: [] };
  const discarded = discardsOf(db, agent.id);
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

function requireIdle(db: Db, latest: RunRow) {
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
  const comparison = compareWithTested(root.editor_folder!, tested.record.files, { exclude: exclude(paths), overrides: ov });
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
