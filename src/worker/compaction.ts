import fs from "node:fs";
import path from "node:path";
import { compactTurnCopies, type CompactResult } from "../core/compactTurn";
import { getRun, TERMINAL_STATUSES, type Db, type RunRow } from "../store/db";
import { alternativesOf, snapshotOf } from "../store/editor";

// Milestone 25: which finished VS Code turns can share their unchanged files with their baseline
// (src/core/compactTurn.ts), and doing it in the background, one turn at a time.
//
// A turn's copies are compacted only when nothing can use them for anything but reading:
// - the turn (or another model's try of it) is finished: running and paused turns are never touched;
// - it is older than the chat's latest turn in which the agent worked and whose snapshot is taken.
//   That turn, its tries (and the version in use), and the turn its carried changes came from (its
//   tries read it) keep real copies, and so does every newer turn. The next message carries changes
//   only from that latest turn, Apply and the panel's options use only it, so older turns' copies
//   are only ever read: Changes and diffs, the timeline's checkpoints (baselines), the website's copies.

/** Written into a run's folder once its copies are compacted. */
export const COMPACTED_MARK = "compacted.json";

function chatTurnsOf(db: Db, runId: string): RunRow[] {
  const link = db.prepare("SELECT root_id FROM chat_turns WHERE run_id = ?").get(runId) as { root_id: string } | undefined;
  const root = link?.root_id ?? runId;
  return db.prepare(`SELECT r.* FROM runs r LEFT JOIN chat_turns t ON t.run_id = r.id WHERE (r.id = ? OR t.root_id = ?) AND r.alternative_of IS NULL ORDER BY r.rowid`).all(root, root) as RunRow[];
}

/** The finished turns (and tries) of this run's VS Code chat whose copies can be compacted, oldest first. */
export function compactableTurns(db: Db, runId: string): RunRow[] {
  const run = getRun(db, runId);
  if (!run?.editor_folder) return [];
  const turns = chatTurnsOf(db, run.alternative_of ?? run.id);
  let latest = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (!turns[i].check_only && snapshotOf(turns[i])) {
      latest = i;
      break;
    }
  }
  if (latest <= 0) return [];
  const inUse = new Set([turns[latest].id, ...alternativesOf(db, turns[latest].id).map((a) => a.id)]);
  const carriedFrom = snapshotOf(turns[latest])?.fromRunId;
  if (carriedFrom) inUse.add(carriedFrom);
  const out: RunRow[] = [];
  for (const turn of turns.slice(0, latest)) {
    for (const r of [turn, ...alternativesOf(db, turn.id)]) {
      if (!inUse.has(r.id) && TERMINAL_STATUSES.includes(r.status) && snapshotOf(r)) out.push(r);
    }
  }
  return out;
}

/** Every VS Code chat (its first turn's id). */
export function editorChats(db: Db): string[] {
  return (db.prepare(`
    SELECT DISTINCT COALESCE(t.root_id, r.id) AS root FROM runs r LEFT JOIN chat_turns t ON t.run_id = r.id
    WHERE r.editor_folder IS NOT NULL AND r.alternative_of IS NULL
  `).all() as { root: string }[]).map((r) => r.root);
}

/** A turn's other copies of its baseline: Team role copies and check scratch copies. */
function otherCopies(runDir: string): string[] {
  const out: string[] = [];
  for (const sub of ["roles", "verify"]) {
    try {
      for (const e of fs.readdirSync(path.join(runDir, sub), { withFileTypes: true })) if (e.isDirectory()) out.push(path.join(runDir, sub, e.name));
    } catch {
      /* none */
    }
  }
  return out;
}

/** Compact one chat's finished turns that are no longer in use (skipping those already done). */
export async function compactChat(db: Db, runId: string, opts: { shouldStop?: () => boolean; shouldPause?: () => boolean; log?: (line: string) => void } = {}): Promise<Array<{ runId: string } & CompactResult>> {
  const done: Array<{ runId: string } & CompactResult> = [];
  for (const r of compactableTurns(db, runId)) {
    while (opts.shouldPause?.() && !opts.shouldStop?.()) await new Promise((res) => setTimeout(res, 250));
    if (opts.shouldStop?.()) break;
    const mark = path.join(r.run_dir, COMPACTED_MARK);
    if (fs.existsSync(mark) || !fs.existsSync(r.workspace)) continue;
    // Read again just before: the turn must still be finished (nothing reopens a finished turn, but be sure).
    const now = getRun(db, r.id);
    if (!now || !TERMINAL_STATUSES.includes(now.status)) continue;
    const res = await compactTurnCopies({ baseline: r.baseline, workspace: r.workspace, extraDirs: otherCopies(r.run_dir), tmpDir: path.join(r.run_dir, ".compact-tmp"), shouldStop: opts.shouldStop, shouldPause: opts.shouldPause });
    if (res.final) {
      fs.writeFileSync(mark, JSON.stringify({ at: new Date().toISOString(), linked: res.linked, already: res.already, skipped: res.skipped, bytes: res.bytes }));
      opts.log?.(`run ${r.id}: ${res.linked} unchanged file(s) now share the turn's starting version (${(res.bytes / 1048576).toFixed(1)} MB), ${res.skipped} skipped`);
    }
    done.push({ runId: r.id, ...res });
  }
  return done;
}
