import Anthropic from "@anthropic-ai/sdk";
import { findDisclosureError } from "../disclosure";
import { ProviderError, type CallOptions, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ToolCall } from "../types";

// Anthropic Messages API adapter: translates the neutral conversation to
// Messages API params and back. All HTTP goes through the injected (gated) fetch.

export interface AnthropicProviderOptions {
  modelId: string;
  apiKey?: string;
  /** Customer access token from "Link your Claude organization" (sent as Bearer, never with x-api-key). */
  authToken?: string;
  /** Gated fetch from DisclosureGate.wrapFetch(). */
  fetch: typeof fetch;
  maxOutputTokens: number;
  /** output_config.effort, if configured for this model. */
  effort?: string;
  baseURL?: string;
  /** Claude prompt caching (Milestone 15): mark cache breakpoints. Default on. */
  promptCache?: boolean;
}

const EPHEMERAL = { type: "ephemeral" as const };

/**
 * Claude only caches when the request says where the reusable prefix ends. The cache prefix is
 * tools → system → messages, so three breakpoints (of the four allowed) cover it:
 *   1. the last tool definition (tool list, same every call),
 *   2. the system prompt (instructions + pinned rules, same every call),
 *   3. the last block of the final user message (everything so far; the next call reuses it).
 * Prompts shorter than the model's minimum cacheable length are simply not cached (no error).
 */
export function markCacheBreakpoints(params: Anthropic.MessageCreateParamsNonStreaming): void {
  if (params.tools?.length) {
    const last = params.tools.length - 1;
    params.tools[last] = { ...params.tools[last], cache_control: EPHEMERAL } as Anthropic.Tool;
  }
  if (typeof params.system === "string" && params.system) {
    params.system = [{ type: "text", text: params.system, cache_control: EPHEMERAL }];
  }
  const lastMsg = params.messages[params.messages.length - 1];
  if (lastMsg?.role === "user" && Array.isArray(lastMsg.content) && lastMsg.content.length) {
    const i = lastMsg.content.length - 1;
    const block = lastMsg.content[i];
    if (["text", "tool_result", "image", "document"].includes(block.type)) {
      lastMsg.content[i] = { ...block, cache_control: EPHEMERAL } as Anthropic.ContentBlockParam;
    }
  }
}

export class AnthropicProvider implements ModelProvider {
  readonly provider = "anthropic";
  readonly modelId: string;
  private readonly client: Anthropic;

  constructor(private readonly opts: AnthropicProviderOptions) {
    this.modelId = opts.modelId;
    this.client = new Anthropic({
      // "Link your Claude organization": the customer's access token as a Bearer token and NO
      // x-api-key ("Don't send an x-api-key header"; an env key could otherwise be billed).
      ...(opts.authToken ? { apiKey: null, authToken: opts.authToken } : { apiKey: opts.apiKey || "missing-key" }), // real check happens in complete()
      fetch: opts.fetch,
      // Retries happen in the harness so each one is visible and policy-checked.
      maxRetries: 0,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
    });
  }

  buildParams(request: ModelRequest): Anthropic.MessageCreateParamsNonStreaming {
    const { system, messages } = toAnthropicMessages(request.messages, this.modelId, request.attachmentData);
    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.modelId,
      max_tokens: this.opts.maxOutputTokens,
      system,
      messages,
      // No tools (e.g. "Just chat"): omit the field; some APIs reject an empty list.
      ...(request.tools.length
        ? {
            tools: request.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: { type: "object" as const, properties: t.parameters.properties, required: t.parameters.required },
      })),
          }
        : {}),
    };
    if (this.opts.promptCache !== false) markCacheBreakpoints(params);
    // No server-side `fallbacks`: a run must stay on the user's selected model.
    if (this.opts.effort) (params as unknown as Record<string, unknown>).output_config = { effort: this.opts.effort };
    return params;
  }

  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    if (!this.opts.apiKey && !this.opts.authToken) throw new ProviderError("ANTHROPIC_API_KEY is not set on the backend.", "unavailable");
    let response: Anthropic.Message;
    try {
      const onText = options?.onText;
      if (onText) {
        // Milestone 18: the same request, streamed, so the reply can be shown while it's written.
        const stream = this.client.messages.stream(this.buildParams(request), { signal: options?.signal });
        stream.on("text", (delta) => onText(delta));
        response = await stream.finalMessage();
      } else {
        response = await this.client.messages.create(this.buildParams(request), { signal: options?.signal });
      }
    } catch (err) {
      throw mapAnthropicError(err);
    }
    return fromAnthropicResponse(response, this.modelId, this.opts.maxOutputTokens);
  }

  async countTokens(request: ModelRequest, options?: CallOptions): Promise<number> {
    const p = this.buildParams(request);
    try {
      const res = await this.client.messages.countTokens(
        { model: p.model, system: p.system, messages: p.messages, tools: p.tools },
        { signal: options?.signal },
      );
      return res.input_tokens;
    } catch (err) {
      throw mapAnthropicError(err);
    }
  }
}

/** tool_use ids must match ^[a-zA-Z0-9_-]+$; ids from other providers are sanitised consistently. */
const safeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");

export function toAnthropicMessages(messages: Message[], modelId: string, data?: string): { system: string; messages: Anthropic.MessageParam[] } {
  const system = messages.flatMap((m) => (m.role === "system" ? [m.content] : [])).join("\n\n");
  const out: Anthropic.MessageParam[] = [];
  let pending: Anthropic.ContentBlockParam[] = [];
  const flushUser = () => {
    if (pending.length) out.push({ role: "user", content: pending });
    pending = [];
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      pending.push({ type: "text", text: m.content });
      if (m.attachment) {
        if (!data) throw new Error("Attachment bytes are missing.");
        const mime = m.attachment.mimeType;
        pending.push(mime === "application/pdf"
          ? { type: "document", source: { type: "base64", media_type: mime, data } }
          : { type: "image", source: { type: "base64", media_type: mime, data } });
      }
    }
    else if (m.role === "tool") {
      pending.push({ type: "tool_result", tool_use_id: safeId(m.result.callId), content: m.result.output || "(no output)", is_error: !m.result.ok });
    } else {
      flushUser();
      if (m.raw && m.raw.provider === "anthropic" && m.raw.modelId === modelId) {
        // Same model: replay the exact blocks (incl. thinking) so history stays append-only.
        out.push({ role: "assistant", content: m.raw.data as Anthropic.ContentBlockParam[] });
      } else {
        const blocks: Anthropic.ContentBlockParam[] = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const c of m.toolCalls) blocks.push({ type: "tool_use", id: safeId(c.id), name: c.name, input: c.args });
        out.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "(no text)" }] });
      }
    }
  }
  flushUser();
  return { system, messages: out };
}

export function fromAnthropicResponse(response: Anthropic.Message, modelId: string, maxOutputTokens: number): ModelResponse {
  if (response.stop_reason === "refusal") {
    const details = (response as unknown as { stop_details?: { category?: string | null; explanation?: string } }).stop_details;
    throw new ProviderError(`The model declined this request${details?.category ? ` (category: ${details.category})` : ""}.`, "refused");
  }
  if (response.stop_reason === "max_tokens") {
    throw new ProviderError(`The response hit the output limit (${maxOutputTokens} tokens). Raise maxOutputTokens for this model in config/models.json.`, "fatal");
  }
  const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  const toolCalls: ToolCall[] = response.content.flatMap((b) =>
    b.type === "tool_use" ? [{ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }] : [],
  );
  const u = response.usage;
  return {
    text,
    toolCalls,
    usage: {
      // Everything the request occupied in the window: uncached input + cache writes + cache reads.
      inputTokens: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      outputTokens: u.output_tokens,
      inputSource: typeof u.input_tokens === "number" ? "provider" : "missing",
      ...(u.cache_read_input_tokens ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
      ...(u.cache_creation_input_tokens ? { cacheWriteTokens: u.cache_creation_input_tokens } : {}),
    },
    raw: { provider: "anthropic", modelId, data: response.content },
  };
}

/** Typed SDK errors → ProviderError kinds. Most specific first. */
export function mapAnthropicError(err: unknown): ProviderError {
  const blocked = findDisclosureError(err);
  if (blocked) return new ProviderError(blocked.message, "unavailable");
  if (err instanceof ProviderError) return err;
  if (err instanceof Anthropic.AuthenticationError) return new ProviderError("Anthropic rejected the credential (401): the key is invalid, or the organization link expired or was revoked.", "auth", 401);
  const code = linkedErrorCode(err);
  if (code === "user_profile_billing_not_authorized") return new ProviderError("The Claude organization link is no longer authorized (403). Link your Claude organization again.", "auth", 403);
  if (err instanceof Anthropic.PermissionDeniedError) return new ProviderError("This API key may not use this model (403).", "unavailable", 403);
  if (err instanceof Anthropic.APIError && err.status === 402) {
    return new ProviderError(`The linked Claude organization can't be billed right now (${code ?? "402"}): its spend cap or credit balance was reached.`, "quota", 402);
  }
  if (code === "enforced_spend_limit_reached") return new ProviderError("Anthropic: the organization's monthly spend limit was reached (429).", "quota", 429);
  if (err instanceof Anthropic.NotFoundError) return new ProviderError("Model not found or not available to this organization (404).", "unavailable", 404);
  if (err instanceof Anthropic.RateLimitError) return new ProviderError("Rate limited by Anthropic (429).", "retryable", 429);
  if (err instanceof Anthropic.InternalServerError) return new ProviderError(`Anthropic server error (${err.status}).`, "retryable", err.status);
  if (err instanceof Anthropic.APIConnectionError) return new ProviderError(`Could not reach Anthropic: ${err.message}`, "retryable");
  if (err instanceof Anthropic.BadRequestError) {
    // Over the model's context window: the harness rolls over to a fresh context instead of failing.
    if (/prompt is too long|too many (input )?tokens|context window/i.test(err.message)) {
      return new ProviderError(`Anthropic: the request is too long for the model (400): ${err.message}`, "context_overflow", 400);
    }
    return new ProviderError(`Anthropic rejected the request (400): ${err.message}`, "fatal", 400);
  }
  if (err instanceof Anthropic.APIError && err.status === 413) {
    return new ProviderError(`Anthropic: the request body is too large (413): ${err.message}`, "context_overflow", 413);
  }
  if (err instanceof Anthropic.APIError) {
    const status = typeof err.status === "number" ? err.status : undefined;
    const kind = status === 402 ? "unavailable" : status && status >= 500 ? "retryable" : "fatal";
    return new ProviderError(`Anthropic API error${status ? ` (${status})` : ""}: ${err.message}`, kind, status);
  }
  return new ProviderError(`Anthropic adapter error: ${(err as Error)?.message ?? String(err)}`, "fatal");
}

/** Linked-billing error code (error.details.error_code), when present. */
function linkedErrorCode(err: unknown): string | undefined {
  const e = (err as { error?: { error?: { details?: { error_code?: string } } } })?.error?.error;
  return e?.details?.error_code;
}
