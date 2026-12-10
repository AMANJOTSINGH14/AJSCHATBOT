import { effectiveVerdict, teamReviewVerdict, turnDiff, type JudgeVerdict, type TurnDiff } from "../core/changeReview";
import type { CheckResult } from "../core/verify";
import { appendEvent, type Db, type RunRow } from "./db";

// Change reviews (Milestone 11): one row per (turn, exact diff). The UNIQUE(run_id, diff_hash) key
// is what makes a second click, a page reload or a second worker reuse the same review instead of
// paying for another call. Provider calls never happen inside these transactions.

export interface ReviewRow {
  id: number;
  run_id: string;
  diff_hash: string;
  /** before_save: the "Review before saving" toggle; after_reply: the "Review changes" button. */
  trigger: "before_save" | "after_reply";
  /** judge: a fresh request to the run's model; team_reviewer: the Team reviewer's verdict on this exact diff. */
  source: "judge" | "team_reviewer" | null;
  status: "queued" | "running" | "done" | "failed";
  /** What the judge said. */
  verdict: JudgeVerdict | null;
  /** After the facts: a failed check → fail; a diff the judge couldn't see in full can't pass. */
  effective: JudgeVerdict | null;
  explanation: string | null;
  evidence: string | null; // JSON JudgeEvidence[]
  notes: string | null; // JSON string[]
  files: string | null; // JSON [{path, change}]
  model_id: string | null;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  error: string | null;
  worker_id: string | null;
  created_at: string;
  finished_at: string | null;
  /** Milestone 19: the model asked for a second opinion ('' = the turn's own model). */
  reviewer: string;
}

export function listReviews(db: Db, runId: string): ReviewRow[] {
  return db.prepare(`SELECT * FROM change_reviews WHERE run_id = ? ORDER BY id`).all(runId) as ReviewRow[];
}

export function getReview(db: Db, id: number): ReviewRow | undefined {
  return db.prepare(`SELECT * FROM change_reviews WHERE id = ?`).get(id) as ReviewRow | undefined;
}

/** Recorded checks of a turn (final round if a repair ran). */
export function recordedChecks(run: RunRow): CheckResult[] {
  if (!run.orchestration) return [];
  const o = JSON.parse(run.orchestration) as { finalChecks?: CheckResult[]; checks?: CheckResult[] };
  return o.finalChecks ?? o.checks ?? [];
}

export function failedCheckLabels(run: RunRow): string[] {
  return recordedChecks(run).filter((c) => c.status === "failed").map((c) => c.label);
}

export type OpenReview = { row: ReviewRow; created: boolean; diff: TurnDiff } | { none: string };

/**
 * Get or create the review row for a turn's CURRENT diff. Never calls a model:
 * - an existing row for this exact diff is returned as is (done, queued or running), so double
 *   clicks and reloads never start a second call; a failed one is re-queued only when `retryFailed`;
 * - a Team reviewer verdict on this exact diff is stored as a finished review (no call);
 * - otherwise a queued row is created for the worker.
 */
export function openReview(db: Db, run: RunRow, trigger: ReviewRow["trigger"], opts: { retryFailed: boolean; workerId?: string; reviewer?: string }): OpenReview {
  const reviewer = opts.reviewer ?? "";
  if (run.source_kind === "chat") return { none: "Just chat has no project files, so there is nothing to review." };
  const diff = turnDiff(run.baseline, run.workspace);
  if (!diff.changes.length) return { none: "This turn changed no files, so there is nothing to review." };
  return db.transaction((): OpenReview => {
    const existing = db.prepare(`SELECT * FROM change_reviews WHERE run_id = ? AND diff_hash = ? AND reviewer = ?`).get(run.id, diff.hash, reviewer) as ReviewRow | undefined;
    if (existing) {
      if (existing.status === "failed" && opts.retryFailed) {
        db.prepare(`UPDATE change_reviews SET status = 'queued', error = NULL, trigger = ?, worker_id = NULL, finished_at = NULL WHERE id = ?`).run(trigger, existing.id);
        return { row: getReview(db, existing.id)!, created: true, diff };
      }
      return { row: existing, created: false, diff };
    }
    const now = new Date().toISOString();
    const files = JSON.stringify(diff.files);
    // The Team reviewer's verdict stands in for the turn's own model only, never for a second opinion.
    const team = reviewer ? undefined : teamReviewVerdict(run.orchestration ? JSON.parse(run.orchestration) : undefined, diff.hash);
    if (team) {
      const { effective, notes } = effectiveVerdict(team.verdict, { failedChecks: failedCheckLabels(run), truncated: false });
      const info = db
        .prepare(
          `INSERT INTO change_reviews (run_id, diff_hash, trigger, source, status, verdict, effective, explanation, evidence, notes, files, model_id, created_at, finished_at)
           VALUES (?, ?, ?, 'team_reviewer', 'done', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(run.id, diff.hash, trigger, team.verdict, effective, team.explanation, JSON.stringify(team.evidence), JSON.stringify(notes), files, run.model_id, now, now);
      appendEvent(db, run.id, { type: "change_review_finished", payload: { trigger, source: "team_reviewer", verdict: team.verdict, effective, explanation: team.explanation, notes, calls: 0, note: "Reused the Team reviewer's verdict: it reviewed exactly this diff. No new model call." } });
      return { row: getReview(db, Number(info.lastInsertRowid))!, created: true, diff };
    }
    const info = db
      .prepare(`INSERT INTO change_reviews (run_id, diff_hash, trigger, source, status, files, worker_id, created_at, reviewer) VALUES (?, ?, ?, 'judge', ?, ?, ?, ?, ?)`)
      .run(run.id, diff.hash, trigger, opts.workerId ? "running" : "queued", files, opts.workerId ?? null, now, reviewer);
    if (trigger === "after_reply") appendEvent(db, run.id, { type: "change_review_requested", payload: { files: diff.files.length, ...(reviewer ? { reviewer, secondOpinion: true } : {}), note: "Read-only: the review never changes any file." } });
    return { row: getReview(db, Number(info.lastInsertRowid))!, created: true, diff };
  }).immediate();
}

/** Sum of every review call made for a turn (counted in the turn's calls, tokens and cost). */
export function reviewUsage(db: Db, runId: string): { calls: number; inputTokens: number; outputTokens: number; costUsd: number } {
  const r = db.prepare(`SELECT COALESCE(SUM(calls),0) AS calls, COALESCE(SUM(input_tokens),0) AS i, COALESCE(SUM(output_tokens),0) AS o, COALESCE(SUM(cost_usd),0) AS c FROM change_reviews WHERE run_id = ?`).get(runId) as { calls: number; i: number; o: number; c: number };
  return { calls: r.calls, inputTokens: r.i, outputTokens: r.o, costUsd: r.c };
}

export function addReviewNote(db: Db, id: number, note: string): void {
  const row = getReview(db, id);
  if (!row) return;
  const notes = row.notes ? (JSON.parse(row.notes) as string[]) : [];
  if (!notes.includes(note)) db.prepare(`UPDATE change_reviews SET notes = ? WHERE id = ?`).run(JSON.stringify([...notes, note]), id);
}

export interface SaveState {
  state: "held" | "saved" | "not_saved";
  reason?: string;
  at: string;
  reviewId?: number;
  result?: { written: string[]; deleted: string[]; conflicts: string[]; unchanged: string[] };
  delayed?: boolean;
}

export function saveStateOf(run: Pick<RunRow, "save_state">): SaveState | null {
  return run.save_state ? (JSON.parse(run.save_state) as SaveState) : null;
}

/** A turn whose reviewed changes wait for the user's save decision (queued messages wait too). */
export function isSaveHeld(run: Pick<RunRow, "save_state">): boolean {
  return saveStateOf(run)?.state === "held";
}

/** The worker tick: claim the oldest "Review changes" request (one IMMEDIATE transaction, safe with several workers). */
export function claimQueuedReview(db: Db, workerId: string): ReviewRow | undefined {
  return db.transaction(() => {
    const row = db.prepare(`SELECT * FROM change_reviews WHERE status = 'queued' AND trigger = 'after_reply' ORDER BY id LIMIT 1`).get() as ReviewRow | undefined;
    if (!row) return undefined;
    db.prepare(`UPDATE change_reviews SET status = 'running', worker_id = ? WHERE id = ? AND status = 'queued'`).run(workerId, row.id);
    return { ...row, status: "running" as const, worker_id: workerId };
  }).immediate();
}

/**
 * A "Review changes" request whose worker died mid-call goes back to the queue (its call may have
 * been billed: the executor reports that as an unknown outcome). Same staleness rule as runs.
 */
export function recoverOrphanedReviews(db: Db, currentWorkerId: string, staleAfterMs: number): number {
  const rows = db
    .prepare(
      `SELECT r.id, w.heartbeat_at, w.stopped FROM change_reviews r LEFT JOIN workers w ON w.id = r.worker_id
       WHERE r.status = 'running' AND r.trigger = 'after_reply' AND (r.worker_id IS NULL OR r.worker_id != ?)`,
    )
    .all(currentWorkerId) as Array<{ id: number; heartbeat_at: number | null; stopped: number | null }>;
  let n = 0;
  for (const r of rows) {
    const dead = r.stopped === 1 || r.heartbeat_at === null || Date.now() - r.heartbeat_at > staleAfterMs;
    if (dead) n += db.prepare(`UPDATE change_reviews SET status = 'queued', worker_id = NULL WHERE id = ? AND status = 'running'`).run(r.id).changes;
  }
  return n;
}
