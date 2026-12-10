import { HISTORY_MARKER } from "../chatContext";
import { SESSION_MARKER } from "../contextManager";
import { ProviderError } from "../types";
import type { CallOptions, Message, ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolResult } from "../types";

// A deterministic, scripted "model". No network, no API key, zero cost.
// It is STATELESS: its position is derived from the conversation it receives,
// so a restarted worker can rebuild it and continue a run mid-way.

export interface MockStep {
  text?: string;
  toolCalls?: Array<Omit<ToolCall, "id">>;
}

export interface MockContext {
  /** 1-based number of the model call being answered. */
  step: number;
  /** The user's task (first user message). */
  task: string;
  /** The system prompt (role instructions start with "ROLE: <name>"). */
  system: string;
  /** All user messages after the task (repo snapshot + role context). */
  context: string[];
  /** Tool results received so far, oldest first. */
  toolResults: ToolResult[];
  lastToolResult?: ToolResult;
  /** Every tool call the model made so far, oldest first. */
  toolCalls: ToolCall[];
  request: ModelRequest;
  /** Context session (1 = original; higher after the harness compacted or rolled over the context). */
  session: number;
  /** The harness's handoff notes when this is a resumed session. */
  handoff?: string;
  /** The earlier messages of this chat (Milestone 10), when this is a follow-up turn. */
  history?: string;
}

/** Either a list of steps (step N uses entry N-1) or a function that decides each step. */
export type MockScript = Array<(request: ModelRequest, ctx: MockContext) => MockStep> | ((ctx: MockContext) => MockStep);

/** Rough token estimate used only for the mock (≈4 chars per token). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export class ScriptedMockProvider implements ModelProvider {
  readonly provider = "mock";
  /** Every request this instance received, for tests and inspection. */
  readonly received: ModelRequest[] = [];

  constructor(
    private readonly script: MockScript,
    readonly modelId = "mock-scripted-v1",
    private readonly delayMs = 0,
    /** Simulates a provider's context limit: larger requests are rejected like a real "prompt is too long" error. */
    private readonly rejectAboveTokens?: number,
  ) {}

  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    this.received.push(structuredClone(request));
    if (this.delayMs > 0 && !options?.onText) await abortableDelay(this.delayMs, options?.signal);
    const inputText = request.messages.map(messageText).join("\n");
    if (this.rejectAboveTokens !== undefined && estimateTokens(inputText) > this.rejectAboveTokens) {
      throw new ProviderError(`prompt is too long: ${estimateTokens(inputText)} tokens > ${this.rejectAboveTokens} maximum`, "context_overflow", 400);
    }
    const ctx = buildContext(request);
    const step = Array.isArray(this.script)
      ? (this.script[ctx.step - 1]?.(request, ctx) ?? { text: "Mock script finished." })
      : this.script(ctx);
    // Deterministic IDs: the same conversation always yields the same call IDs.
    // After a context reset the step count restarts, so the session is part of the ID.
    const prefix = ctx.session > 1 ? `mock_call_s${ctx.session}_` : "mock_call_";
    const toolCalls: ToolCall[] = (step.toolCalls ?? []).map((c, i) => ({ ...c, id: `${prefix}${ctx.step}_${i + 1}` }));
    const outputText =(step.text ?? "") + JSON.stringify(toolCalls);
    if (options?.onText) {
      // Milestone 18: stream the scripted text word by word, spread over the mock's delay.
      const pieces = step.text ? (step.text.match(/\S+\s*|\s+/g) ?? [step.text]) : [];
      if (!pieces.length && this.delayMs > 0) await abortableDelay(this.delayMs, options.signal);
      for (const piece of pieces) {
        if (this.delayMs > 0) await abortableDelay(this.delayMs / pieces.length, options.signal);
        else await new Promise((r) => setImmediate(r));
        options.onText(piece);
      }
    }
    return {
      text: step.text ?? "",
      toolCalls,
      usage: { inputTokens: estimateTokens(inputText), outputTokens: estimateTokens(outputText), inputSource: "estimate" },
    };
  }
}

function buildContext(request: ModelRequest): MockContext {
  const { messages } = request;
  // The chat history block is not the task: the task is the first OTHER user message.
  const isHistory = (m: Message) => m.role === "user" && m.content.startsWith(HISTORY_MARKER);
  const user = messages.find((m) => m.role === "user" && !isHistory(m));
  const history = messages.find(isHistory);
  const toolResults = messages.flatMap((m) => (m.role === "tool" ? [m.result] : []));
  const toolCalls = messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls : []));
  const sys = messages.find((m) => m.role === "system");
  const users = messages.flatMap((m) => (m.role === "user" && !isHistory(m) ? [m.content] : []));
  const handoff = users.find((u) => SESSION_MARKER.test(u));
  return {
    session: handoff ? Number(SESSION_MARKER.exec(handoff)![1]) : 1,
    handoff,
    history: history && history.role === "user" ? history.content : undefined,
    step: messages.filter((m) => m.role === "assistant").length + 1,
    task: user && user.role === "user" ? user.content : "",
    system: sys && sys.role === "system" ? sys.content : "",
    context: users.slice(1),
    toolResults,
    lastToolResult: toolResults[toolResults.length - 1],
    toolCalls,
    request,
  };
}

function messageText(m: Message): string {
  if (m.role === "tool") return m.result.output;
  if (m.role === "assistant") return m.content + JSON.stringify(m.toolCalls);
  return m.content;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}
