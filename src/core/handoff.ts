import type { Constraint } from "./constraints";
import { buildNotes } from "./contextManager";
import { sessionPrefix } from "./harness";
import type { RunState } from "./journal";
import { isSensitivePath } from "./policy";
import type { Message } from "./types";

// How a branch of a comparison learns what happened before the checkpoint.
// Read buildBranchState() first.
//
// Every branch starts a fresh session with the same opening messages (system
// prompt + pinned rules from the ledger + the task verbatim + the file list of
// the restored workspace). Only the handoff message differs:
//   recent_messages  the last few exchanges verbatim (tool calls and results)
//   summary          free text: the previous agent's own words, in order, with no
//                    structure added (built locally, no model call)
//   notes            the harness's structured notes (goal, constraints, files
//                    changed, test results, failed/blocked attempts, facts, next step)
// Handoffs are built locally from the checkpoint. Contents of secret-looking files
// are withheld from every handoff kind ("permitted handoff").

export type HandoffKind = "recent_messages" | "summary" | "notes";

export const HANDOFF_LABEL: Record<HandoffKind, string> = {
  recent_messages: "Recent messages (last exchanges verbatim)",
  summary: "Free-text summary (the agent's own words so far)",
  notes: "Structured notes (goal, rules, files, tests, attempts, next step)",
};

const RECENT_EXCHANGES = 2;
const SUMMARY_MAX_CHARS = 2_000;

export interface BranchStart {
  state: RunState;
  /** Exactly what this branch receives besides the common opening messages. */
  handoffText: string;
}

/**
 * Initial state for a branch. Counters start at zero so the branch's metrics
 * measure only the continuation. The action log and stored references are
 * kept (they describe the past and back get_reference); blocked attempts are not
 * (the comparison reports attempts made by each branch).
 */
export function buildBranchState(
  checkpoint: RunState,
  kind: HandoffKind,
  ctx: { task: string; ledger: Constraint[]; workspaceRoot: string; history?: string | null },
): BranchStart {
  const session = (checkpoint.session ?? 1) + 1;
  const taskMessage = checkpoint.messages.find((m) => m.role === "user" && m.attachment);
  const prefix = sessionPrefix({ attachment: taskMessage?.role === "user" ? taskMessage.attachment : undefined, task: ctx.task, ledger: ctx.ledger, workspaceRoot: ctx.workspaceRoot, history: ctx.history });
  const header = `[Context session ${session}] HANDOFF (${HANDOFF_LABEL[kind]}). You are continuing a task from a checkpoint. The workspace is exactly as it was at that point.`;
  let handoff: Message[];
  switch (kind) {
    case "notes": {
      const notes = buildNotes(checkpoint, { task: ctx.task, ledger: ctx.ledger, session, reason: "You are continuing this task from a checkpoint (a comparison branch)." });
      handoff = [{ role: "user", content: notes }];
      break;
    }
    case "summary": {
      const words = checkpoint.messages
        .flatMap((m) => (m.role === "assistant" && m.content.trim() ? [m.content.trim()] : []))
        .join("\n");
      const text = words.length > SUMMARY_MAX_CHARS ? `…${words.slice(-SUMMARY_MAX_CHARS)}` : words;
      handoff = [{ role: "user", content: `${header}\nSummary of the work so far:\n${text || "(the previous agent had not said anything yet)"}` }];
      break;
    }
    case "recent_messages": {
      handoff = [{ role: "user", content: `${header}\nThe most recent messages of the previous session follow.` }, ...recentExchanges(checkpoint)];
      break;
    }
  }
  const state: RunState = {
    messages: [...prefix, ...handoff],
    usage: { inputTokens: 0, outputTokens: 0 },
    steps: 0,
    modelCalls: 0,
    costUsd: 0,
    activeMs: 0,
    session,
    actions: structuredClone(checkpoint.actions ?? []),
    references: structuredClone(checkpoint.references ?? {}),
    blocked: [],
    context: { compactions: 0, rollovers: 0 },
  };
  return { state, handoffText: renderHandoff(handoff) };
}

/** The last N complete exchanges (assistant turn + all its tool results), provider-native data removed. */
function recentExchanges(s: RunState): Message[] {
  const starts = s.messages.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
  if (!starts.length) return [];
  const from = starts[Math.max(0, starts.length - RECENT_EXCHANGES)];
  const actions = s.actions ?? [];
  return s.messages.slice(from).map((m): Message => {
    if (m.role === "assistant") return { role: "assistant", content: m.content, toolCalls: m.toolCalls };
    if (m.role === "tool") {
      const target = actions.find((a) => a.callId === m.result.callId)?.target ?? "";
      if (m.result.name === "read_file" && isSensitivePath(target)) {
        return { role: "tool", result: { ...m.result, output: `[withheld from the handoff: ${target} may contain secrets]` } };
      }
    }
    return structuredClone(m);
  });
}

function renderHandoff(messages: Message[]): string {
  return messages
    .map((m) => {
      if (m.role === "assistant") return `ASSISTANT: ${m.content}${m.toolCalls.length ? `\n  tool calls: ${m.toolCalls.map((c) => `${c.name}(${JSON.stringify(c.args)})`).join(", ")}` : ""}`;
      if (m.role === "tool") return `TOOL RESULT (${m.result.name}, ${m.result.ok ? "ok" : "failed"}):\n${m.result.output.slice(0, 1_500)}${m.result.output.length > 1_500 ? "\n…" : ""}`;
      return m.content;
    })
    .join("\n\n");
}
