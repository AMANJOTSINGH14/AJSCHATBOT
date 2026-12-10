import type { AppPaths } from "../config";
import { findModelWith } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import { estimateTextTokens, prepareChatHistory, type HistoryTurn, type StoredSummary } from "../core/chatContext";
import { contextBudget } from "../core/contextManager";
import { coverageLabel, handoffBudget, parseSnapshot, redactSecrets, renderSnapshot, throughTurn, validateImport, type SnapshotParts } from "../core/contextSnapshot";
import type { ModelInfo } from "../core/models";
import { DEFAULT_SETTINGS, type RunSettings } from "../core/policy";
import type { ModelProvider, Pricing } from "../core/types";
import { credentialValues } from "../env";
import { chatRootOf, getChatSummary, saveChatSummary } from "../store/chatSummary";
import { appendEvent, getRun, TERMINAL_STATUSES, type Db, type RunRow } from "../store/db";
import { chatHistory } from "./chat";

// Portable chat context (Milestone 12). Read requestSnapshot() first.
//
// A snapshot is built with the least work that gives a CURRENT result:
//   1. a stored snapshot of exactly this chat state (same latest turn, same summary version,
//      same budget) is reused: zero model calls;
//   2. otherwise the saved rolling summary + ONLY the turns after it (+ a pending request) is
//      rendered; if that fits the handoff budget it is used as is: zero model calls;
//   3. otherwise the worker runs the existing compactor with the chat's own model, connection
//      and spend limit (which also advances the chat's saved summary for later turns).
// The server only ever does 1–2; step 3 is queued for the worker (no model calls in the server).

export interface SnapshotRow {
  id: number;
  root_id: string;
  state_key: string;
  status: "queued" | "running" | "ready" | "failed";
  through_turn: number;
  through_turn_id: string | null;
  pending_run_id: string | null;
  pending_turn: number | null;
  summary_version: number | null;
  budget_tokens: number;
  markdown: string | null;
  tokens: number;
  title: string | null;
  model_id: string | null;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  redactions: number;
  refreshed_id: number | null;
  /** Milestone 20: the export stops at this turn ("Branch from here"); null = the whole chat. */
  upto_turn_id: string | null;
  error: string | null;
  worker_id: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface ChatImportRow {
  id: number;
  root_id: string;
  title: string;
  covers: string;
  markdown: string;
  tokens: number;
  source: "file" | "chat";
  source_chat_id: string | null;
  snapshot_id: number | null;
  pending_run_id: string | null;
  condensed: string | null;
  condensed_tokens: number | null;
  condensed_for: string | null;
  redactions: number;
  created_at: string;
  updated_at: string;
}

export function getSnapshot(db: Db, id: number): SnapshotRow | undefined {
  return db.prepare(`SELECT * FROM context_snapshots WHERE id = ?`).get(id) as SnapshotRow | undefined;
}

export function getChatImport(db: Db, rootId: string): ChatImportRow | undefined {
  return db.prepare(`SELECT * FROM chat_imports WHERE root_id = ?`).get(rootId) as ChatImportRow | undefined;
}

/** Every credential value AJS knows (stored connections + environment keys): never exported. */
export function knownSecrets(db: Db, paths: AppPaths): string[] {
  return [...credentialValues(), ...new ConnectionStore(db, paths.dataDir).secrets.allValues()];
}

// ---------------------------------------------------------------------------
// The chat's current state
// ---------------------------------------------------------------------------

export interface ChatState {
  root: string;
  title: string;
  latest: RunRow;
  /** Complete turns, oldest first (n = position in the chat). */
  complete: Array<HistoryTurn & { model: string }>;
  pending: { n: number; message: string; runId: string } | null;
  /** The saved rolling summary, when it really covers a prefix of `complete`. */
  summary: StoredSummary | null;
  background: ChatImportRow | undefined;
  model: ModelInfo;
  settings: RunSettings;
  budget: number;
  key: string;
  /** Milestone 20: the state is cut at this (earlier) turn; null = the chat as it is now. */
  upto: string | null;
}

export function chatState(db: Db, paths: AppPaths, anyTurnId: string, uptoTurnId?: string | null): ChatState {
  const first = getRun(db, anyTurnId);
  if (!first) throw new NotFound("Chat not found.");
  const all = chatHistory(db, anyTurnId);
  // Milestone 20: "Branch from here" exports the conversation only up to an earlier turn.
  const cutAt = uptoTurnId ? all.findIndex((t) => t.id === uptoTurnId) : all.length - 1;
  if (cutAt < 0) throw new NotFound("That turn isn't part of this chat.");
  const turns = all.slice(0, cutAt + 1);
  const upto = cutAt < all.length - 1 ? turns[cutAt].id : null;
  // Milestone 19: a turn whose alternative you use answered with that alternative's reply.
  const adoptedReply = (id: string) => db.prepare(`SELECT a.final_text FROM runs r JOIN runs a ON a.id = r.adopted_alt WHERE r.id = ?`).get(id) as { final_text: string | null } | undefined;
  const root = turns[0].id;
  const latest = getRun(db, turns[turns.length - 1].id)!;
  const isPending = !TERMINAL_STATUSES.includes(latest.status);
  const complete = (isPending ? turns.slice(0, -1) : turns).map((t, i) => {
    const alt = adoptedReply(t.id);
    return { id: t.id, n: i + 1, message: t.message, reply: alt ? alt.final_text : t.final_text, status: t.status, model: t.model_id };
  });
  const pending = isPending ? { n: turns.length, message: turns[turns.length - 1].message, runId: latest.id } : null;
  let summary = getChatSummary(db, chatRootOf(db, root));
  if (summary && (summary.coveredTurns > complete.length || complete[summary.coveredTurns - 1]?.id !== summary.coveredTurnId)) summary = null;
  const model = findModelWith(new ConnectionStore(db, paths.dataDir), latest.model_id);
  if (!model) throw new Error(`The chat's model "${latest.model_id}" is no longer in the catalog.`);
  const settings: RunSettings = { ...DEFAULT_SETTINGS, ...JSON.parse(latest.settings) };
  const budget = handoffBudget(contextBudget({ contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens }, settings).inputLimit);
  const background = getChatImport(db, root);
  const key = `${root}|${latest.id}:${isPending ? "pending" : latest.status}|b${budget}|i${background?.updated_at ?? "-"}${upto ? "|upto" : ""}`;
  return { root, title: turns[0].message, latest, complete, pending, summary, background, model, settings, budget, key, upto };
}

export class NotFound extends Error {}

// ---------------------------------------------------------------------------
// Building a snapshot
// ---------------------------------------------------------------------------

export interface Composed {
  markdown: string;
  tokens: number;
  through: number;
  summaryVersion: number | null;
  redactions: number;
  usage: { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
}

export interface CompactorDeps {
  summarizer: ModelProvider;
  pricing: Pricing;
  remainingUsd: () => number;
  signal?: AbortSignal;
  retryBackoffMs?: number;
  onCall?: (e: { phase: string; [k: string]: unknown }) => void;
}

/**
 * Render the snapshot for a chat state. Without `compactor` it never calls a model and returns
 * "needs_model" when the summary + newer turns don't fit the handoff budget.
 */
export async function composeSnapshot(db: Db, st: ChatState, secrets: string[], compactor?: CompactorDeps): Promise<Composed | "needs_model"> {
  let redactions = 0;
  const clean = (t: string) => {
    const r = redactSecrets(t, secrets);
    redactions += r.redactions;
    return r.text;
  };
  const parts = (summary: StoredSummary | null, turns: ChatState["complete"]): SnapshotParts => ({
    title: clean(st.title),
    sourceChatId: st.root,
    exportedAt: new Date().toISOString(),
    summary: summary ? { text: clean(summary.text), coveredTurns: summary.coveredTurns } : null,
    turns: turns.map((t) => ({ n: t.n, message: clean(t.message), reply: t.reply === null ? null : clean(t.reply), status: t.status, model: t.model })),
    pending: st.pending ? { n: st.pending.n, message: clean(st.pending.message) } : null,
    background: st.background ? { title: st.background.title, markdown: clean(st.background.markdown) } : null,
  });
  const uncovered = st.complete.slice(st.summary?.coveredTurns ?? 0);
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const done = (p: SnapshotParts, version: number | null): Composed => {
    const markdown = renderSnapshot(p);
    return { markdown, tokens: estimateTextTokens(markdown), through: throughTurn(p), summaryVersion: version, redactions, usage };
  };

  redactions = 0;
  const direct = parts(st.summary, uncovered);
  if (estimateTextTokens(renderSnapshot(direct)) <= st.budget) return done(direct, st.summary?.version ?? null);
  if (!compactor) return "needs_model";

  // Too long: the existing compactor folds the oldest turns into the chat's rolling summary.
  const frame = estimateTextTokens(renderSnapshot(parts(null, [])));
  const fit = Math.floor((st.budget - frame) * 0.9);
  if (fit < 120) throw new Error(`The handoff budget (${st.budget} tokens) leaves no room for the conversation itself.`);
  const byId = new Map(st.complete.map((t) => [t.id, t]));
  const prepared = await prepareChatHistory({
    turns: uncovered,
    summary: st.summary,
    overheadTokens: 0,
    budget: contextBudget({ contextWindow: st.model.contextWindow, maxOutputTokens: st.model.maxOutputTokens }, st.settings),
    chatOnly: true,
    summarizer: compactor.summarizer,
    pricing: compactor.pricing,
    remainingUsd: () => compactor.remainingUsd() - usage.costUsd,
    signal: compactor.signal,
    maxRetries: st.settings.maxModelRetries,
    retryBackoffMs: compactor.retryBackoffMs,
    historyLimit: { fit, compact: Math.floor(fit * 0.75) },
    save: (next, expected) => saveChatSummary(db, chatRootOf(db, st.root), next, expected, st.model.id),
    onCall: (e) => {
      if (e.phase === "start") usage.calls++;
      if (e.phase === "done") {
        usage.inputTokens += e.usage.inputTokens;
        usage.outputTokens += e.usage.outputTokens;
        usage.costUsd += e.costUsd;
      }
      compactor.onCall?.(e as never);
    },
  });
  redactions = 0;
  return done(parts(prepared.summary, prepared.verbatim.map((t) => byId.get(t.id) ?? { ...t, model: "" })), prepared.summary?.version ?? null);
}

/**
 * "Export context" / "New chat with import": the snapshot of a chat as it is NOW. Reuses a stored
 * snapshot of the same state (zero calls); builds one without a model when it fits; otherwise
 * queues it for the worker. A double click or a reload returns the same row.
 */
export async function requestSnapshot(db: Db, paths: AppPaths, anyTurnId: string, uptoTurnId?: string): Promise<{ snapshot: SnapshotRow; reused: boolean }> {
  const st = chatState(db, paths, anyTurnId, uptoTurnId);
  const existing = db.prepare(`SELECT * FROM context_snapshots WHERE state_key = ? AND status IN ('ready','queued','running') ORDER BY id DESC LIMIT 1`).get(st.key) as SnapshotRow | undefined;
  if (existing && (existing.status !== "ready" || existing.summary_version === (st.summary?.version ?? null))) return { snapshot: existing, reused: existing.status === "ready" };
  const composed = await composeSnapshot(db, st, knownSecrets(db, paths));
  return db.transaction(() => {
    // Someone queued the same state meanwhile: never two compactions for one state.
    const raced = db.prepare(`SELECT * FROM context_snapshots WHERE state_key = ? AND status IN ('queued','running') ORDER BY id DESC LIMIT 1`).get(st.key) as SnapshotRow | undefined;
    if (raced && composed === "needs_model") return { snapshot: raced, reused: false };
    const info = insertSnapshot(db, st, composed);
    return { snapshot: getSnapshot(db, info)!, reused: false };
  }).immediate();
}

function insertSnapshot(db: Db, st: ChatState, composed: Composed | "needs_model"): number {
  const now = new Date().toISOString();
  const ready = composed !== "needs_model";
  const info = db
    .prepare(
      `INSERT INTO context_snapshots (root_id, state_key, status, through_turn, through_turn_id, pending_run_id, pending_turn, summary_version, budget_tokens, markdown, tokens, title, model_id, redactions, created_at, finished_at, upto_turn_id)
       VALUES (@root, @key, @status, @through, @throughId, @pendingRun, @pendingTurn, @version, @budget, @markdown, @tokens, @title, @model, @redactions, @now, @finished, @upto)`,
    )
    .run({
      root: st.root,
      key: st.key,
      status: ready ? "ready" : "queued",
      through: ready ? composed.through : st.complete.length,
      throughId: st.complete[st.complete.length - 1]?.id ?? null,
      pendingRun: st.pending?.runId ?? null,
      pendingTurn: st.pending?.n ?? null,
      version: ready ? composed.summaryVersion : null,
      budget: st.budget,
      markdown: ready ? composed.markdown : null,
      tokens: ready ? composed.tokens : 0,
      title: st.title.slice(0, 200),
      model: st.model.id,
      redactions: ready ? composed.redactions : 0,
      now,
      finished: ready ? now : null,
      upto: st.upto,
    });
  return Number(info.lastInsertRowid);
}

/** Worker: claim the oldest snapshot that needs the compactor. */
export function claimQueuedSnapshot(db: Db, workerId: string): SnapshotRow | undefined {
  return db.transaction(() => {
    const row = db.prepare(`SELECT * FROM context_snapshots WHERE status = 'queued' ORDER BY id LIMIT 1`).get() as SnapshotRow | undefined;
    if (!row) return undefined;
    db.prepare(`UPDATE context_snapshots SET status = 'running', worker_id = ? WHERE id = ? AND status = 'queued'`).run(workerId, row.id);
    return { ...row, status: "running" as const };
  }).immediate();
}

/** Worker: build a queued snapshot with the compactor and store it (or the reason it failed). */
export async function buildQueuedSnapshot(db: Db, paths: AppPaths, row: SnapshotRow, compactor: CompactorDeps): Promise<SnapshotRow> {
  try {
    const st = chatState(db, paths, row.root_id, row.upto_turn_id);
    const composed = (await composeSnapshot(db, st, knownSecrets(db, paths), compactor)) as Composed;
    db.prepare(
      `UPDATE context_snapshots SET status='ready', state_key=?, through_turn=?, through_turn_id=?, pending_run_id=?, pending_turn=?, summary_version=?, budget_tokens=?, markdown=?, tokens=?, redactions=?,
         calls=calls+?, input_tokens=input_tokens+?, output_tokens=output_tokens+?, cost_usd=cost_usd+?, error=NULL, finished_at=? WHERE id=?`,
    ).run(st.key, composed.through, st.complete[st.complete.length - 1]?.id ?? null, st.pending?.runId ?? null, st.pending?.n ?? null, composed.summaryVersion, st.budget, composed.markdown, composed.tokens, composed.redactions, composed.usage.calls, composed.usage.inputTokens, composed.usage.outputTokens, composed.usage.costUsd, new Date().toISOString(), row.id);
  } catch (err) {
    db.prepare(`UPDATE context_snapshots SET status='failed', error=?, finished_at=? WHERE id=?`).run(`The context could not be compacted: ${(err as Error).message}`, new Date().toISOString(), row.id);
  }
  return getSnapshot(db, row.id)!;
}

// ---------------------------------------------------------------------------
// Imported context
// ---------------------------------------------------------------------------

export interface ImportInput {
  snapshotId?: unknown;
  markdown?: unknown;
}

export interface PreparedImport {
  title: string;
  covers: string;
  markdown: string;
  tokens: number;
  source: "file" | "chat";
  sourceChatId: string | null;
  snapshotId: number | null;
  pendingRunId: string | null;
  redactions: number;
}

/** Validate an import (a stored snapshot, or the contents of a chosen file) without storing anything. */
export function prepareImport(db: Db, paths: AppPaths, input: ImportInput): PreparedImport {
  if (input.snapshotId !== undefined && input.snapshotId !== null) {
    const snap = getSnapshot(db, Number(input.snapshotId));
    if (!snap) throw new NotFound("That context snapshot no longer exists.");
    if (snap.status !== "ready" || !snap.markdown) throw new Error("The context is still being prepared; try again in a moment.");
    const parsed = parseSnapshot(snap.markdown);
    return { title: parsed.title, covers: parsed.covers, markdown: snap.markdown, tokens: snap.tokens, source: "chat", sourceChatId: snap.root_id, snapshotId: snap.id, pendingRunId: snap.pending_run_id, redactions: snap.redactions };
  }
  const text = validateImport(input.markdown).replace(/\r\n/g, "\n");
  const red = redactSecrets(text, knownSecrets(db, paths));
  const parsed = parseSnapshot(red.text);
  return { title: parsed.title, covers: parsed.covers, markdown: red.text, tokens: parsed.tokens, source: "file", sourceChatId: null, snapshotId: null, pendingRunId: null, redactions: red.redactions };
}

/** Attach imported context to a chat (by its root). One per chat: a new import replaces the old one. */
export function attachImport(db: Db, rootId: string, imp: PreparedImport): ChatImportRow {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO chat_imports (root_id, title, covers, markdown, tokens, source, source_chat_id, snapshot_id, pending_run_id, redactions, created_at, updated_at)
     VALUES (@root, @title, @covers, @markdown, @tokens, @source, @sourceChat, @snapshot, @pending, @redactions, @now, @now)
     ON CONFLICT(root_id) DO UPDATE SET title=@title, covers=@covers, markdown=@markdown, tokens=@tokens, source=@source, source_chat_id=@sourceChat, snapshot_id=@snapshot,
       pending_run_id=@pending, redactions=@redactions, condensed=NULL, condensed_tokens=NULL, condensed_for=NULL, updated_at=@now`,
  ).run({ root: rootId, title: imp.title, covers: imp.covers, markdown: imp.markdown, tokens: imp.tokens, source: imp.source, sourceChat: imp.sourceChatId, snapshot: imp.snapshotId, pending: imp.pendingRunId, redactions: imp.redactions, now });
  appendEvent(db, rootId, { type: "context_imported", payload: { title: imp.title, covers: imp.covers, tokens: imp.tokens, source: imp.source, redactions: imp.redactions, note: "Loaded once as background for this chat's next requests." } });
  return getChatImport(db, rootId)!;
}

/** Attach to an existing chat (any of its turn ids); the chat's messages and your draft are untouched. */
export function importIntoChat(db: Db, paths: AppPaths, anyTurnId: string, input: ImportInput): ChatImportRow {
  if (!getRun(db, anyTurnId)) throw new NotFound("Chat not found.");
  const root = chatHistory(db, anyTurnId)[0].id;
  if (input.snapshotId !== undefined && getSnapshot(db, Number(input.snapshotId))?.root_id === root) throw new Error("That context comes from this same chat.");
  return attachImport(db, root, prepareImport(db, paths, input));
}

export function removeImport(db: Db, anyTurnId: string): boolean {
  if (!getRun(db, anyTurnId)) throw new NotFound("Chat not found.");
  return db.prepare(`DELETE FROM chat_imports WHERE root_id = ?`).run(chatHistory(db, anyTurnId)[0].id).changes === 1;
}

/**
 * Worker tick: snapshots (and context imported from them) that were taken while a reply was still
 * running are refreshed once that reply has finished. Returns how many were refreshed.
 */
export async function refreshPendingContext(db: Db, paths: AppPaths): Promise<number> {
  let n = 0;
  const finished = (runId: string | null) => Boolean(runId && TERMINAL_STATUSES.includes(getRun(db, runId)?.status ?? "queued"));
  const stale = db.prepare(`SELECT * FROM context_snapshots WHERE status='ready' AND pending_run_id IS NOT NULL AND refreshed_id IS NULL`).all() as SnapshotRow[];
  for (const s of stale) {
    if (!finished(s.pending_run_id) || !getRun(db, s.root_id)) continue;
    const fresh = await requestSnapshot(db, paths, s.root_id);
    db.prepare(`UPDATE context_snapshots SET refreshed_id=? WHERE id=?`).run(fresh.snapshot.id, s.id);
    n++;
  }
  const imports = db.prepare(`SELECT * FROM chat_imports WHERE pending_run_id IS NOT NULL AND source_chat_id IS NOT NULL`).all() as ChatImportRow[];
  for (const imp of imports) {
    if (!finished(imp.pending_run_id) || !getRun(db, imp.source_chat_id!)) continue;
    const fresh = await requestSnapshot(db, paths, imp.source_chat_id!);
    if (fresh.snapshot.status !== "ready") continue; // being compacted: next tick
    const prepared = prepareImport(db, paths, { snapshotId: fresh.snapshot.id });
    attachImport(db, imp.root_id, { ...prepared, pendingRunId: null });
    appendEvent(db, imp.root_id, { type: "imported_context_refreshed", payload: { covers: prepared.covers, tokens: prepared.tokens, note: "The reply that was pending when this context was imported has finished; the context now includes it." } });
    n++;
  }
  return n;
}

/** For the run-detail view. */
export function importView(db: Db, anyTurnId: string) {
  const root = chatRootOf(db, anyTurnId);
  const imp = getChatImport(db, root);
  return imp ? { title: imp.title, covers: imp.covers, tokens: imp.tokens, source: imp.source, pending: Boolean(imp.pending_run_id), condensedTokens: imp.condensed_tokens, redactions: imp.redactions, updatedAt: imp.updated_at } : null;
}

export { coverageLabel };
