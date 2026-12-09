import type { EditorSnapshotResult, TestedRecord } from "../core/editorSnapshot";
import { getRun, type Db, type RunRow } from "./db";

// Milestone 17: small queries for chats from the VS Code extension.

/** The turn before `runId` in its chat (null for the first turn). */
export function previousTurn(db: Db, runId: string): RunRow | null {
  const link = db.prepare(`SELECT previous_id FROM chat_turns WHERE run_id=?`).get(runId) as { previous_id: string } | undefined;
  return link ? (getRun(db, link.previous_id) ?? null) : null;
}

/** The latest turn at or before `runId` in which the agent worked (re-run-checks turns are skipped). */
export function latestAgentTurn(db: Db, runId: string): RunRow | null {
  for (let r: RunRow | null | undefined = getRun(db, runId); r; r = previousTurn(db, r.id)) {
    if (!r.check_only) return r;
  }
  return null;
}

export function discardsOf(db: Db, runId: string): Set<string> {
  return new Set((db.prepare(`SELECT path FROM editor_discards WHERE run_id=?`).all(runId) as { path: string }[]).map((r) => r.path));
}

export function addDiscards(db: Db, runId: string, paths: string[]): void {
  const stmt = db.prepare(`INSERT OR IGNORE INTO editor_discards(run_id, path, created_at) VALUES (?, ?, ?)`);
  const at = new Date().toISOString();
  db.transaction(() => {
    for (const p of paths) stmt.run(runId, p, at);
  })();
}

export function snapshotOf(run: Pick<RunRow, "editor_snapshot">): EditorSnapshotResult | null {
  try {
    const s = run.editor_snapshot ? JSON.parse(run.editor_snapshot) : null;
    return s && typeof s === "object" && "files" in s ? (s as EditorSnapshotResult) : null;
  } catch {
    return null;
  }
}

export function testedOf(run: Pick<RunRow, "tested">): TestedRecord | null {
  try {
    return run.tested ? (JSON.parse(run.tested) as TestedRecord) : null;
  } catch {
    return null;
  }
}

export function saveTested(db: Db, runId: string, record: TestedRecord): void {
  db.prepare(`UPDATE runs SET tested=? WHERE id=?`).run(JSON.stringify(record), runId);
}
