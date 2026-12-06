import { saveTurnToOutputDir, type SaveResult } from "../core/outputDir";
import { appendEvent, getRun, TERMINAL_STATUSES, type Db } from "../store/db";
import { addReviewNote, listReviews, openReview, saveStateOf, type ReviewRow, type SaveState } from "../store/reviews";

// HTTP-facing side of change reviews (Milestone 11). The server never calls a model: a "Review
// changes" request is stored and the worker makes the call. Saving held changes is a plain file
// copy with the same conflict check as every other save.

/**
 * "Review changes" after a reply: read-only. Returns the saved verdict when this exact diff was
 * already reviewed (also by the pre-save review or the Team reviewer); a second click or a reload
 * while it is queued/running returns that same request; only a failed one is tried again.
 */
export function requestReview(db: Db, runId: string): { review: ReviewRow; started: boolean } {
  const run = getRun(db, runId);
  if (!run) throw new NotFound("Run not found.");
  if (!TERMINAL_STATUSES.includes(run.status)) throw new Error("Wait for this reply to finish, then review its changes.");
  const opened = openReview(db, run, "after_reply", { retryFailed: true });
  if ("none" in opened) throw new Error(opened.none);
  return { review: opened.row, started: opened.created && opened.row.status === "queued" };
}

export class NotFound extends Error {}

function requireHeld(db: Db, runId: string) {
  const run = getRun(db, runId);
  if (!run) throw new NotFound("Run not found.");
  const state = saveStateOf(run);
  if (state?.state !== "held") throw new Error(state ? `This reply's changes are already ${state.state === "saved" ? "saved" : "kept unsaved"}.` : "This reply's changes are not waiting for a save decision.");
  if (!run.output_dir) throw new Error("This chat has no save folder.");
  return { run, state };
}

/**
 * The user decided to save held changes. Same rule as every save: a file is written only if the
 * folder still has the version this turn started from; anything the user changed there is kept
 * (reported as a conflict, AJS's version stays in Proposed changes and the patch).
 */
export function saveHeldChanges(db: Db, runId: string): SaveResult {
  const { run, state } = requireHeld(db, runId);
  let result: SaveResult;
  try {
    result = saveTurnToOutputDir(run.baseline, run.workspace, run.output_dir!);
  } catch (err) {
    throw new Error(`Couldn't save to ${run.output_dir}: ${(err as Error).message}. Nothing was changed; restore the folder and try again.`);
  }
  const next: SaveState = { state: "saved", at: new Date().toISOString(), reviewId: state.reviewId, delayed: true, result: { written: result.written, deleted: result.deleted, conflicts: result.conflicts, unchanged: result.unchanged } };
  db.prepare(`UPDATE runs SET save_state = ? WHERE id = ?`).run(JSON.stringify(next), run.id);
  appendEvent(db, run.id, { type: "saved_to_folder", payload: { ...result, status: run.status, delayed: true, reviewId: state.reviewId, note: "Saved after your decision." } });
  if (state.reviewId !== undefined && result.conflicts.length) {
    addReviewNote(db, state.reviewId, `Saved later, except ${result.conflicts.join(", ")}: changed in your folder in the meantime, so your version was kept.`);
  }
  return result;
}

/** The user decided not to save held changes (they stay in Proposed changes and the patch). */
export function keepChangesUnsaved(db: Db, runId: string): void {
  const { run, state } = requireHeld(db, runId);
  db.prepare(`UPDATE runs SET save_state = ? WHERE id = ?`).run(JSON.stringify({ ...state, state: "not_saved", at: new Date().toISOString() } satisfies SaveState), run.id);
  appendEvent(db, run.id, { type: "save_declined", payload: { note: "Not saved to your folder (your choice). The changes stay in Proposed changes and the downloadable patch." } });
}

/** Reviews for the run-detail view, JSON fields parsed. */
export function reviewsForView(db: Db, runId: string) {
  return listReviews(db, runId).map((r) => ({
    ...r,
    evidence: r.evidence ? JSON.parse(r.evidence) : [],
    notes: r.notes ? JSON.parse(r.notes) : [],
    files: r.files ? JSON.parse(r.files) : [],
  }));
}
