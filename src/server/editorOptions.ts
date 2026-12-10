import fs from "node:fs";
import type { AppPaths } from "../config";
import { connectionForModel, findModelWith } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import { rulesToCarry, type Constraint } from "../core/constraints";
import { manifestPath } from "../core/editorSnapshot";
import { appendEvent, getRun, TERMINAL_STATUSES, type Db, type RunRow } from "../store/db";
import { alternativesOf, latestAgentTurn, latestAgentTurnOwn, previousTurn, snapshotOf, testedOf } from "../store/editor";
import { indexTurn } from "../store/memory";
import { listApprovals } from "../store/queue";
import { openReview } from "../store/reviews";
import { continuationSource, editorAutoApproveOf, editorCommandsOf } from "./chat";
import { changesOfRun, chatTurns, EditorError, requireIdle } from "./editorService";
import { reviewsForView } from "./reviewService";
import { escalateRun, escalationOffer, type EscalationOffer } from "./routeService";
import { enqueueRun } from "./runService";

// Milestone 19: what you can do with a finished turn in the VS Code panel besides applying it.
//   startAlternative()      "Try with…": the same message on another model, from the turn's own starting files
//   adoptAlternative()      "Use this version" / "Switch back"
//   editorEscalation()      "Retry on a stronger model" (the engine's M15 offer, explicit click only)
//   requestSecondOpinion()  another model reviews the changes (read-only, the M11 review)
// An alternative is a run with `alternative_of` set: never a chat turn, so the chat's own history is
// unchanged until you choose to use it (runs.adopted_alt on the turn).

/** At most this many other models' tries of one turn. */
export const MAX_ALTERNATIVES = 5;

/** The turn the options apply to: the chat's latest turn in which the agent worked (never an alternative). */
function optionsTurn(db: Db, chatId: string) {
  const { root, latest } = chatTurns(db, chatId);
  const turn = latestAgentTurnOwn(db, latest.id);
  return { root, latest, turn };
}

function modelChoice(paths: AppPaths, db: Db, value: unknown, what: string) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id || id === "auto") throw new EditorError(`Pick a model for ${what}.`);
  const connections = new ConnectionStore(db, paths.dataDir);
  const model = findModelWith(connections, id);
  if (!model) throw new EditorError(`Unknown model "${id}".`, 404);
  const conn = connectionForModel(connections, model);
  if (!conn.available) throw new EditorError(`${model.id} can't be used: ${conn.reason}.`, 409);
  if (conn.billingBlocked) throw new EditorError(`${model.id} can't be used: ${conn.billingBlocked}.`, 409);
  return { model, conn };
}

/** The earlier conversation the turn ran with (prepared once; an alternative reuses it, no new summary calls). */
function readyHistory(turn: RunRow): string | null | undefined {
  if (!turn.chat_history) return null;
  const h = JSON.parse(turn.chat_history) as { state: string; block?: string | null; minimal?: string | null };
  return h.state === "ready" ? JSON.stringify({ state: "ready", block: h.block ?? null, minimal: h.minimal ?? null }) : undefined;
}

/**
 * "Try with…": run the turn's message on another model as an alternative of that turn. It starts from
 * exactly the turn's starting files (the worker forks the turn's frozen baseline) with the same earlier
 * conversation, even if your folder changed since. The turn itself is never touched.
 */
export function startAlternative(db: Db, paths: AppPaths, chatId: string, body: Record<string, unknown>) {
  // One transaction for the checks and the new run: nothing else can start in the chat in between, and
  // the worker can't claim the run before it is marked as an alternative.
  return db.transaction(() => {
    const { latest, turn } = optionsTurn(db, chatId);
    requireIdle(db, latest);
    if (!turn) throw new EditorError("There's no turn in which the agent worked yet.", 409);
    const snap = snapshotOf(turn);
    if (!snap?.at) throw new EditorError("That turn stopped before it took its snapshot, so there are no starting files to try again from.", 409);
    if (!fs.existsSync(manifestPath(turn.baseline))) throw new EditorError("That turn's starting files were saved by an older version of Runback and can't be reused. Send the message again instead.", 409);
    const history = readyHistory(turn);
    if (history === undefined) throw new EditorError("That turn's earlier conversation was never prepared (it stopped first), so another model can't start from the same point.", 409);
    const tries = alternativesOf(db, turn.id);
    if (tries.length >= MAX_ALTERNATIVES) throw new EditorError(`This turn already has ${MAX_ALTERNATIVES} tries with other models.`, 409);
    const { model } = modelChoice(paths, db, body.modelId, "this try");

    // Picking a model from another provider is your consent to send this chat there (like switching model).
    const policy = JSON.parse(turn.data_policy ?? '{"allowedProviders":[]}') as { allowedProviders: string[] };
    const addedProvider = model.provider !== "mock" && !policy.allowedProviders.includes(model.provider) ? model.provider : undefined;
    if (addedProvider) policy.allowedProviders = [...policy.allowedProviders, addedProvider];
    const message = (db.prepare(`SELECT message FROM chat_turns WHERE run_id=?`).get(turn.id) as { message: string } | undefined)?.message ?? turn.task;
    // The same pinned rules as the turn: its message plus the rules the chat had before it (as a follow-up gets them).
    const before = previousTurn(db, turn.id);
    const rules = before ? rulesToCarry(JSON.parse(before.constraints ?? "[]") as Constraint[]) : (turn.rules ?? "");
    const rootId = (db.prepare(`SELECT root_id FROM chat_turns WHERE run_id=?`).get(turn.id) as { root_id: string } | undefined)?.root_id ?? turn.id;

    const started = enqueueRun(db, paths, {
      task: turn.task,
      rules,
      source: { kind: "chat" }, // ignored: the continuation below is used
      modelId: model.id,
      settings: JSON.parse(latest.settings),
      commands: editorCommandsOf(latest),
      autoApprove: editorAutoApproveOf(latest),
      dataPolicy: policy as never,
    }, {
      source: continuationSource(turn),
      // The same model keeps the chat's connection; another model uses its provider's default (as when switching model).
      connectionId: model.id === turn.model_id ? (turn.connection_id ?? undefined) : undefined,
      message,
      rootId,
    });
    db.prepare(`UPDATE runs SET alternative_of=?, chat_history=? WHERE id=?`).run(turn.id, history, started.runId);
    appendEvent(db, started.runId, {
      type: "alternative_started",
      payload: {
        of: turn.id,
        from: turn.model_id,
        modelId: model.id,
        addedProvider,
        note: `The same message on ${model.id}, from the files that turn started with and with the same earlier conversation. It doesn't change your chat until you choose “Use this version”${addedProvider ? `. This chat may now also be sent to ${addedProvider}` : ""}.`,
      },
    });
    appendEvent(db, turn.id, { type: "alternative_requested", payload: { runId: started.runId, modelId: model.id } });
    return { runId: started.runId, modelId: model.id, of: turn.id };
  }).immediate();
}

/** "Use this version" (an alternative's id) or "Switch back" (null). Only while the chat is idle, for its latest turn. */
export function adoptAlternative(db: Db, chatId: string, value: unknown) {
  return db.transaction(() => {
    const { latest, turn } = optionsTurn(db, chatId);
    requireIdle(db, latest);
    if (!turn) throw new EditorError("There's no turn in which the agent worked yet.", 409);
    if (value === null || value === undefined || value === "") {
      if (turn.adopted_alt) {
        db.prepare(`UPDATE runs SET adopted_alt=NULL WHERE id=?`).run(turn.id);
        appendEvent(db, turn.id, { type: "alternative_switched_back", payload: { from: turn.adopted_alt, note: "The turn's own result is used again." } });
        indexTurn(db, turn.id);
      }
      return { turnId: turn.id, adopted: null };
    }
    const alt = typeof value === "string" ? getRun(db, value) : undefined;
    if (!alt || alt.alternative_of !== turn.id) throw new EditorError("That try isn't one of this chat's latest turn.", 404);
    if (!TERMINAL_STATUSES.includes(alt.status)) throw new EditorError("That try is still running. Wait for it to finish first.", 409);
    if (alt.status === "cancelled") throw new EditorError("That try was stopped before it finished, so there's no result to use.", 409);
    if (turn.adopted_alt !== alt.id) {
      db.prepare(`UPDATE runs SET adopted_alt=? WHERE id=?`).run(alt.id, turn.id);
      appendEvent(db, turn.id, {
        type: "alternative_adopted",
        payload: { runId: alt.id, modelId: alt.model_id, note: `${alt.model_id}'s version is now this turn's result: Changes, Apply, what was tested, the next message's starting files and the chat history follow it. You can switch back.` },
      });
      indexTurn(db, turn.id);
    }
    return { turnId: turn.id, adopted: alt.id };
  }).immediate();
}

function versionOf(db: Db, paths: AppPaths, run: RunRow, folder: string) {
  const tested = testedOf(run);
  const done = TERMINAL_STATUSES.includes(run.status);
  let files: number | null = null;
  if (done && snapshotOf(run)) {
    try {
      files = changesOfRun(db, paths, run, folder, false).files.length;
    } catch {
      files = null; // its copies are gone (deleted data); the version is still listed
    }
  }
  return {
    runId: run.id,
    modelId: run.model_id,
    status: run.status,
    verdict: tested?.verdict ?? null,
    checks: tested?.checks.length ?? 0,
    files,
    costUsd: run.cost_usd,
    error: run.error,
    pausedReason: run.paused_reason,
    reply: run.final_text ? run.final_text.slice(0, 2000) : null,
    createdAt: run.created_at,
    finishedAt: run.finished_at,
    // A try waits for your decisions like a turn does (Approve / Deny on its row in the panel).
    approvals: done
      ? []
      : listApprovals(db, run.id)
          .filter((a) => a.status === "pending")
          .map((a) => ({ id: a.id, tool: a.tool, args: JSON.parse(a.args) as Record<string, unknown>, reason: a.reason })),
  };
}

/** The retry offer for the chat's latest turn, with the reason when there is none. */
export function editorEscalation(db: Db, paths: AppPaths, chatId: string): EscalationOffer {
  const { latest } = chatTurns(db, chatId);
  if (latest.check_only) return { available: false, reason: "The latest turn only re-ran the checks: send a message asking the agent to fix them." };
  return escalationOffer(db, paths, latest.id);
}

/** Everything the panel's turn options show: the turn, other models' tries, the retry offer, second opinions. */
export function editorOptions(db: Db, paths: AppPaths, chatId: string) {
  const { root, latest, turn } = optionsTurn(db, chatId);
  const folder = root.editor_folder!;
  const idle = TERMINAL_STATUSES.includes(latest.status);
  const reviewed = latestAgentTurn(db, latest.id);
  const tries = turn ? alternativesOf(db, turn.id) : [];
  let tryBlocked: string | null = null;
  if (!turn) tryBlocked = "There's no turn in which the agent worked yet.";
  else if (!idle) tryBlocked = "A reply in this chat is still running.";
  else if (!snapshotOf(turn)?.at || !fs.existsSync(manifestPath(turn.baseline))) tryBlocked = "That turn's starting files can't be reused.";
  else if (tries.length >= MAX_ALTERNATIVES) tryBlocked = `This turn already has ${MAX_ALTERNATIVES} tries with other models.`;
  return {
    turnId: turn?.id ?? null,
    latestId: latest.id,
    idle,
    adopted: turn?.adopted_alt ?? null,
    tryBlocked,
    turn: turn ? versionOf(db, paths, turn, folder) : null,
    alternatives: tries.map((a) => versionOf(db, paths, a, folder)),
    escalation: editorEscalation(db, paths, chatId),
    // Reviews of the version in use (the turn, or the alternative you chose): its own model's and second opinions.
    reviewedRunId: reviewed?.id ?? null,
    reviews: reviewed ? reviewsForView(db, reviewed.id).map((r) => ({ id: r.id, reviewer: r.reviewer || null, modelId: r.model_id, source: r.source, status: r.status, verdict: r.verdict, effective: r.effective, explanation: r.explanation, notes: r.notes, files: r.files.length, costUsd: r.cost_usd, error: r.error, createdAt: r.created_at, finishedAt: r.finished_at, diffHash: r.diff_hash })) : [],
  };
}

/** "Retry on a stronger model": one explicit click (approved: true) starts the next turn on the offered model. */
export function escalateEditor(db: Db, paths: AppPaths, chatId: string, approved: unknown) {
  if (approved !== true) throw new EditorError("Confirm the retry (it is a paid request on the stronger model).");
  return db.transaction(() => {
    const { latest } = chatTurns(db, chatId);
    const offer = editorEscalation(db, paths, chatId);
    if (!offer.available) throw new EditorError(offer.reason, 409);
    // A refused (paused) turn continues on the stronger model; any other turn must be finished.
    if (!(latest.status === "paused" && latest.pause_kind === "refused")) requireIdle(db, latest);
    return escalateRun(db, paths, latest.id, { auto: false });
  }).immediate();
}

/**
 * "Second opinion": a model you pick reviews the changes of the version in use. Read-only (the M11
 * review); only that model's provider receives the diff. The same model on the same diff returns its
 * saved result; another model is a new review. Made by the worker.
 */
export function requestSecondOpinion(db: Db, paths: AppPaths, chatId: string, body: Record<string, unknown>) {
  const { latest } = chatTurns(db, chatId);
  requireIdle(db, latest);
  const agent = latestAgentTurn(db, latest.id);
  if (!agent) throw new EditorError("There are no changes to review yet.", 409);
  const { model } = modelChoice(paths, db, body.reviewer, "the second opinion");
  const opened = openReview(db, agent, "after_reply", { retryFailed: true, reviewer: model.id });
  if ("none" in opened) throw new EditorError(opened.none, 409);
  return { reviewId: opened.row.id, runId: agent.id, reviewer: model.id, status: opened.row.status, reused: !opened.created };
}

/** The changes of one alternative (its diff opens like the turn's own; to apply them, use that version first). */
export function alternativeChanges(db: Db, paths: AppPaths, chatId: string, runId: string) {
  const { root, turn } = optionsTurn(db, chatId);
  const alt = getRun(db, runId);
  if (!alt || !turn || alt.alternative_of !== turn.id) throw new EditorError("That try isn't one of this chat's latest turn.", 404);
  return changesOfRun(db, paths, alt, root.editor_folder!, false);
}
