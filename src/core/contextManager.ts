import { attachmentTokens } from "./attachments";
import type { Constraint } from "./constraints";
import type { RunState } from "./journal";
import { normaliseRelPath } from "./paths";
import { isSensitivePath, type RunSettings } from "./policy";
import { isFileWrite } from "./tools";
import type { Message, ToolCall, ToolResult, ToolSpec } from "./types";

// The context manager. Read fitContext() first.
//
// Before EVERY model call the harness estimates the full request (system prompt,
// messages, tool specs) and keeps room for the model's output. If it doesn't fit:
//   stage 1  old long tool outputs → short references (full text kept locally,
//            the model can read it again with get_reference)
//   stage 2  older turns → structured notes built from the run's own records
//            (goal, constraints, verified facts, files changed, failed attempts,
//            test results, next action); the latest exchange is kept
//   stage 3  fresh context on the SAME model: system prompt + pinned constraints
//            + the original task + the current workspace listing + the notes
// If the provider still rejects a request as too long, the harness falls back to
// stage 3 with progressively smaller notes, at most twice, then stops with an error.
//
// Notes are built locally from durable records, never by asking a model, so no
// extra data is sent anywhere. The pinned constraints come from the ledger, not
// from the notes, so a lossy summary can't drop them.

export const SESSION_MARKER = /^\[Context session (\d+)\]/;
const REFERENCE_MIN_CHARS = 600;
/** Context resets (stage 2 + 3) allowed per agent loop before giving up. */
const MAX_RESETS = 10;
/**
 * After compacting, the request should use at most this share of the budget,
 * so the agent has room to work before the next reset (prevents thrashing).
 */
export const HEADROOM_TARGET = 0.75;
/** A fresh context above this share of the budget leaves no room for work: stop with a clear error. */
const FRESH_MAX_SHARE = 0.85;

export interface ContextLimits {
  contextWindow: number;
  maxOutputTokens: number;
}

export interface ContextBudget {
  /** Largest request (input) the harness will send. */
  inputLimit: number;
  /** Space kept for the model's answer. */
  outputReserve: number;
  contextWindow: number;
  /** Set when the run uses a small test budget (to force compaction/rollover). */
  testBudget?: number;
}

export interface ActionRecord {
  callId: string;
  name: string;
  /** Path or command the call was about. */
  target: string;
  ok: boolean;
  summary: string;
  session: number;
  refId?: string;
  sensitive: boolean;
  changedFiles?: string[];
  /** Constraint id when a pinned constraint blocked the call. */
  blockedBy?: string;
}

export interface StoredReference {
  id: string;
  callId: string;
  name: string;
  target: string;
  output: string;
  /** Came from a file that may contain secrets: reading it again needs approval. */
  sensitive: boolean;
}

export interface ContextEvent {
  stage: 1 | 2 | 3;
  label: string;
  beforeTokens: number;
  afterTokens: number;
  inputLimit: number;
  session: number;
  referencesCreated: number;
  /** Provider-native reasoning blocks removed so the edited history stays valid. */
  reasoningDropped: number;
  minimal?: boolean;
  reason?: string;
}

export function contextBudget(limits: ContextLimits, settings: Pick<RunSettings, "contextBudgetTokens">): ContextBudget {
  const window = limits.contextWindow;
  const maxOut = limits.maxOutputTokens;
  const hard = Math.max(1, window - maxOut);
  const test = settings.contextBudgetTokens > 0 ? settings.contextBudgetTokens : undefined;
  if (!test) return { inputLimit: hard, outputReserve: maxOut, contextWindow: window };
  const outputReserve = Math.min(maxOut, Math.floor(test / 4));
  return { inputLimit: Math.max(1, Math.min(hard, test - outputReserve)), outputReserve, contextWindow: window, testBudget: test };
}

/** Local, conservative token estimate (~3.5 characters per token) of the whole request. */
export function estimateRequestTokens(messages: Message[], tools: ToolSpec[]): number {
  let chars = JSON.stringify(tools).length;
  let mediaTokens = 0;
  for (const m of messages) {
    if (m.role === "tool") chars += m.result.output.length + 40;
    else if (m.role === "assistant") chars += m.raw ? JSON.stringify(m.raw.data).length : m.content.length + JSON.stringify(m.toolCalls).length;
    else chars += m.content.length;
    if (m.role === "user") mediaTokens += attachmentTokens(m.attachment);
    chars += 8;
  }
  return Math.ceil(chars / 3.5) + mediaTokens;
}

export function targetOf(call: ToolCall): string {
  const a = call.args ?? {};
  if (typeof a.command === "string") return a.command;
  if (typeof a.path === "string") return normaliseRelPath(a.path);
  if (typeof a.query === "string") return `"${a.query}"`;
  if (typeof a.id === "string") return a.id;
  return "";
}

const FAIL_LINE = /^\s*(not ok\b|✖|FAIL\b|AssertionError|Error:|# fail [1-9])/;

/** One-line, content-free summary of a tool result for the notes. */
export function summarizeResult(call: ToolCall, result: ToolResult): string {
  const first = result.output.split("\n").find((l) => l.trim()) ?? "";
  switch (call.name) {
    case "run_command": {
      const status = /^(exit code -?\d+|TIMED OUT[^\n]*|CANCELLED)$/m.exec(result.output)?.[1] ?? first;
      const fails = result.output.split("\n").filter((l) => FAIL_LINE.test(l)).slice(0, 4).map((l) => l.trim().slice(0, 160));
      return `${status}${fails.length ? `; failing: ${fails.join(" | ")}` : ""}`;
    }
    case "read_file":
      return result.ok ? `read ${result.output.split("\n").length} lines` : first.slice(0, 200);
    case "list_files":
      return result.ok ? `${result.output.split("\n").filter(Boolean).length} entries` : first.slice(0, 200);
    case "search_files":
      return result.ok ? (result.output.startsWith("No matches") ? "no matches" : `${result.output.split("\n").filter((l) => /:\d+: /.test(l)).length} matching lines`) : first.slice(0, 200);
    default:
      return first.slice(0, 200);
  }
}

export function recordAction(s: RunState, call: ToolCall, result: ToolResult, extra: { changedFiles?: string[]; blockedBy?: string }): void {
  const target = targetOf(call);
  (s.actions ??= []).push({
    callId: call.id,
    name: call.name,
    target,
    ok: result.ok,
    summary: summarizeResult(call, result),
    session: s.session ?? 1,
    sensitive: call.name === "read_file" && isSensitivePath(target),
    ...(extra.changedFiles?.length ? { changedFiles: extra.changedFiles } : {}),
    ...(extra.blockedBy ? { blockedBy: extra.blockedBy } : {}),
  });
}

function lastAssistantIndex(messages: Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "assistant") return i;
  return -1;
}

/** Remove provider-native reasoning from every assistant turn (needed once history is edited). */
function dropProviderRaw(messages: Message[]): number {
  let n = 0;
  for (const m of messages) {
    if (m.role === "assistant" && m.raw) {
      delete m.raw;
      n++;
    }
  }
  return n;
}

/** Stage 1: move long tool outputs older than `beforeIndex` into the local reference store. */
function referenceOutputs(s: RunState, beforeIndex: number, minChars = REFERENCE_MIN_CHARS): number {
  let created = 0;
  const refs = (s.references ??= {});
  const calls = new Map<string, ToolCall>();
  for (const m of s.messages) if (m.role === "assistant") for (const c of m.toolCalls) calls.set(c.id, c);
  for (let i = 0; i < beforeIndex && i < s.messages.length; i++) {
    const m = s.messages[i];
    if (m.role !== "tool" || m.result.output.length < minChars || m.result.output.startsWith("[Stored as reference")) continue;
    const call = calls.get(m.result.callId);
    const target = call ? targetOf(call) : "";
    const id = `ref_${Object.keys(refs).length + 1}`;
    const sensitive = m.result.name === "read_file" && isSensitivePath(target);
    refs[id] = { id, callId: m.result.callId, name: m.result.name, target, output: m.result.output, sensitive };
    const action = s.actions?.find((a) => a.callId === m.result.callId);
    if (action) action.refId = id;
    m.result = {
      ...m.result,
      output: `[Stored as reference ${id}: output of ${m.result.name} ${target} (${m.result.output.length} chars, ${m.result.ok ? "ok" : "failed"}). Call get_reference with id "${id}" to read it again.${sensitive ? " Reading it again needs the user's approval." : ""}]`,
    };
    created++;
  }
  return created;
}

export interface NotesInput {
  task: string;
  ledger: Constraint[];
  session: number;
  minimal?: boolean;
  /** Why there is a new session (default: a context reset to fit the budget). */
  reason?: string;
}

/** Structured handoff notes, built only from the run's durable records. */
export function buildNotes(s: RunState, input: NotesInput): string {
  const actions = s.actions ?? [];
  const lastText = [...s.messages].reverse().find((m): m is Extract<Message, { role: "assistant" }> => m.role === "assistant" && m.content.trim().length > 0)?.content.trim();
  const filesChanged = new Map<string, string>();
  for (const a of actions) {
    if (a.ok && isFileWrite(a.name)) filesChanged.set(a.target, a.name);
    for (const f of a.changedFiles ?? []) filesChanged.set(f, `changed by \`${a.target}\``);
  }
  const failed = actions.filter((a) => !a.ok && a.name !== "run_command");
  const tests = actions.filter((a) => a.name === "run_command");
  const facts = actions.filter((a) => a.ok && a.name !== "run_command" && !isFileWrite(a.name));
  const enforced = input.ledger.filter((c) => c.enforcement === "enforced");
  const advisory = input.ledger.filter((c) => c.enforcement === "advisory");
  const ref = (a: ActionRecord) => (a.refId ? ` [${a.refId}${a.sensitive ? ", needs approval" : ""}]` : "");
  const cap = <T,>(xs: T[], n: number) => (input.minimal ? xs.slice(-Math.min(n, 3)) : xs.slice(-n));

  const lines: string[] = [
    `[Context session ${input.session}] HANDOFF NOTES. ${input.reason ?? "The previous context was reset to fit the context budget."} These notes were written by the harness from the run's own records (not by a model). The workspace is exactly as the previous session left it.`,
    "",
    "Goal (the user's task, verbatim):",
    input.task,
    "",
    "Constraints (pinned; also in the system prompt):",
    ...(input.ledger.length ? input.ledger.map((c) => `- ${c.id} [${c.enforcement}] "${c.text}"`) : ["- none stated"]),
    "",
    "Files changed so far:",
    ...(filesChanged.size ? [...filesChanged].map(([f, how]) => `- ${f} (${how})`) : ["- none"]),
    "",
    "Test and command results (most recent last):",
    ...(tests.length ? cap(tests, 6).map((a) => `- \`${a.target}\`: ${a.summary}${ref(a)}`) : ["- none run yet"]),
    "",
    "Failed or blocked attempts (do not repeat them):",
    ...(failed.length ? cap(failed, 8).map((a) => `- ${a.name} ${a.target}: ${a.blockedBy ? `BLOCKED by ${a.blockedBy}. ` : ""}${a.summary}`) : ["- none"]),
  ];
  if (!input.minimal) {
    lines.push(
      "",
      "Verified facts (from tool results; re-read files before editing them):",
      ...(facts.length ? facts.slice(-12).map((a) => `- ${a.name} ${a.target}: ${a.summary}${ref(a)}`) : ["- none yet"]),
    );
    const refs = Object.values(s.references ?? {});
    if (refs.length) {
      lines.push("", "Stored references (call get_reference to read the full output):", ...refs.slice(-12).map((r) => `- ${r.id}: ${r.name} ${r.target}${r.sensitive ? " (may contain secrets; needs approval)" : ""}`));
    }
  }
  lines.push("", "Next action (the agent's own last words, not verified):", lastText ? lastText.slice(0, input.minimal ? 300 : 1200) : "- none recorded");
  if (advisory.length && !input.minimal) lines.push("", `Advisory constraints (${advisory.length}) are listed above; they are not enforced by the harness.`);
  if (enforced.length) lines.push("", `Enforced constraints: ${enforced.map((c) => `${c.id} protects ${c.paths.join(", ")}`).join("; ")}.`);
  return lines.join("\n");
}

export interface FitInput {
  state: RunState;
  tools: ToolSpec[];
  budget: ContextBudget;
  task: string;
  ledger: Constraint[];
  /** Messages that open a brand-new session: system (incl. pinned constraints), task, current workspace listing, role context. */
  freshPrefix: () => Message[];
}

export type FitResult = { ok: true; events: ContextEvent[] } | { ok: false; events: ContextEvent[]; error: string };

const isNotes = (m: Message) => m.role === "user" && SESSION_MARKER.test(m.content);

/** Make the next request fit the budget (see the stages at the top of this file). Mutates state.messages. */
export function fitContext(input: FitInput): FitResult {
  const s = input.state;
  const limit = input.budget.inputLimit;
  const est = () => estimateRequestTokens(s.messages, input.tools);
  const events: ContextEvent[] = [];
  const before = est();
  if (before <= limit) return { ok: true, events };

  // Stage 1: references for old long tool outputs.
  const lastA = lastAssistantIndex(s.messages);
  const refs = referenceOutputs(s, lastA < 0 ? 0 : lastA);
  const dropped1 = refs ? dropProviderRaw(s.messages) : 0;
  const after1 = est();
  if (refs) {
    events.push({ stage: 1, label: "Old tool outputs replaced with references", beforeTokens: before, afterTokens: after1, inputLimit: limit, session: s.session ?? 1, referencesCreated: refs, reasoningDropped: dropped1 });
  }
  const target = Math.floor(limit * HEADROOM_TARGET);
  if (after1 <= target) return { ok: true, events };

  const ctx = (s.context ??= { compactions: 0, rollovers: 0 });
  if (ctx.rollovers + ctx.compactions >= MAX_RESETS) {
    return { ok: false, events, error: `The context budget (${limit} tokens) is too small to make progress: ${ctx.rollovers + ctx.compactions} context resets already happened in this agent loop.` };
  }

  // Stage 2: notes replace older turns; keep the latest exchange.
  const idx = lastAssistantIndex(s.messages);
  if (idx > 0) {
    // Every dropped output stays retrievable; the kept latest results are untouched (the model hasn't seen them yet).
    const allRefs = referenceOutputs(s, idx, 1);
    const prefix = s.messages.slice(0, s.messages.findIndex((m) => m.role === "assistant")).filter((m) => !isNotes(m));
    const tail = s.messages.slice(idx);
    const session = (s.session ?? 1) + 1;
    const notes = buildNotes(s, { task: input.task, ledger: input.ledger, session });
    const candidate: Message[] = [...prefix, { role: "user", content: notes }, ...tail];
    const after2 = estimateRequestTokens(candidate, input.tools);
    if (after2 <= target) {
      s.messages = candidate;
      s.session = session;
      ctx.compactions++;
      const dropped = dropProviderRaw(s.messages);
      events.push({ stage: 2, label: "Older turns replaced with structured notes (latest exchange kept)", beforeTokens: after1, afterTokens: est(), inputLimit: limit, session, referencesCreated: allRefs, reasoningDropped: dropped });
      return { ok: true, events };
    }
  }

  // Stage 3: fresh context on the same model.
  return rollover(input, events, after1, false);
}

/**
 * Stage 3: start a fresh session. `minimal` shrinks the notes (used as the
 * bounded fallback after a provider rejected an oversized request).
 */
export function rollover(input: FitInput, events: ContextEvent[], beforeTokens: number, minimal: boolean, reason?: string): FitResult {
  const s = input.state;
  const limit = input.budget.inputLimit;
  const ctx = (s.context ??= { compactions: 0, rollovers: 0 });
  const refs = referenceOutputs(s, s.messages.length, 1); // every output stays retrievable
  const session = (s.session ?? 1) + 1;
  const tryNotes = (small: boolean) => {
    const notes = buildNotes(s, { task: input.task, ledger: input.ledger, session, minimal: small });
    return [...input.freshPrefix(), { role: "user" as const, content: notes }];
  };
  const target = Math.floor(limit * HEADROOM_TARGET);
  let candidate = tryNotes(minimal);
  let usedMinimal = minimal;
  if (!minimal && estimateRequestTokens(candidate, input.tools) > target) {
    candidate = tryNotes(true);
    usedMinimal = true;
  }
  const after = estimateRequestTokens(candidate, input.tools);
  s.messages = candidate;
  s.session = session;
  ctx.rollovers++;
  events.push({
    stage: 3,
    label: usedMinimal ? "Fresh context on the same model (minimal handoff)" : "Fresh context on the same model with a structured handoff",
    beforeTokens,
    afterTokens: after,
    inputLimit: limit,
    session,
    referencesCreated: refs,
    reasoningDropped: 0,
    minimal: usedMinimal,
    reason,
  });
  if (after > Math.floor(limit * FRESH_MAX_SHARE)) {
    return {
      ok: false,
      events,
      error: `The context budget is too small: a fresh context with only the task, the pinned constraints and a minimal handoff needs about ${after} of the ${limit} input tokens, leaving no room for work. Raise the context budget.`,
    };
  }
  return { ok: true, events };
}
