import OpenAI from "openai";
import { findDisclosureError } from "../disclosure";
import { ProviderError, type CallOptions, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ToolCall } from "../types";

// OpenAI-compatible chat completions adapter, used for Groq
// (POST https://api.groq.com/openai/v1/chat/completions, documented at
// https://console.groq.com/docs/openai). Uses the official `openai` SDK with a base
// URL, Groq's documented way to call it. All HTTP goes through the gated fetch.

export interface CompatProviderOptions {
  provider: "groq";
  modelId: string;
  apiKey: string;
  fetch: typeof fetch;
  maxOutputTokens: number;
  baseURL: string;
}

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export class OpenAICompatProvider implements ModelProvider {
  readonly provider: string;
  readonly modelId: string;
  private readonly client: OpenAI;

  constructor(private readonly opts: CompatProviderOptions) {
    this.provider = opts.provider;
    this.modelId = opts.modelId;
    this.client = new OpenAI({ apiKey: opts.apiKey || "missing-key", fetch: opts.fetch, maxRetries: 0, baseURL: opts.baseURL });
  }

  buildParams(request: ModelRequest): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
    return {
      model: this.modelId,
      messages: toChatMessages(request.messages),
      // No tools (e.g. "Just chat"): omit the field; some APIs reject an empty list.
      ...(request.tools.length
        ? {
            tools: request.tools.map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: { type: "object", properties: t.parameters.properties, required: t.parameters.required } },
      })),
          }
        : {}),
      max_completion_tokens: this.opts.maxOutputTokens,
    };
  }

  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    if (!this.opts.apiKey) throw new ProviderError("GROQ_API_KEY is not set and no Groq key is saved.", "auth");
    let res: OpenAI.Chat.Completions.ChatCompletion;
    try {
      res = await this.client.chat.completions.create(this.buildParams(request), { signal: options?.signal });
    } catch (err) {
      throw mapCompatError(err, this.opts.provider);
    }
    const choice = res.choices[0];
    if (!choice) throw new ProviderError("The provider returned no choices.", "fatal");
    if (choice.finish_reason === "length") throw new ProviderError("The response hit the output limit. Raise maxOutputTokens in config/models.json.", "fatal");
    const toolCalls: ToolCall[] = (choice.message.tool_calls ?? []).flatMap((c) => {
      if (c.type !== "function") return [];
      let args: Record<string, unknown>;
      try {
        const parsed = JSON.parse(c.function.arguments || "{}");
        args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { _raw_arguments: c.function.arguments };
      } catch {
        args = { _raw_arguments: c.function.arguments }; // rejected by validation; the model is told why
      }
      return [{ id: c.id, name: c.function.name, args }];
    });
    return {
      text: choice.message.content ?? "",
      toolCalls,
      usage: {
        inputTokens: res.usage?.prompt_tokens ?? 0,
        outputTokens: res.usage?.completion_tokens ?? 0,
        inputSource: typeof res.usage?.prompt_tokens === "number" ? "provider" : "missing",
        ...(res.usage?.prompt_tokens_details?.cached_tokens ? { cachedTokens: res.usage.prompt_tokens_details.cached_tokens } : {}),
      },
    };
  }
}

export function toChatMessages(messages: Message[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === "system") out.push({ role: "system", content: m.content });
    else if (m.role === "user") out.push({ role: "user", content: m.content });
    else if (m.role === "tool") out.push({ role: "tool", tool_call_id: m.result.callId, content: m.result.output || "(no output)" });
    else {
      out.push({
        role: "assistant",
        content: m.content || null,
        ...(m.toolCalls.length
          ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
          : {}),
      });
    }
  }
  return out;
}

/** Groq: 429 with no requests left for the day is a quota; other 429s are per-minute limits. */
export function mapCompatError(err: unknown, provider: string): ProviderError {
  const blocked = findDisclosureError(err);
  if (blocked) return new ProviderError(blocked.message, "unavailable");
  if (err instanceof ProviderError) return err;
  const name = provider === "groq" ? "Groq" : provider;
  if (err instanceof OpenAI.APIError) {
    const status = typeof err.status === "number" ? err.status : undefined;
    const msg = `${name} API error${status ? ` (${status})` : ""}: ${err.message}`;
    if (status === 429) {
      const remaining = err.headers?.get?.("x-ratelimit-remaining-requests");
      return remaining === "0" ? new ProviderError(`${msg} (no requests left today on this plan)`, "quota", 429) : new ProviderError(msg, "retryable", 429);
    }
    if (status === 401) return new ProviderError(`${name} rejected the API key (401).`, "auth", 401);
    if (status === 403) return new ProviderError(msg, "unavailable", 403);
    if (status === 404) return new ProviderError(`${msg} (model not available to this account)`, "unavailable", 404);
    if (status === 413 || (status === 400 && /context|too long|maximum.*tokens/i.test(err.message))) return new ProviderError(msg, "context_overflow", status);
    if (status && status >= 500) return new ProviderError(msg, "retryable", status);
    return new ProviderError(msg, "fatal", status);
  }
  if (err instanceof OpenAI.APIConnectionError) return new ProviderError(`Could not reach ${name}: ${err.message}`, "retryable");
  return new ProviderError(`${name} adapter error: ${(err as Error)?.message ?? String(err)}`, "fatal");
}
