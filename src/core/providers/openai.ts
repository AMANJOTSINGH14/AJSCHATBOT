import OpenAI from "openai";
import { ProviderError, type CallOptions, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ToolCall } from "../types";
import { findDisclosureError } from "../disclosure";

// OpenAI Responses API adapter. Stateless (store: false); encrypted reasoning
// items are requested and replayed with their function calls, per OpenAI's
// reasoning-items guide. All HTTP goes through the injected (gated) fetch.

export interface OpenAIProviderOptions {
  modelId: string;
  apiKey?: string;
  fetch: typeof fetch;
  maxOutputTokens: number;
  /** Ask for encrypted reasoning items so they can be replayed (reasoning models). */
  reasoning: boolean;
  baseURL?: string;
  /**
   * ChatGPT plan usage ("Continue with ChatGPT", Milestone 9): a fresh OAuth access token per
   * call, and the documented request shape for this flow: store:false, stream:true, and no
   * unsupported fields such as max_output_tokens.
   */
  plan?: { getToken: () => Promise<string> };
}

type InputItem = OpenAI.Responses.ResponseInputItem;

export class OpenAIProvider implements ModelProvider {
  readonly provider = "openai";
  readonly modelId: string;
  private readonly client: OpenAI;

  constructor(private readonly opts: OpenAIProviderOptions) {
    this.modelId = opts.modelId;
    this.client = new OpenAI({
      apiKey: opts.apiKey || "missing-key", // real check happens in complete()
      fetch: opts.fetch,
      maxRetries: 0,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
    });
  }

  buildParams(request: ModelRequest): OpenAI.Responses.ResponseCreateParamsNonStreaming {
    const { instructions, input } = toOpenAIInput(request.messages, this.modelId, request.attachmentData);
    return {
      model: this.modelId,
      instructions,
      input,
      // No tools (e.g. "Just chat"): omit the field; some APIs reject an empty list.
      ...(request.tools.length
        ? {
            tools: request.tools.map((t) => ({
        type: "function" as const,
        name: t.name,
        description: t.description,
        parameters: { type: "object", properties: t.parameters.properties, required: t.parameters.required },
        strict: false,
      })),
          }
        : {}),
      store: false,
      max_output_tokens: this.opts.maxOutputTokens,
      ...(this.opts.reasoning ? { include: ["reasoning.encrypted_content" as const] } : {}),
    };
  }

  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    if (this.opts.plan) return this.completeWithPlan(request, options);
    if (!this.opts.apiKey) throw new ProviderError("OPENAI_API_KEY is not set on the backend.", "unavailable");
    let response: OpenAI.Responses.Response;
    try {
      if (options?.onText) {
        // Milestone 18: streamed only when someone shows the text live; same request otherwise.
        const stream = await this.client.responses.create({ ...this.buildParams(request), stream: true }, { signal: options.signal });
        let final: OpenAI.Responses.Response | undefined;
        for await (const event of stream) {
          if (event.type === "response.output_text.delta") options.onText(event.delta);
          else if (event.type === "response.completed" || event.type === "response.incomplete") final = event.response;
          else if (event.type === "response.failed") throw new ProviderError(`OpenAI: ${event.response.error?.message ?? "the request failed"} (${event.response.error?.code ?? "unknown"})`, "fatal");
        }
        if (!final) throw new ProviderError("The stream ended without response.completed; nothing was used.", "retryable");
        response = final;
      } else {
        response = await this.client.responses.create(this.buildParams(request), { signal: options?.signal });
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw mapOpenAIError(err);
    }
    return fromOpenAIResponse(response, this.modelId, this.opts.maxOutputTokens);
  }

  /** ChatGPT-plan request: streamed; successful only after response.completed. */
  private async completeWithPlan(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    const token = await this.opts.plan!.getToken();
    const client = new OpenAI({ apiKey: token, fetch: this.opts.fetch, maxRetries: 0, ...(this.opts.baseURL ? { baseURL: this.opts.baseURL } : {}) });
    const { max_output_tokens: _omit, ...params } = this.buildParams(request);
    let final: OpenAI.Responses.Response | undefined;
    try {
      const stream = await client.responses.create({ ...params, stream: true }, { signal: options?.signal });
      for await (const event of stream) {
        if (event.type === "response.output_text.delta") options?.onText?.(event.delta);
        else if (event.type === "response.completed" || event.type === "response.incomplete") final = event.response;
        else if (event.type === "response.failed") {
          const e = event.response.error;
          throw planError(e?.code ?? "unknown", undefined, e?.message ?? "The request failed.");
        }
      }
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (err instanceof OpenAI.APIError) {
        const body = err.error as { code?: string; detail?: string } | undefined;
        if (typeof body?.code === "string" && body.code.startsWith("subscription_sharing")) throw planError(body.code, err.status, err.message);
        if (err.status === 401) throw new ProviderError("OpenAI did not accept the ChatGPT sign-in (401). Reconnect “Continue with ChatGPT”.", "auth", 401);
      }
      throw mapOpenAIError(err);
    }
    if (!final) throw new ProviderError("The stream ended without response.completed; nothing was used.", "retryable");
    return fromOpenAIResponse(final, this.modelId, this.opts.maxOutputTokens);
  }
}

/** Documented ChatGPT-plan error codes (developers.openai.com/siwc/.../errors-and-recovery). */
export function planError(code: string, status: number | undefined, message: string): ProviderError {
  const m = `ChatGPT plan: ${message} (${code})`;
  switch (code) {
    case "subscription_sharing_usage_limit_exceeded":
      return new ProviderError(`${m}. Your plan's limit for this app was reached; check ChatGPT Settings → Usage.`, "quota", status ?? 429);
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      return new ProviderError(m, "retryable", status ?? 503);
    case "subscription_sharing_user_not_eligible":
      return new ProviderError(`${m}. This ChatGPT account's plan can't be used in other apps.`, "unavailable", status ?? 403);
    case "subscription_sharing_invalid_user":
    case "chatpass_v2_scope_not_authorized":
    case "chatpass_v2_invalid_authorization_context":
      return new ProviderError(`${m}. Reconnect “Continue with ChatGPT”.`, "auth", status ?? 401);
    default:
      return new ProviderError(m, "fatal", status);
  }
}

export function toOpenAIInput(messages: Message[], modelId: string, data?: string): { instructions: string; input: InputItem[] } {
  const instructions = messages.flatMap((m) => (m.role === "system" ? [m.content] : [])).join("\n\n");
  const input: InputItem[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      if (!m.attachment) input.push({ role: "user", content: m.content });
      else {
        if (!data) throw new Error("Attachment bytes are missing.");
        const url = `data:${m.attachment.mimeType};base64,${data}`;
        const media = m.attachment.mimeType === "application/pdf"
          ? { type: "input_file" as const, filename: m.attachment.name, file_data: url }
          : { type: "input_image" as const, image_url: url, detail: "auto" as const };
        input.push({ role: "user", content: [{ type: "input_text", text: m.content }, media] });
      }
    }
    else if (m.role === "tool") input.push({ type: "function_call_output", call_id: m.result.callId, output: m.result.output || "(no output)" });
    else if (m.raw && m.raw.provider === "openai" && m.raw.modelId === modelId) {
      // Same model: replay the exact output items (reasoning + function calls + messages).
      input.push(...(m.raw.data as InputItem[]));
    } else {
      if (m.content) input.push({ role: "assistant", content: m.content });
      for (const c of m.toolCalls) {
        input.push({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.args) });
      }
    }
  }
  return { instructions, input };
}

export function fromOpenAIResponse(response: OpenAI.Responses.Response, modelId: string, maxOutputTokens: number): ModelResponse {
  if (response.status === "incomplete") {
    const reason = response.incomplete_details?.reason;
    if (reason === "content_filter") throw new ProviderError("The model's output was blocked by a content filter.", "refused");
    throw new ProviderError(`The response was incomplete (${reason ?? "unknown"}; output limit ${maxOutputTokens}).`, "fatal");
  }
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const item of response.output) {
    if (item.type === "message") {
      for (const part of item.content) {
        if (part.type === "output_text") texts.push(part.text);
        else if (part.type === "refusal") throw new ProviderError(`The model declined this request: ${part.refusal}`, "refused");
      }
    } else if (item.type === "function_call") {
      let args: Record<string, unknown>;
      try {
        const parsed = JSON.parse(item.arguments || "{}");
        args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { _raw_arguments: item.arguments };
      } catch {
        args = { _raw_arguments: item.arguments }; // rejected by validation; the model is told why
      }
      toolCalls.push({ id: item.call_id, name: item.name, args });
    }
  }
  return {
    text: texts.join("\n"),
    toolCalls,
    usage: {
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
      inputSource: typeof response.usage?.input_tokens === "number" ? "provider" : "missing",
      ...(response.usage?.input_tokens_details?.cached_tokens ? { cachedTokens: response.usage.input_tokens_details.cached_tokens } : {}),
    },
    raw: { provider: "openai", modelId, data: response.output },
  };
}

export function mapOpenAIError(err: unknown): ProviderError {
  const blocked = findDisclosureError(err);
  if (blocked) return new ProviderError(blocked.message, "unavailable");
  if (err instanceof ProviderError) return err;
  if (err instanceof OpenAI.AuthenticationError) return new ProviderError("OpenAI rejected the API key (401).", "auth", 401);
  if (err instanceof OpenAI.PermissionDeniedError) return new ProviderError("This API key may not use this model (403).", "unavailable", 403);
  if (err instanceof OpenAI.NotFoundError) return new ProviderError("Model not found or not available to this account (404).", "unavailable", 404);
  if (err instanceof OpenAI.RateLimitError) return new ProviderError("Rate limited by OpenAI (429).", "retryable", 429);
  if (err instanceof OpenAI.InternalServerError) return new ProviderError(`OpenAI server error (${err.status}).`, "retryable", err.status);
  if (err instanceof OpenAI.APIConnectionError) return new ProviderError(`Could not reach OpenAI: ${err.message}`, "retryable");
  if (err instanceof OpenAI.BadRequestError) {
    // Over the model's context window: the harness rolls over to a fresh context instead of failing.
    if (err.code === "context_length_exceeded" || /context length|context window|maximum context|too many tokens/i.test(err.message)) {
      return new ProviderError(`OpenAI: the request is too long for the model (400): ${err.message}`, "context_overflow", 400);
    }
    return new ProviderError(`OpenAI rejected the request (400): ${err.message}`, "fatal", 400);
  }
  if (err instanceof OpenAI.APIError) {
    const status = typeof err.status === "number" ? err.status : undefined;
    return new ProviderError(`OpenAI API error${status ? ` (${status})` : ""}: ${err.message}`, status && status >= 500 ? "retryable" : "fatal", status);
  }
  return new ProviderError(`OpenAI adapter error: ${(err as Error)?.message ?? String(err)}`, "fatal");
}
