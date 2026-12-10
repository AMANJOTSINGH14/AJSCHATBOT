// Milestone 16: memory storage. Entries, the change log (Undo), per-chat memory state (incognito +
// the frozen snapshot), the user's switches, and the past-chat search index (SQLite FTS5).
// Everything lives in the user's own database: on the hosted site every person has their own file.

import { isCategory, termHits, type EntryLike, type MemoryCategory, type MemoryConfig, type PastChatHit } from "../core/memory";
import { chatRootOf } from "./chatSummary";
import type { Db, RunRow } from "./db";

export type Scope = "user" | `project:${string}`;

export interface MemoryEntry extends EntryLike {
  scope: string;
  status: "active" | "history";
  replaced_by: number | null;
  origin: "explicit" | "auto" | "manual";
  sensitive: number;
  source_run: string | null;
  source_chat: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryChange {
  id: number;
  run_id: string | null;
  op: "ADD" | "UPDATE" | "DELETE" | "FORGET";
  origin: string;
  entry_id: number | null;
  previous_id: number | null;
  before: string | null;
  category: string | null;
  text: string | null;
  undone: number;
  created_at: string;
}

const now = () => new Date().toISOString();

// ---------------------------------------------------------------------------------
// Switches (Settings → Memory)
// ---------------------------------------------------------------------------------

export interface MemoryPrefs {
  enabled?: boolean;
  autoSave?: boolean;
  search?: boolean;
}
const PREFS_KEY = "memory_prefs";

export function getMemoryPrefs(db: Db): MemoryPrefs {
  const row = db.prepare(`SELECT value FROM app_settings WHERE key=?`).get(PREFS_KEY) as { value: string } | undefined;
  try {
    return row ? (JSON.parse(row.value) as MemoryPrefs) : {};
  } catch {
    return {};
  }
}

export function setMemoryPrefs(db: Db, patch: Record<string, unknown>): MemoryPrefs {
  const next = { ...getMemoryPrefs(db) };
  for (const key of ["enabled", "autoSave", "search"] as const) {
    if (patch[key] === undefined) continue;
    if (typeof patch[key] !== "boolean") throw new Error(`${key} must be true or false.`);
    next[key] = patch[key] as boolean;
  }
  db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(PREFS_KEY, JSON.stringify(next));
  return next;
}

export function effectiveMemoryPrefs(db: Db, cfg: MemoryConfig): Required<MemoryPrefs> {
  const p = getMemoryPrefs(db);
  return { enabled: p.enabled ?? cfg.enabled, autoSave: p.autoSave ?? cfg.autoSave, search: p.search ?? cfg.search };
}

/**
 * Bumped by every change the user made on purpose (remember / forget / edits in Settings / Undo / reset):
 * an open chat re-renders its frozen memory once. Automatic saves don't bump it (they apply to new chats),
 * so the cached opening of a chat isn't thrown away mid-conversation.
 */
const VERSION_KEY = "memory_version";
export function memoryVersion(db: Db): number {
  const row = db.prepare(`SELECT value FROM app_settings WHERE key=?`).get(VERSION_KEY) as { value: string } | undefined;
  return row ? Number(row.value) || 0 : 0;
}
export function bumpMemoryVersion(db: Db): number {
  const next = memoryVersion(db) + 1;
  db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(VERSION_KEY, String(next));
  return next;
}

// ---------------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------------

/** Active entries of a scope, most recent first. */
export function activeEntries(db: Db, scope: string): MemoryEntry[] {
  return db.prepare(`SELECT * FROM memory_entries WHERE scope=? AND status='active' ORDER BY updated_at DESC, id DESC`).all(scope) as MemoryEntry[];
}

/** Replaced notes (History), newest first. */
export function historyEntries(db: Db, scope: string): MemoryEntry[] {
  return db.prepare(`SELECT * FROM memory_entries WHERE scope=? AND status='history' ORDER BY updated_at DESC, id DESC`).all(scope) as MemoryEntry[];
}

export function allEntries(db: Db): MemoryEntry[] {
  return db.prepare(`SELECT * FROM memory_entries ORDER BY scope, category, status, updated_at DESC, id DESC`).all() as MemoryEntry[];
}

export function getEntry(db: Db, id: number): MemoryEntry | undefined {
  return db.prepare(`SELECT * FROM memory_entries WHERE id=?`).get(id) as MemoryEntry | undefined;
}

export function insertEntry(db: Db, e: { scope: string; category: MemoryCategory; text: string; origin: MemoryEntry["origin"]; sensitive?: boolean; runId?: string | null; chatId?: string | null }): number {
  const t = now();
  const info = db
    .prepare(`INSERT INTO memory_entries(scope, category, text, origin, sensitive, source_run, source_chat, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(e.scope, e.category, e.text, e.origin, e.sensitive ? 1 : 0, e.runId ?? null, e.chatId ?? null, t, t);
  return Number(info.lastInsertRowid);
}

/** Moves an entry to History (it stays visible there, and Undo can bring it back). */
export function retireEntry(db: Db, id: number, note: string, replacedBy?: number): void {
  db.prepare(`UPDATE memory_entries SET status='history', note=?, replaced_by=?, updated_at=? WHERE id=?`).run(note, replacedBy ?? null, now(), id);
}

export function logChange(db: Db, c: { runId?: string | null; op: MemoryChange["op"]; origin: string; entryId?: number | null; previousId?: number | null; before?: unknown; category?: string | null; text?: string | null }): number {
  const info = db
    .prepare(`INSERT INTO memory_changes(run_id, op, origin, entry_id, previous_id, before, category, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(c.runId ?? null, c.op, c.origin, c.entryId ?? null, c.previousId ?? null, c.before === undefined ? null : JSON.stringify(c.before), c.category ?? null, c.text ?? null, now());
  return Number(info.lastInsertRowid);
}

export function changesOfRun(db: Db, runId: string): MemoryChange[] {
  return db.prepare(`SELECT * FROM memory_changes WHERE run_id=? ORDER BY id`).all(runId) as MemoryChange[];
}

/** Manual edit in Settings: changed in place (the user is correcting the note itself, not the facts changing). */
export function editEntry(db: Db, id: number, patch: { text?: unknown; category?: unknown }, maxChars: number): MemoryEntry {
  const e = getEntry(db, id);
  if (!e) throw new Error("Memory entry not found.");
  const text = patch.text === undefined ? e.text : String(patch.text).trim().replace(/\s+/g, " ");
  if (!text) throw new Error("Write something, or delete the entry instead.");
  if (text.length > maxChars) throw new Error(`Keep it under ${maxChars} characters.`);
  const category = patch.category === undefined ? e.category : patch.category;
  if (!isCategory(category) || (category === "project") !== e.scope.startsWith("project:")) throw new Error("Choose one of the memory categories.");
  db.prepare(`UPDATE memory_entries SET text=?, category=?, origin='manual', updated_at=? WHERE id=?`).run(text, category, now(), id);
  bumpMemoryVersion(db);
  return getEntry(db, id)!;
}

/** Deleted for good (Settings → Delete, "forget …"): the row is gone; the change log keeps a copy for Undo. */
export function deleteEntry(db: Db, id: number, opts: { runId?: string | null; origin: string }): MemoryEntry | undefined {
  const e = getEntry(db, id);
  if (!e) return undefined;
  db.prepare(`DELETE FROM memory_entries WHERE id=?`).run(id);
  logChange(db, { runId: opts.runId, op: "FORGET", origin: opts.origin, entryId: id, before: e, category: e.category, text: e.text });
  return e;
}

/** Everything (entries, history, change log). Chats and their search index are not touched. */
export function resetMemory(db: Db): { deleted: number } {
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM memory_entries`).get() as { n: number }).n;
  db.prepare(`DELETE FROM memory_entries`).run();
  db.prepare(`DELETE FROM memory_changes`).run();
  db.prepare(`UPDATE chat_memory SET system_text=NULL, version=NULL`).run();
  bumpMemoryVersion(db);
  return { deleted: n };
}

/** Reverses one change (Undo under a reply, or in Settings). */
export function undoChange(db: Db, changeId: number): MemoryChange {
  const c = db.prepare(`SELECT * FROM memory_changes WHERE id=?`).get(changeId) as MemoryChange | undefined;
  if (!c) throw new Error("That change was not found (memory may have been reset).");
  if (c.undone) throw new Error("That change was already undone.");
  if (c.op === "ADD" && c.entry_id) db.prepare(`DELETE FROM memory_entries WHERE id=?`).run(c.entry_id);
  if (c.op === "UPDATE") {
    if (c.entry_id) db.prepare(`DELETE FROM memory_entries WHERE id=?`).run(c.entry_id);
    if (c.previous_id) db.prepare(`UPDATE memory_entries SET status='active', note=NULL, replaced_by=NULL, updated_at=? WHERE id=?`).run(now(), c.previous_id);
  }
  if (c.op === "DELETE" && c.entry_id) db.prepare(`UPDATE memory_entries SET status='active', note=NULL, updated_at=? WHERE id=?`).run(now(), c.entry_id);
  if (c.op === "FORGET" && c.before) {
    const e = JSON.parse(c.before) as MemoryEntry;
    if (!getEntry(db, e.id)) {
      db.prepare(`INSERT INTO memory_entries(id, scope, category, text, status, replaced_by, origin, sensitive, source_run, source_chat, note, created_at, updated_at) VALUES (@id, @scope, @category, @text, @status, @replaced_by, @origin, @sensitive, @source_run, @source_chat, @note, @created_at, @updated_at)`).run(e);
    }
  }
  db.prepare(`UPDATE memory_changes SET undone=1 WHERE id=?`).run(changeId);
  bumpMemoryVersion(db);
  return { ...c, undone: 1 };
}

// ---------------------------------------------------------------------------------
// Chats: incognito, project, the frozen snapshot
// ---------------------------------------------------------------------------------

export interface ChatMemoryRow {
  root_id: string;
  incognito: number;
  project: string | null;
  categories: string | null;
  system_text: string | null;
  version: number | null;
  created_at: string;
}

/** The project a run works on, as a stable key ("fixture:calculator", "path:C:\\code\\app", "empty:<save folder>"); null for Just chat. */
export function projectKeyOf(run: Pick<RunRow, "source_kind" | "source_label">): string | null {
  return run.source_kind === "chat" ? null : `${run.source_kind}:${run.source_label}`;
}

/** One definition for the whole app (an alternative of a turn belongs to that turn's chat). */
export { chatRootOf };

export function getChatMemory(db: Db, rootId: string): ChatMemoryRow | undefined {
  return db.prepare(`SELECT * FROM chat_memory WHERE root_id=?`).get(rootId) as ChatMemoryRow | undefined;
}

export function ensureChatMemory(db: Db, rootId: string, init: { incognito?: boolean; project?: string | null }): ChatMemoryRow {
  db.prepare(`INSERT OR IGNORE INTO chat_memory(root_id, incognito, project, created_at) VALUES (?, ?, ?, ?)`).run(rootId, init.incognito ? 1 : 0, init.project ?? null, now());
  return getChatMemory(db, rootId)!;
}

export function saveChatSnapshot(db: Db, rootId: string, s: { categories: MemoryCategory[]; systemText: string | null; version: number }): void {
  db.prepare(`UPDATE chat_memory SET categories=?, system_text=?, version=? WHERE root_id=?`).run(JSON.stringify(s.categories), s.systemText, s.version, rootId);
}

export const isIncognito = (db: Db, rootId: string) => getChatMemory(db, rootId)?.incognito === 1;

// ---------------------------------------------------------------------------------
// Past-chat search (SQLite FTS5)
// ---------------------------------------------------------------------------------

/**
 * Makes a finished turn searchable (its message + the reply). Incognito chats and comparison branches are never indexed.
 * Milestone 19: an alternative of a turn isn't indexed by itself; once you use it, the turn is indexed with its reply.
 */
export function indexTurn(db: Db, runId: string): void {
  const run = db.prepare(`SELECT r.id, r.task, COALESCE(alt.final_text, r.final_text) AS final_text, r.source_kind, r.source_label, r.comparison_id, r.alternative_of, r.created_at
    FROM runs r LEFT JOIN runs alt ON alt.id = r.adopted_alt WHERE r.id=?`).get(runId) as
    | (Pick<RunRow, "id" | "task" | "final_text" | "source_kind" | "source_label" | "comparison_id" | "alternative_of" | "created_at">)
    | undefined;
  if (!run || run.comparison_id || run.alternative_of) return;
  const root = chatRootOf(db, runId);
  if (isIncognito(db, root)) return;
  const message = (db.prepare(`SELECT message FROM chat_turns WHERE run_id=?`).get(runId) as { message: string } | undefined)?.message ?? run.task;
  db.prepare(`DELETE FROM chat_index WHERE run_id=?`).run(runId);
  db.prepare(`INSERT INTO chat_index(run_id, root_id, project, created_at, content) VALUES (?, ?, ?, ?, ?)`).run(runId, root, projectKeyOf(run) ?? "", run.created_at, `${message}\n\n${(run.final_text ?? "").slice(0, 6000)}`);
}

export function unindexRuns(db: Db, runIds: string[]): void {
  const del = db.prepare(`DELETE FROM chat_index WHERE run_id=?`);
  for (const id of runIds) del.run(id);
}

/**
 * Whether a chat has anything to search: an indexed, non-incognito chat in its scope from before it started.
 * Fixed for the chat's life (only deleting those chats changes it), so offering the search tool on that
 * basis doesn't change a chat's prompt prefix between turns — and a first chat pays nothing for the tool.
 */
export function hasSearchableChats(db: Db, q: { excludeRoot: string; project: string | null; before: string }): boolean {
  try {
    return Boolean(
      db
        .prepare(
          `SELECT 1 FROM chat_index WHERE root_id != ? AND project = ? AND created_at < ?
             AND root_id NOT IN (SELECT root_id FROM chat_memory WHERE incognito = 1) LIMIT 1`,
        )
        .get(q.excludeRoot, q.project ?? "", q.before),
    );
  } catch {
    return false;
  }
}

/**
 * Keyword search over this user's chats. Like Claude's: a chat outside a project searches chats outside
 * projects; a project chat searches that project's chats. Never the current chat, never incognito chats.
 * OR query ranked by bm25; weak matches (fewer than half the terms, at least 1 — 2 when there are 3+) are dropped.
 */
export function searchChats(db: Db, q: { query: string; terms: string[]; excludeRoot: string; project: string | null; maxResults: number; perChat: number; snippetTokens: number }): PastChatHit[] {
  let rows: { run_id: string; root_id: string; created_at: string; content: string; snip: string; score: number }[];
  try {
    rows = db
      .prepare(
        `SELECT run_id, root_id, created_at, content, snippet(chat_index, 4, '', '', '…', ?) AS snip, bm25(chat_index) AS score
         FROM chat_index WHERE chat_index MATCH ? AND root_id != ? AND project = ?
           AND root_id NOT IN (SELECT root_id FROM chat_memory WHERE incognito = 1)
         ORDER BY score LIMIT 60`,
      )
      .all(Math.max(4, Math.min(64, q.snippetTokens)), q.query, q.excludeRoot, q.project ?? "") as typeof rows;
  } catch {
    return [];
  }
  const need = q.terms.length >= 3 ? 2 : 1;
  const perChat = new Map<string, number>();
  const hits: PastChatHit[] = [];
  for (const r of rows) {
    if (termHits(r.content, q.terms) < need) continue;
    const n = perChat.get(r.root_id) ?? 0;
    if (n >= q.perChat) continue;
    perChat.set(r.root_id, n + 1);
    const title = (db.prepare(`SELECT task FROM runs WHERE id=?`).get(r.root_id) as { task: string } | undefined)?.task ?? "(deleted chat)";
    hits.push({ rootId: r.root_id, runId: r.run_id, title: title.replace(/\s+/g, " ").slice(0, 80), date: r.created_at, snippet: r.snip.replace(/\s+/g, " ").trim() });
    if (hits.length >= q.maxResults) break;
  }
  return hits;
}
