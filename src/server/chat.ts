import type { AppPaths } from "../config";
import type { Constraint } from "../core/constraints";
import { findModelWith } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import { appendEvent, getRun, TERMINAL_STATUSES, type Db } from "../store/db";
import { enqueueRun } from "./runService";

export interface ChatTurn {
  id: string;
  message: string;
  final_text: string | null;
  status: string;
  /** The model that answered this turn (a chat can switch models between messages). */
  model_id: string;
}

/** Legacy runs and comparison branches are each a complete one-message chat. */
export function chatHistory(db: Db, id: string): ChatTurn[] {
  const link = db.prepare("SELECT root_id FROM chat_turns WHERE run_id = ?").get(id) as { root_id: string } | undefined;
  const root = link?.root_id ?? id;
  return db.prepare(`
    SELECT r.id, COALESCE(t.message, r.task) AS message, r.final_text, r.status, r.model_id
    FROM runs r LEFT JOIN chat_turns t ON t.run_id = r.id
    WHERE r.id = ? OR t.root_id = ? ORDER BY r.rowid
  `).all(root, root) as ChatTurn[];
}

export function listChats(db: Db) {
  return db.prepare(`
    SELECT r.id, COALESCE(first.task, r.task) AS title, r.status, r.branch_label
    FROM runs r LEFT JOIN chat_turns t ON t.run_id = r.id LEFT JOIN runs first ON first.id = t.root_id
    WHERE NOT EXISTS (SELECT 1 FROM chat_turns next WHERE next.previous_id = r.id)
    ORDER BY r.created_at DESC, r.rowid DESC
  `).all();
}

/**
 * Send the next message of a chat. `modelId` (optional) is the user's explicit choice of
 * model for this message: the earlier conversation is carried over as text, the switch is
 * recorded on the new turn, and choosing a model from another provider allows that provider
 * to receive this chat. Without it, the chat keeps its model and connection.
 */
export function sendFollowUp(db: Db, paths: AppPaths, previousId: string, text: unknown, modelId?: unknown) {
  const message = typeof text === "string" ? text.trim() : "";
  if (!message) throw new Error("Enter a message first.");
  return db.transaction(() => {
    const previous = getRun(db, previousId);
    if (!previous || !TERMINAL_STATUSES.includes(previous.status)) throw new Error("Wait for this run to finish before sending a follow-up.");
    const turns = chatHistory(db, previousId);
    if (turns[turns.length - 1]?.id !== previousId) throw new Error("A newer reply exists. Open the latest turn to continue.");
    // Only visible messages enter the handoff. Tool results and internal reasoning stay in their run.
    const transcript = turns.slice(-8).map(t => JSON.stringify({ user: t.message, assistant: t.final_text })).join("\n");
    const task = `Earlier chat messages for context (oldest first):\n${transcript.slice(-12000)}\n\nCurrent user message:\n${message}`;
    const rules = (JSON.parse(previous.constraints ?? "[]") as Constraint[]).map(c => c.text).join("\n");
    const chosen = typeof modelId === "string" && modelId.trim() ? modelId.trim() : previous.model_id;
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
      task, rules, source: { kind: "empty" }, modelId: chosen,
      settings: JSON.parse(previous.settings), dataPolicy: policy as never,
    }, {
      source: { kind: previous.source_kind, dir: previous.workspace, label: previous.source_label, note: "Continued from the previous chat workspace." },
      // A different model uses its own provider's default connection; the same model keeps the chat's connection.
      connectionId: switching ? undefined : (previous.connection_id ?? undefined), message,
    });
    db.prepare("INSERT INTO chat_turns(run_id, previous_id, root_id, message) VALUES (?, ?, ?, ?)").run(result.runId, previousId, turns[0].id, message);
    if (switching) {
      appendEvent(db, result.runId, {
        type: "model_switched_in_chat",
        payload: {
          from: previous.model_id,
          to: chosen,
          addedProvider,
          note: `You chose ${chosen} for this message. The earlier conversation was passed to it as text${addedProvider ? `; this chat may now also be sent to ${addedProvider}` : ""}.`,
        },
      });
    }
    return { runId: result.runId, modelId: chosen, switched: switching };
  }).immediate();
}
