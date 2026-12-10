import type { HistoryTurn, StoredSummary } from "../core/chatContext";
import type { Db } from "./db";

// Storage for chat summaries (Milestone 10). One row per chat, keyed by the chat's FIRST turn
// (its stable root). Original messages are never modified; the summary only says how many
// turns from the start it covers and which turn was the last one fully covered.

/**
 * The stable root of the chat that `runId` belongs to (a comparison branch or a single run is its own root).
 * Milestone 19: an alternative of a turn ("Try with…" in VS Code) belongs to that turn's chat, so it
 * gets the chat's incognito state, saved memory and imported context, never a fresh chat's.
 */
export function chatRootOf(db: Db, runId: string): string {
  const link = db.prepare("SELECT root_id FROM chat_turns WHERE run_id = ?").get(runId) as { root_id: string } | undefined;
  if (link) return link.root_id;
  const alt = db.prepare("SELECT alternative_of FROM runs WHERE id = ?").get(runId) as { alternative_of: string | null } | undefined;
  return alt?.alternative_of ? chatRootOf(db, alt.alternative_of) : runId;
}

export function getChatSummary(db: Db, rootId: string): StoredSummary | null {
  const row = db.prepare("SELECT summary, covered_turn_id, covered_turns, version FROM chat_summaries WHERE root_id = ?").get(rootId) as
    | { summary: string; covered_turn_id: string; covered_turns: number; version: number }
    | undefined;
  return row ? { text: row.summary, coveredTurnId: row.covered_turn_id, coveredTurns: row.covered_turns, version: row.version } : null;
}

/**
 * Save a new summary and its coverage marker in ONE short transaction, only if nobody saved a
 * newer version meanwhile (optimistic check). Coverage never moves backwards. No model call
 * ever happens inside this transaction.
 */
export function saveChatSummary(
  db: Db,
  rootId: string,
  next: Omit<StoredSummary, "version">,
  expectedVersion: number,
  modelId: string,
): StoredSummary | "conflict" {
  return db.transaction(() => {
    const current = getChatSummary(db, rootId);
    if ((current?.version ?? 0) !== expectedVersion) return "conflict" as const;
    if (current && next.coveredTurns < current.coveredTurns) return "conflict" as const;
    const version = expectedVersion + 1;
    db.prepare(
      `INSERT INTO chat_summaries(root_id, summary, covered_turn_id, covered_turns, version, model_id, updated_at)
       VALUES (@root, @summary, @covered, @count, @version, @model, @at)
       ON CONFLICT(root_id) DO UPDATE SET summary=@summary, covered_turn_id=@covered, covered_turns=@count, version=@version, model_id=@model, updated_at=@at`,
    ).run({ root: rootId, summary: next.text, covered: next.coveredTurnId, count: next.coveredTurns, version, model: modelId, at: new Date().toISOString() });
    return { ...next, version };
  }).immediate();
}

/**
 * The turns of `runId`'s chat that come BEFORE it and AFTER the summary's last covered turn,
 * oldest first. Only those rows are read (never the whole transcript once a summary exists).
 */
export function uncoveredTurns(db: Db, runId: string, summary: StoredSummary | null): HistoryTurn[] {
  const root = chatRootOf(db, runId);
  // An alternative of a turn sees the turns before that turn (never the turn it replaces).
  const current = db.prepare("SELECT COALESCE(o.rowid, r.rowid) AS r FROM runs r LEFT JOIN runs o ON o.id = r.alternative_of WHERE r.id = ?").get(runId) as { r: number } | undefined;
  if (!current) return [];
  const coveredRow = summary ? ((db.prepare("SELECT rowid AS r FROM runs WHERE id = ?").get(summary.coveredTurnId) as { r: number } | undefined)?.r ?? 0) : 0;
  const rows = db
    .prepare(
      `SELECT r.id, COALESCE(t.message, r.task) AS message, COALESCE(alt.final_text, r.final_text) AS reply, COALESCE(alt.status, r.status) AS status
       FROM runs r LEFT JOIN chat_turns t ON t.run_id = r.id LEFT JOIN runs alt ON alt.id = r.adopted_alt
       WHERE (r.id = @root OR t.root_id = @root) AND r.rowid < @current AND r.rowid > @covered
       ORDER BY r.rowid`,
    )
    .all({ root, current: current.r, covered: coveredRow }) as Array<{ id: string; message: string; reply: string | null; status: string }>;
  const offset = summary?.coveredTurns ?? 0;
  return rows.map((t, i) => ({ ...t, n: offset + i + 1 }));
}
