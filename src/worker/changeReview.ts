import { effectiveVerdict, runJudge, type TurnDiff } from "../core/changeReview";
import { contextBudget } from "../core/contextManager";
import { SHUTDOWN } from "../core/harness";
import type { ModelInfo } from "../core/models";
import type { RunSettings } from "../core/policy";
import type { ModelProvider, Pricing } from "../core/types";
import type { Db, RunRow } from "../store/db";
import { failedCheckLabels, getReview, openReview, recordedChecks, type ReviewRow } from "../store/reviews";

// Worker step for change reviews (Milestone 11): runs ONE judge request for a review row and
// stores the verdict. Used before an Empty-folder turn is saved (when the user asked for it) and
// for the "Review changes" button after a reply (queued rows picked up by the worker tick).
// A review never writes any file: publishing is decided by the caller.

export interface ReviewContext {
  db: Db;
  run: RunRow;
  model: ModelInfo;
  /** The run's own model through its pinned connection and disclosure gate (a mock judge for scripted models). */
  judge: ModelProvider;
  pricing: Pricing;
  settings: RunSettings;
  /** What is left of this turn's spend limit. */
  remainingUsd: number;
  signal: AbortSignal;
  emit: (type: string, payload: Record<string, unknown>) => void;
  retryBackoffMs?: number;
  /** The editing model's final reply (before it is stored on the run). */
  finalReply?: string;
}

/** Run the judge for a review row that is queued/running (claimed by this worker) and store the result. */
export async function executeReview(ctx: ReviewContext, row: ReviewRow, diff: TurnDiff): Promise<ReviewRow | "interrupted"> {
  const { db, run, emit } = ctx;
  if (row.status === "running" && row.calls > 0) {
    emit("change_review_outcome_unknown", { reviewId: row.id, note: "A review request was in flight when the worker stopped. Its outcome is unknown: the provider may have charged for it. It is made again." });
  }
  emit("change_review_started", { reviewId: row.id, trigger: row.trigger, files: diff.files.length, modelId: ctx.judge.modelId, note: row.trigger === "after_reply" ? "Read-only: the review never changes any file." : "Before saving: the files are published only if the review passes." });
  const outcome = await runJudge({
    provider: ctx.judge,
    pricing: ctx.pricing,
    input: { request: run.task, diff, finalReply: ctx.finalReply ?? run.final_text ?? "", checks: recordedChecks(run) },
    budget: contextBudget({ contextWindow: ctx.model.contextWindow, maxOutputTokens: ctx.model.maxOutputTokens }, ctx.settings),
    remainingUsd: ctx.remainingUsd,
    signal: ctx.signal,
    maxRetries: ctx.settings.maxModelRetries,
    retryBackoffMs: ctx.retryBackoffMs,
    onCall: (e) => {
      if (e.phase === "start") db.prepare(`UPDATE change_reviews SET calls = calls + 1 WHERE id = ?`).run(row.id);
      emit("change_review_call", { reviewId: row.id, ...e, modelId: ctx.judge.modelId });
    },
  });
  // Calls were counted as they started; the totals below replace them with the final numbers.
  const u = outcome.usage;
  if (!outcome.ok && outcome.kind === "cancelled" && ctx.signal.aborted && ctx.signal.reason === SHUTDOWN) {
    db.prepare(`UPDATE change_reviews SET status = 'queued', worker_id = NULL, calls = ?, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cost_usd = cost_usd + ? WHERE id = ?`).run(row.calls + u.calls, u.inputTokens, u.outputTokens, u.costUsd, row.id);
    return "interrupted";
  }
  const now = new Date().toISOString();
  if (!outcome.ok) {
    db.prepare(
      `UPDATE change_reviews SET status = 'failed', error = ?, model_id = ?, calls = ?, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cost_usd = cost_usd + ?, finished_at = ? WHERE id = ?`,
    ).run(outcome.error, ctx.judge.modelId, row.calls + u.calls, u.inputTokens, u.outputTokens, u.costUsd, now, row.id);
    emit("change_review_failed", { reviewId: row.id, trigger: row.trigger, kind: outcome.kind, error: outcome.error, calls: u.calls, costUsd: u.costUsd });
    return getReview(db, row.id)!;
  }
  const { effective, notes } = effectiveVerdict(outcome.verdict, { failedChecks: failedCheckLabels(run), truncated: outcome.truncated });
  db.prepare(
    `UPDATE change_reviews SET status = 'done', source = 'judge', verdict = ?, effective = ?, explanation = ?, evidence = ?, notes = ?, model_id = ?, calls = ?,
       input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, cost_usd = cost_usd + ?, error = NULL, finished_at = ? WHERE id = ?`,
  ).run(outcome.verdict, effective, outcome.explanation, JSON.stringify(outcome.evidence), JSON.stringify(notes), outcome.modelId, row.calls + u.calls, u.inputTokens, u.outputTokens, u.costUsd, now, row.id);
  emit("change_review_finished", { reviewId: row.id, trigger: row.trigger, source: "judge", verdict: outcome.verdict, effective, explanation: outcome.explanation, notes, parsed: outcome.parsed, calls: u.calls, inputTokens: u.inputTokens, outputTokens: u.outputTokens, costUsd: u.costUsd, modelId: outcome.modelId });
  return getReview(db, row.id)!;
}

export type SaveDecision =
  | { publish: true; reviewId?: number }
  | { publish: false; reason: string; reviewId?: number }
  | { interrupted: true };

/**
 * "Review before saving": decide whether an Empty-folder turn's changes are published.
 * Published only when the review's outcome is Pass (judge Pass, no failed check, full diff seen).
 * Fail, Uncertain, or a review that couldn't be completed → held for the user's decision.
 */
export async function reviewBeforeSave(ctx: ReviewContext & { status: string; workerId: string }): Promise<SaveDecision> {
  const { db, run, emit } = ctx;
  if (ctx.status === "cancelled") {
    return { publish: false, reason: "You stopped this reply, so its changes were not reviewed. They are in Proposed changes: save them or keep them unsaved." };
  }
  const opened = openReview(db, run, "before_save", { retryFailed: false, workerId: ctx.workerId });
  if ("none" in opened) {
    emit("change_review_skipped", { reason: opened.none });
    return { publish: true };
  }
  let row = opened.row;
  if (row.status === "queued" || row.status === "running") {
    db.prepare(`UPDATE change_reviews SET status = 'running', worker_id = ? WHERE id = ?`).run(ctx.workerId, row.id);
    const done = await executeReview(ctx, { ...row, status: "running" }, opened.diff);
    if (done === "interrupted") return { interrupted: true };
    row = done;
  }
  if (row.status === "failed") {
    return { publish: false, reviewId: row.id, reason: `The review could not be completed (${row.error ?? "unknown error"}). Nothing was saved to your folder.` };
  }
  if (row.effective === "pass") return { publish: true, reviewId: row.id };
  const label = row.effective === "fail" ? "found a problem" : "was unsure";
  return { publish: false, reviewId: row.id, reason: `The review ${label}: ${row.explanation ?? ""}`.trim() };
}
