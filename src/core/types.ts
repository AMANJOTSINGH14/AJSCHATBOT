// Provider-neutral types shared by the harness, tools, and every model adapter.
// Real adapters (OpenAI, Anthropic) translate to/from these shapes in Milestone 3.

/** A tool invocation proposed by a model. `args` is untrusted until validated. */
export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** What the harness sends back to the model after executing (or refusing) a tool call. */
export interface ToolResult {
  callId: string;
  name: string;
  ok: boolean;
  output: string;
}

/**
 * The provider's own representation of an assistant turn (e.g. Anthropic content
 * blocks incl. thinking, or OpenAI output items incl. encrypted reasoning).
 * Replayed unchanged when the SAME provider+model continues the conversation,
 * so the history stays append-only. Other models use the neutral fields.
 */
export interface ProviderRaw {
  provider: string;
  modelId: string;
  data: unknown;
}

import type { AttachmentInfo } from "./attachments";

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string; attachment?: AttachmentInfo }
  | { role: "assistant"; content: string; toolCalls: ToolCall[]; raw?: ProviderRaw }
  | { role: "tool"; result: ToolResult };

export interface ToolParam {
  type: "string" | "integer";
  description: string;
}

/** JSON-schema-style tool description given to the model. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, ToolParam>;
    required: string[];
  };
}

export interface ModelRequest {
  /** Bytes for the marked user message, supplied only when calling the provider. */
  attachmentData?: string;
  messages: Message[];
  tools: ToolSpec[];
}

export interface TokenUsage {
  /** Input tokens of the request, as the adapter normalizes them (Claude: incl. cache reads and writes). */
  inputTokens: number;
  outputTokens: number;
  /**
   * Where `inputTokens` came from: the provider's own count, a local estimate (scripted mocks),
   * or "missing" (the provider sent no count; inputTokens is then 0 but is NOT a real zero).
   * Absent on older records.
   */
  inputSource?: "provider" | "estimate" | "missing";
  /** Claude prompt caching: tokens read from / written to the cache (already included in inputTokens). */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** OpenAI / Gemini / Groq: tokens served from the provider's cache (a subset of inputTokens). */
  cachedTokens?: number;
}

export interface ModelResponse {
  text: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  raw?: ProviderRaw;
}

export interface CallOptions {
  signal?: AbortSignal;
  /**
   * Milestone 18: called with each piece of the reply's text as it arrives, for adapters that
   * stream (OpenAI, Anthropic, the scripted mocks). Others return the whole reply at once and
   * never call it. The returned ModelResponse is still the complete, authoritative reply.
   */
  onText?: (delta: string) => void;
}

/**
 * The one interface every model provider implements (mock, OpenAI, Anthropic).
 * The harness only ever talks to this.
 */
export interface ModelProvider {
  /** Provider family, e.g. "mock", "openai", "anthropic". */
  readonly provider: string;
  /** Exact model ID sent to the provider, e.g. "mock-explore-v1". */
  readonly modelId: string;
  complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse>;
  /** Optional remote token count. Goes through the same disclosure gate as completions. */
  countTokens?(request: ModelRequest, options?: CallOptions): Promise<number>;
}

/**
 * How the harness should react to a provider failure:
 * - retryable:   transient (429, 5xx, network) — retried up to the run's limit, then paused
 * - unavailable: the pinned model can't be used now (auth, permission, not found) — run is paused
 * - refused:     the model declined the request — run is paused (retry or an approved switch)
 * - fatal:       the request itself is wrong (400) — run fails
 * - context_overflow: the request was too long for the model — the harness starts a
 *                fresh context with a smaller handoff (at most twice), then fails
 */
export type ProviderErrorKind = "retryable" | "unavailable" | "refused" | "fatal" | "context_overflow" | "quota" | "auth";
// Milestone 9:
// - quota: a quota, plan allowance or spend limit ran out — the run is checkpointed and
//          paused; NEVER retried on another connection (no automatic paid retry)
// - auth:  credentials expired, were revoked, or consent is missing — pause and reconnect

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind: ProviderErrorKind,
    readonly status?: number,
  ) {
    super(message);
  }
  get retryable(): boolean {
    return this.kind === "retryable";
  }
}

/** USD per million tokens. */
export interface Pricing {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Input tokens served from the provider's prompt cache (Milestone 15). Absent: billed as normal input. */
  cacheReadPerMTok?: number;
  /** Input tokens written to the cache (Claude only charges extra for this). Absent: billed as normal input. */
  cacheWritePerMTok?: number;
}

/**
 * Estimated cost of one call. Cached input is priced at the model's cache rates:
 * Claude reports cache reads/writes inside `inputTokens`; OpenAI/Gemini/Groq report
 * `cachedTokens` as a subset of `inputTokens`. Without cache rates this is the plain
 * input + output price (the provider's bill is the source of truth either way).
 */
export function estimateCostUsd(usage: TokenUsage, pricing: Pricing): number {
  const read = (usage.cacheReadTokens ?? 0) + (usage.cachedTokens ?? 0);
  const write = usage.cacheWriteTokens ?? 0;
  const uncached = Math.max(0, usage.inputTokens - read - write);
  return (
    uncached * pricing.inputPerMTok +
    read * (pricing.cacheReadPerMTok ?? pricing.inputPerMTok) +
    write * (pricing.cacheWritePerMTok ?? pricing.inputPerMTok) +
    usage.outputTokens * pricing.outputPerMTok
  ) / 1_000_000;
}

/** Share of a call's input that came from the cache (0–1), or null when the provider reported nothing. */
export function cacheHitRatio(usage: Pick<TokenUsage, "inputTokens" | "cacheReadTokens" | "cachedTokens">): number | null {
  if (!usage.inputTokens) return null;
  return ((usage.cacheReadTokens ?? 0) + (usage.cachedTokens ?? 0)) / usage.inputTokens;
}
