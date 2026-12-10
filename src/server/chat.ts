import fs from "node:fs";
import { unindexRuns } from "../store/memory";
import { loadAttachment, requireAttachmentSupport, saveAttachment, validateAttachment } from "../store/attachments";
import type { Attachment } from "../core/attachments";
import path from "node:path";
import type { AppPaths } from "../config";
import { rulesToCarry, type Constraint } from "../core/constraints";
import { findModelWith } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import { appendEvent, getRun, TERMINAL_STATUSES, type Db, type RunRow } from "../store/db";
import { isSaveHeld } from "../store/reviews";
import { updateRouteOutcome } from "../store/routing";
import type { Tier } from "../core/models";
import type { RouteDecision } from "../core/router";
import { enqueueRun } from "./runService";
import { knownSecrets } from "./contextService";

export interface ChatTurn {
  id: string;
  message: string;
  attachment_name: string | null;
  final_text: string | null;
  status: string;
  /** The model that answered this turn (a chat can switch models between messages). */
  model_id: string;
  // Milestone 15: what the per-turn routing badge shows.
  route: string | null;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  /** Milestone 16: JSON TurnMemory (memory used, searches, what was saved). */
  memory: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

/** Legacy runs and comparison branches are each a complete one-message chat. */
export function chatHistory(db: Db, id: string): ChatTurn[] {
  const link = db.prepare("SELECT root_id FROM chat_turns WHERE run_id = ?").get(id) as { root_id: string } | undefined;
  const root = link?.root_id ?? id;
  return db.prepare(`
    SELECT r.id, COALESCE(t.message, r.task) AS message, r.final_text, r.status, r.model_id, a.name AS attachment_name, a.mime_type AS attachment_type,
           r.route, r.cost_usd, r.input_tokens, r.output_tokens, r.cached_tokens, r.memory, r.created_at, r.started_at, r.finished_at
    FROM runs r LEFT JOIN chat_turns t ON t.run_id = r.id LEFT JOIN attachments a ON a.run_id = r.id
    WHERE r.id = ? OR t.root_id = ? ORDER BY r.rowid
  `).all(root, root) as ChatTurn[];
}

export function listChats(db: Db) {
  return db.prepare(`
    SELECT r.id, COALESCE(first.task, r.task) AS title, r.status, r.branch_label,
      -- Milestone 22: the web app's Chat or Code space, and the VS Code folder of a VS Code chat.
      CASE WHEN r.source_kind = 'chat' THEN 'chat' ELSE 'code' END AS space, r.source_kind, r.editor_folder
    FROM runs r LEFT JOIN chat_turns t ON t.run_id = r.id LEFT JOIN runs first ON first.id = t.root_id
    WHERE NOT EXISTS (SELECT 1 FROM chat_turns next WHERE next.previous_id = r.id)
      AND r.alternative_of IS NULL -- Milestone 19: another model's try of a turn is part of that turn's chat
    ORDER BY r.created_at DESC, r.rowid DESC
  `).all();
}

/**
 * Send the next message of a chat. `modelId` (optional) is the user's explicit choice of
 * model for this message: the earlier conversation is carried over as text, the switch is
 * recorded on the new turn, and choosing a model from another provider allows that provider
 * to receive this chat. Without it, the chat keeps its model and connection.
 */
export function sendFollowUp(db: Db, paths: AppPaths, previousId: string, text: unknown, modelId?: unknown, reviewBeforeSave = false, attachment?: Attachment) {
  const message = typeof text === "string" ? text.trim() : "";
  if (!message) throw new Error("Enter a message first.");
  return db.transaction(() => {
    const previous = getRun(db, previousId);
    if (!previous || !TERMINAL_STATUSES.includes(previous.status)) throw new Error("Wait for this run to finish before sending a follow-up.");
    const turns = chatHistory(db, previousId);
    if (turns[turns.length - 1]?.id !== previousId) throw new Error("A newer reply exists. Open the latest turn to continue.");
    // The task is ONLY the new message. The earlier conversation (visible messages only: tool
    // results and internal reasoning stay in their runs) is assembled by the worker when this turn
    // starts, sized for the model that actually answers, reusing the chat's saved summary.
    const task = message;
    // Milestone 20: never the folder's locks (each turn gets the locks as they are when it is queued).
    const rules = rulesToCarry(JSON.parse(previous.constraints ?? "[]") as Constraint[]);
    // Milestone 15: a chat on Auto stays on Auto (each message is routed again, with stickiness);
    // choosing a model makes it manual; choosing "Auto" again turns Auto back on.
    const previousRoute = previous.route ? (JSON.parse(previous.route) as RouteDecision) : null;
    const explicit = typeof modelId === "string" && modelId.trim() ? modelId.trim() : null;
    if (explicit === "auto" || (!explicit && previousRoute?.mode === "auto")) {
      return autoFollowUp(db, paths, previous, previousRoute, turns, task, rules, reviewBeforeSave, attachment);
    }
    if (explicit && previousRoute?.mode === "auto" && explicit !== previous.model_id) updateRouteOutcome(db, previous.id, { user_switched_next: 1 });
    const chosen = explicit ?? previous.model_id;
    const switching = chosen !== previous.model_id;
    const policy = JSON.parse(previous.data_policy ?? '{"allowedProviders":[]}') as { allowedProviders: string[] };
    let addedProvider: string | undefined;
    if (switching) {
      const model = findModelWith(new ConnectionStore(db, paths.dataDir), chosen);
      if (!model) throw new Error(`Unknown model "${chosen}".`);
      // Picking a model from another provider is the user's consent to send this chat there.
      if (model.provider !== "mock" && !policy.allowedProviders.includes(model.provider)) {
        policy.allowedProviders = [...policy.allowedProviders, model.provider];
        addedProvider = model.provider;
      }
    }
    const result = enqueueRun(db, paths, {
      // `source` is ignored for follow-ups: the continuation below (the previous turn's workspace) is used.
      task, rules, source: { kind: "chat" }, modelId: chosen,
      settings: JSON.parse(previous.settings), commands: editorCommandsOf(previous), autoApprove: editorAutoApproveOf(previous), saveToFolder: editorSavesToFolder(previous), dataPolicy: policy as never,
      // Per message only: never inherited from the previous turn.
      reviewBeforeSave, attachment,
    }, {
      // Empty-folder projects: nothing is copied now; when the turn starts the worker snapshots the
      // save folder as it is THEN (the user's own edits included, also edits made while queued).
      // Every other chat continues from the previous turn's workspace.
      // Editor chats (Milestone 17): the worker snapshots the live folder's saved files when the turn begins.
      source: continuationSource(previous),
      // A different model uses its own provider's default connection; the same model keeps the chat's connection.
      connectionId: switching ? undefined : (previous.connection_id ?? undefined), message,
      chatHistory: true,
    });
    db.prepare("INSERT INTO chat_turns(run_id, previous_id, root_id, message) VALUES (?, ?, ?, ?)").run(result.runId, previousId, turns[0].id, message);
    if (switching) {
      appendEvent(db, result.runId, {
        type: "model_switched_in_chat",
        payload: {
          from: previous.model_id,
          to: chosen,
          addedProvider,
          note: `You chose ${chosen} for this message. The earlier conversation goes with it (the chat's saved summary, if any, plus the recent messages verbatim)${addedProvider ? `; this chat may now also be sent to ${addedProvider}` : ""}.`,
        },
      });
    }
    return { runId: result.runId, modelId: chosen, switched: switching };
  }).immediate();
}

/** Where the next turn starts: a fresh snapshot of the save folder (Empty-folder projects) or the previous turn's workspace. */
export function continuationSource(previous: RunRow) {
  if (previous.editor_folder) {
    return { kind: previous.source_kind, dir: previous.editor_folder, label: previous.source_label, note: "VS Code folder: starts from a fresh snapshot of your saved files when this turn begins.", editorFolder: previous.editor_folder };
  }
  return previous.output_dir
    ? { kind: previous.source_kind, dir: null, label: previous.source_label, note: "Starts from a fresh snapshot of the save folder when this turn begins.", outputDir: previous.output_dir }
    : { kind: previous.source_kind, dir: previous.workspace, label: previous.source_label, note: "Continued from the previous chat workspace." };
}

/**
 * Milestone 15: the next message of a chat on Auto. Routed again like a new message (difficulty,
 * preference, tie-breaker), but sticky: it stays on the chat's model for the same tier, moves up at
 * once, and moves down only once the prompt cache has gone cold. Auto only picks among providers
 * the chat may already use (no data-sharing change).
 */
function autoFollowUp(db: Db, paths: AppPaths, previous: RunRow, previousRoute: RouteDecision | null, turns: ChatTurn[], task: string, rules: string, reviewBeforeSave: boolean, attachment?: Attachment) {
  const prevModel = findModelWith(new ConnectionStore(db, paths.dataDir), previous.model_id);
  const tier: Tier = previousRoute?.tier ?? prevModel?.card?.tier ?? "standard";
  const idleMs = Math.max(0, Date.now() - Date.parse(previous.finished_at ?? previous.created_at));
  const result = enqueueRun(db, paths, {
    task, rules, source: { kind: "chat" }, modelId: "auto",
    settings: JSON.parse(previous.settings), commands: editorCommandsOf(previous), autoApprove: editorAutoApproveOf(previous), saveToFolder: editorSavesToFolder(previous), dataPolicy: JSON.parse(previous.data_policy ?? '{"allowedProviders":[]}'),
    reviewBeforeSave, attachment,
  }, {
    source: continuationSource(previous),
    // The chat's connection, for the chat's own model only.
    connectionId: previous.connection_id ?? undefined,
    pinnedModelId: previous.model_id,
    message: task,
    chatHistory: true,
    sticky: { modelId: previous.model_id, tier, idleMs },
    historyTurns: turns.length,
    previousFailed: ["failed", "checks_failed"].includes(previous.status),
    rootId: turns[0].id,
  });
  db.prepare("INSERT INTO chat_turns(run_id, previous_id, root_id, message) VALUES (?, ?, ?, ?)").run(result.runId, previous.id, turns[0].id, task);
  const to = result.route.modelId;
  const switched = to !== previous.model_id;
  if (switched) {
    appendEvent(db, result.runId, {
      type: "model_switched_in_chat",
      payload: {
        from: previous.model_id,
        to,
        auto: true,
        note: `Auto moved this chat to ${to}${result.route.sticky ? ` (${result.route.sticky.reason})` : ""}. The earlier conversation goes with it (the chat's saved summary, if any, plus the recent messages verbatim).`,
      },
    });
  }
  return { runId: result.runId, modelId: to, switched };
}

// ---------------------------------------------------------------------------
// Queued messages: you can send while a reply is still being worked on.
// The message waits (in the database, so closing the browser doesn't lose it)
// and the worker sends it, in order, as soon as the chat's latest reply finishes.
// A paused reply (e.g. quota or sign-in) is not finished: queued messages wait
// until you resume, switch model or stop it. A reply that ended at its step,
// time or spend limit IS finished: the next message goes out with its own limit.
// ---------------------------------------------------------------------------

export interface QueuedMessage {
  id: number;
  root_id: string;
  message: string;
  model_id: string | null;
  status: "waiting" | "sent" | "cancelled" | "failed";
  run_id: string | null;
  error: string | null;
  /** 1 = "Review before saving" was on when this message was sent (applies to its own turn only). */
  review_before_save: number;
  created_at: string;
}

function chatRoot(db: Db, id: string): string {
  return chatHistory(db, id)[0]?.id ?? id;
}

/** Waiting messages (in send order) plus ones that could not be sent, for the chat that `id` belongs to. */
export function listQueue(db: Db, id: string): QueuedMessage[] {
  return db.prepare(`SELECT q.*, a.name AS attachment_name FROM chat_queue q LEFT JOIN attachments a ON a.queue_id=q.id WHERE root_id = ? AND status IN ('waiting', 'failed') ORDER BY q.id`).all(chatRoot(db, id)) as QueuedMessage[];
}

/**
 * Send a message in a chat. If the latest reply is finished (and nothing is queued ahead), it starts
 * the next turn right away. Otherwise it is queued and sent automatically when that reply finishes.
 */
export function postMessage(db: Db, paths: AppPaths, previousId: string, text: unknown, modelId?: unknown, reviewBeforeSave = false, inputFile?: unknown):
  { queued: false; runId: string; modelId: string; switched: boolean } | { queued: true; queueId: number; position: number } {
  const message = typeof text === "string" ? text.trim() : "";
  if (!message) throw new Error("Enter a message first.");
  return db.transaction(() => {
    const previous = getRun(db, previousId);
    if (!previous) throw new Error("Run not found.");
    const turns = chatHistory(db, previousId);
    if (turns[turns.length - 1]?.id !== previousId) throw new Error("A newer reply exists. Open the latest turn to continue.");
    const root = turns[0].id;
    let attachment: Attachment | undefined;
    if (inputFile && typeof inputFile === "object" && "fromTurn" in inputFile) {
      const id = inputFile.fromTurn;
      if (typeof id !== "string" || !turns.some(turn => turn.id === id)) throw new Error("Choose an attachment from this chat.");
      attachment = loadAttachment(db, "run_id", id);
      if (!attachment) throw new Error("That turn has no attachment.");
    } else {
      if (inputFile != null) attachment = validateAttachment(inputFile, knownSecrets(db, paths));
    }
    const ahead = (db.prepare(`SELECT COUNT(*) AS n FROM chat_queue WHERE root_id = ? AND status = 'waiting'`).get(root) as { n: number }).n;
    if (reviewBeforeSave && !previous.output_dir) throw new Error("“Review before saving” applies only to Empty-folder projects (the only ones saved to your folder automatically).");
    // A turn whose reviewed changes wait for your save decision is not finished yet: the message waits for it.
    if (TERMINAL_STATUSES.includes(previous.status) && !isSaveHeld(previous) && ahead === 0) {
      return { queued: false as const, ...sendFollowUp(db, paths, previousId, message, modelId, reviewBeforeSave, attachment) };
    }
    // Check the chosen model now, so a typo doesn't wait in the queue only to fail later.
    // A chat on Auto keeps Auto for queued messages (routing then skips models that can't read the attachment).
    const onAuto = (previous.route ? (JSON.parse(previous.route) as RouteDecision).mode : "manual") === "auto";
    const chosen = typeof modelId === "string" && modelId.trim() ? modelId.trim() : attachment && !onAuto ? previous.model_id : null;
    const autoNext = chosen === "auto" || (!chosen && onAuto);
    if (chosen && chosen !== "auto" && !findModelWith(new ConnectionStore(db, paths.dataDir), chosen)) throw new Error(`Unknown model "${chosen}".`);
    if (attachment && !autoNext) requireAttachmentSupport(findModelWith(new ConnectionStore(db, paths.dataDir), chosen ?? previous.model_id)?.provider);
    const info = db.prepare(`INSERT INTO chat_queue(root_id, message, model_id, review_before_save, created_at) VALUES (?, ?, ?, ?, ?)`).run(root, message, chosen, reviewBeforeSave ? 1 : 0, new Date().toISOString());
    if (attachment) saveAttachment(db, "queue_id", Number(info.lastInsertRowid), attachment);
    appendEvent(db, previousId, {
      type: "message_queued",
      payload: { position: ahead + 1, modelId: chosen ?? undefined, reviewBeforeSave: reviewBeforeSave || undefined, note: isSaveHeld(previous) && ahead === 0 ? "Sent automatically once you decide whether to save this reply's reviewed changes." : "Sent automatically when this reply finishes." },
    });
    return { queued: true as const, queueId: Number(info.lastInsertRowid), position: ahead + 1 };
  }).immediate();
}

/** Remove a waiting message (or dismiss one that failed) before it is sent. */
export function cancelQueued(db: Db, queueId: number): boolean {
  return db.transaction(() => {
    const changed = db.prepare(`UPDATE chat_queue SET status = 'cancelled' WHERE id = ? AND status IN ('waiting', 'failed')`).run(queueId).changes === 1;
    if (changed) db.prepare('DELETE FROM attachments WHERE queue_id=?').run(queueId);
    return changed;
  }).immediate();
}

/**
 * Send the oldest waiting message of every chat whose latest reply has finished.
 * Called by the worker on every poll; safe with several workers (one IMMEDIATE transaction per chat).
 * Returns the new turns' run ids.
 */
export function dispatchQueuedMessages(db: Db, pathsFor: AppPaths | ((root: RunRow) => AppPaths)): string[] {
  const roots = db.prepare(`SELECT DISTINCT root_id FROM chat_queue WHERE status = 'waiting'`).all() as { root_id: string }[];
  const started: string[] = [];
  for (const { root_id } of roots) {
    db.transaction(() => {
      const next = db.prepare(`SELECT * FROM chat_queue WHERE root_id = ? AND status = 'waiting' ORDER BY id LIMIT 1`).get(root_id) as QueuedMessage | undefined;
      if (!next) return;
      const turns = chatHistory(db, root_id);
      const latest = turns[turns.length - 1];
      if (!latest || !TERMINAL_STATUSES.includes(latest.status)) return; // still working, or paused: keep waiting
      if (isSaveHeld(getRun(db, latest.id)!)) return; // reviewed changes wait for the user's save decision
      try {
        const paths = typeof pathsFor === "function" ? pathsFor(getRun(db, root_id)!) : pathsFor;
        const r = sendFollowUp(db, paths, latest.id, next.message, next.model_id ?? undefined, next.review_before_save === 1, loadAttachment(db, "queue_id", next.id));
        db.prepare('DELETE FROM attachments WHERE queue_id=?').run(next.id);
        db.prepare(`UPDATE chat_queue SET status = 'sent', run_id = ? WHERE id = ?`).run(r.runId, next.id);
        appendEvent(db, r.runId, { type: "queued_message_sent", payload: { after: latest.id, afterStatus: latest.status, note: "You sent this while the previous reply was still running; it went out when that reply finished." } });
        started.push(r.runId);
      } catch (err) {
        // Kept visible in the chat with the reason; nothing is retried behind your back.
        db.prepare(`UPDATE chat_queue SET status = 'failed', error = ? WHERE id = ?`).run((err as Error).message, next.id);
      }
    }).immediate();
  }
  return started;
}

// ---------------------------------------------------------------------------
// Deleting a chat permanently
// ---------------------------------------------------------------------------

const ACTIVE_STATUSES = ["queued", "running", "awaiting_approval"];

/**
 * Delete a whole chat (every turn, whichever turn id is given): its runs, timeline, saved agent
 * state, approvals, checkpoints, queued messages and summary, and AJS's own copies of its files
 * under the data folder. Never touches the user's folders (a local project or an Empty-folder
 * save folder). Comparison branches started from this chat stay as their own chats.
 * Refused while a reply is running (stop it first).
 */
export function deleteChat(db: Db, paths: AppPaths, anyTurnId: string): { deleted: string[]; filesLeft: string[] } {
  const { ids, dirs } = db.transaction(() => {
    if (!getRun(db, anyTurnId)) throw new Error("Chat not found.");
    const turns = chatHistory(db, anyTurnId);
    const turnIds = turns.map((t) => t.id);
    // Milestone 19: other models' tries of its turns ("Try with…" in VS Code) go with the chat.
    const alts = (db.prepare(`SELECT id FROM runs WHERE alternative_of IN (${turnIds.map(() => "?").join(",")})`).all(...turnIds) as { id: string }[]).map((r) => r.id);
    const ids = [...turnIds, ...alts];
    const rows = ids.map((id) => getRun(db, id)!);
    const busy = rows.find((r) => ACTIVE_STATUSES.includes(r.status));
    if (busy) throw new Error("A reply in this chat is still running. Stop it first (✕ next to Send), then delete the chat.");
    const inList = `(${ids.map(() => "?").join(",")})`;
    // Comparisons started from this chat: the branches remain as separate chats, unlinked from it.
    const comparisons = (db.prepare(`SELECT id FROM comparisons WHERE source_run_id IN ${inList}`).all(...ids) as { id: string }[]).map((c) => c.id);
    if (comparisons.length) {
      const cl = `(${comparisons.map(() => "?").join(",")})`;
      db.prepare(`UPDATE runs SET comparison_id = NULL, checkpoint_id = NULL, parent_run_id = NULL WHERE comparison_id IN ${cl}`).run(...comparisons);
      db.prepare(`DELETE FROM comparisons WHERE id IN ${cl}`).run(...comparisons);
    }
    db.prepare(`UPDATE runs SET parent_run_id = NULL, checkpoint_id = NULL WHERE parent_run_id IN ${inList}`).run(...ids);
    const root = ids[0];
    db.prepare(`DELETE FROM chat_queue WHERE root_id = ? OR run_id IN ${inList}`).run(root, ...ids);
    db.prepare(`DELETE FROM chat_imports WHERE root_id IN ${inList}`).run(...ids);
    db.prepare(`DELETE FROM context_snapshots WHERE root_id IN ${inList}`).run(...ids);
    db.prepare(`DELETE FROM chat_summaries WHERE root_id = ? OR covered_turn_id IN ${inList}`).run(root, ...ids);
    // Milestone 16: no longer searchable; its memory state goes too (saved memory entries stay: they are the user's).
    unindexRuns(db, ids);
    db.prepare(`DELETE FROM chat_memory WHERE root_id IN ${inList}`).run(...ids);
    db.prepare(`DELETE FROM chat_turns WHERE root_id = ? OR run_id IN ${inList} OR previous_id IN ${inList}`).run(root, ...ids, ...ids);
    for (const table of ["events", "run_state", "agent_state", "tool_calls", "approvals", "checkpoints", "change_reviews"]) {
      db.prepare(`DELETE FROM ${table} WHERE run_id IN ${inList}`).run(...ids);
    }
    db.prepare(`DELETE FROM runs WHERE id IN ${inList}`).run(...ids);
    return { ids, dirs: rows.map((r) => r.run_dir) };
  }).immediate();
  // AJS's own working copies, only inside its runs folder (never anything else).
  const runsRoot = path.resolve(paths.runsDir) + path.sep;
  const filesLeft: string[] = [];
  for (const dir of dirs) {
    const abs = path.resolve(dir);
    if (!abs.startsWith(runsRoot)) continue;
    try {
      fs.rmSync(abs, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      filesLeft.push(abs);
    }
  }
  return { deleted: ids, filesLeft };
}

/** Milestone 24: a new project from the website keeps saving each turn into its folder (stored by the server, never from a request). */
export function editorSavesToFolder(previous: RunRow): boolean {
  return Boolean(previous.editor_folder) && (JSON.parse(previous.settings) as { saveToFolder?: boolean }).saveToFolder === true;
}

/** VS Code chats keep where their commands run from turn to turn (stored by the server, never from a request). */
export function editorAutoApproveOf(previous: RunRow): boolean {
  return Boolean(previous.editor_folder) && (JSON.parse(previous.settings) as { autoApprove?: boolean }).autoApprove === true;
}

export function editorCommandsOf(previous: RunRow): "computer" | "docker" | undefined {
  if (!previous.editor_folder) return undefined;
  const c = (JSON.parse(previous.settings) as { commands?: string }).commands;
  return c === "computer" || c === "docker" ? c : undefined;
}
