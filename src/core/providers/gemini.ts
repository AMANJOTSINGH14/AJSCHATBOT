import { findDisclosureError } from "../disclosure";
import { ProviderError, type CallOptions, type Message, type ModelProvider, type ModelRequest, type ModelResponse, type ToolCall } from "../types";

// Gemini API adapter: POST /v1beta/models/{model}:generateContent (documented,
// "still supported"; see docs/PROVIDERS.md). Plain REST over the run's GATED fetch,
// so every request passes the disclosure gate, and so OAuth works without extra
// libraries. Why not the @google/genai SDK: it doesn't take an injected fetch, so the
// gate (which every provider request must pass) couldn't see its requests.
//
// Gemini 3+ requires thought signatures to be passed back unchanged during function
// calling: the model's own content (parts incl. thoughtSignature) is kept as `raw`
// and replayed verbatim for the same model. History from another model uses the
// documented placeholder signature for injected function calls.

export type GeminiAuth = { kind: "api_key"; apiKey: string } | { kind: "oauth"; getToken: () => Promise<string>; projectId: string };

export interface GeminiProviderOptions {
  modelId: string;
  auth: GeminiAuth;
  fetch: typeof fetch;
  maxOutputTokens: number;
  baseURL?: string;
}

interface Part {
  inlineData?: { mimeType: string; data: string };
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
}
interface Content {
  role: "user" | "model";
  parts: Part[];
}

export const INJECTED_SIGNATURE = "skip_thought_signature_validator";
const BASE = "https://generativelanguage.googleapis.com/v1beta";

export class GeminiProvider implements ModelProvider {
  readonly provider = "gemini";
  readonly modelId: string;

  constructor(private readonly opts: GeminiProviderOptions) {
    this.modelId = opts.modelId;
  }

  buildBody(request: ModelRequest): Record<string, unknown> {
    const { systemInstruction, contents } = toGeminiContents(request.messages, this.modelId, request.attachmentData);
    return {
      ...(systemInstruction ? { systemInstruction } : {}),
      contents,
      tools: request.tools.length
        ? [
            {
              functionDeclarations: request.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parametersJsonSchema: { type: "object", properties: t.parameters.properties, required: t.parameters.required },
              })),
            },
          ]
        : undefined,
      generationConfig: { maxOutputTokens: this.opts.maxOutputTokens },
    };
  }

  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    const res = await this.post(`models/${encodeURIComponent(this.modelId)}:generateContent`, this.buildBody(request), options);
    return fromGeminiResponse(res, this.modelId);
  }

  async countTokens(request: ModelRequest, options?: CallOptions): Promise<number> {
    const { contents } = toGeminiContents(request.messages, this.modelId, request.attachmentData);
    const res = (await this.post(`models/${encodeURIComponent(this.modelId)}:countTokens`, { contents }, options)) as { totalTokens?: number };
    return res.totalTokens ?? 0;
  }

  private async headers(): Promise<Record<string, string>> {
    const a = this.opts.auth;
    if (a.kind === "api_key") {
      if (!a.apiKey) throw new ProviderError("GEMINI_API_KEY is not set and no Google connection is ready.", "auth");
      return { "x-goog-api-key": a.apiKey };
    }
    // OAuth: the project in x-goog-user-project is used "for quota and billing purposes".
    return { authorization: `Bearer ${await a.getToken()}`, "x-goog-user-project": a.projectId };
  }

  private async post(path: string, body: unknown, options?: CallOptions): Promise<unknown> {
    let res: Response;
    try {
      res = await this.opts.fetch(`${this.opts.baseURL ?? BASE}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(await this.headers()) },
        body: JSON.stringify(body),
        signal: options?.signal,
      });
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      const blocked = findDisclosureError(err);
      if (blocked) throw new ProviderError(blocked.message, "unavailable");
      if (options?.signal?.aborted) throw err;
      throw new ProviderError(`Could not reach the Gemini API: ${(err as Error).message}`, "retryable");
    }
    const text = await res.text();
    if (!res.ok) throw mapGeminiError(res.status, text);
    return JSON.parse(text);
  }
}

export function toGeminiContents(messages: Message[], modelId: string, data?: string): { systemInstruction?: { parts: Part[] }; contents: Content[] } {
  const system = messages.flatMap((m) => (m.role === "system" ? [m.content] : [])).join("\n\n");
  const contents: Content[] = [];
  const push = (role: Content["role"], parts: Part[]) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role && role === "user") last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  const callNames = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      const parts: Part[] = [{ text: m.content }];
      if (m.attachment) {
        if (!data) throw new Error("Attachment bytes are missing.");
        parts.push({ inlineData: { mimeType: m.attachment.mimeType, data } });
      }
      push("user", parts);
    }
    else if (m.role === "assistant") {
      for (const c of m.toolCalls) callNames.set(c.id, c.name);
      if (m.raw && m.raw.provider === "gemini" && m.raw.modelId === modelId) {
        // Same model: replay its own content exactly (thought signatures included).
        contents.push(structuredClone(m.raw.data as Content));
      } else {
        const parts: Part[] = [];
        if (m.content) parts.push({ text: m.content });
        m.toolCalls.forEach((c, i) =>
          parts.push({ functionCall: { name: c.name, args: c.args, ...(isGeminiId(c.id) ? { id: c.id } : {}) }, ...(i === 0 ? { thoughtSignature: INJECTED_SIGNATURE } : {}) }),
        );
        contents.push({ role: "model", parts: parts.length ? parts : [{ text: "(no text)" }] });
      }
    } else {
      const name = callNames.get(m.result.callId) ?? m.result.name;
      push("user", [
        {
          functionResponse: {
            name,
            ...(isGeminiId(m.result.callId) ? { id: m.result.callId } : {}),
            response: m.result.ok ? { output: m.result.output } : { error: m.result.output },
          },
        },
      ]);
    }
  }
  return { ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}), contents };
}

/** Ids we generated for calls that came without one are not sent back as Gemini ids. */
const isGeminiId = (id: string) => !id.startsWith("gemcall_");

interface GeminiResponse {
  candidates?: Array<{ content?: Content; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number };
  responseId?: string;
}

export function fromGeminiResponse(raw: unknown, modelId: string): ModelResponse {
  const r = raw as GeminiResponse;
  if (r.promptFeedback?.blockReason) throw new ProviderError(`Gemini blocked the request (${r.promptFeedback.blockReason}).`, "refused");
  const cand = r.candidates?.[0];
  if (!cand?.content) throw new ProviderError(`Gemini returned no content (finishReason ${cand?.finishReason ?? "unknown"}).`, cand?.finishReason === "SAFETY" ? "refused" : "fatal");
  if (cand.finishReason === "SAFETY" || cand.finishReason === "PROHIBITED_CONTENT") throw new ProviderError(`Gemini stopped for safety (${cand.finishReason}).`, "refused");
  if (cand.finishReason === "MAX_TOKENS") throw new ProviderError("The response hit the output limit. Raise maxOutputTokens for this model in config/models.json.", "fatal");
  const parts = cand.content.parts ?? [];
  const text = parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("\n");
  const toolCalls: ToolCall[] = parts
    .filter((p) => p.functionCall)
    .map((p, i) => ({ id: p.functionCall!.id ?? `gemcall_${r.responseId ?? "r"}_${i}`, name: p.functionCall!.name, args: p.functionCall!.args ?? {} }));
  const u = r.usageMetadata ?? {};
  return {
    text,
    toolCalls,
    usage: {
      inputTokens: u.promptTokenCount ?? 0,
      outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
      inputSource: typeof u.promptTokenCount === "number" ? "provider" : "missing",
      ...(u.cachedContentTokenCount ? { cachedTokens: u.cachedContentTokenCount } : {}),
    },
    raw: { provider: "gemini", modelId, data: { role: "model", parts } },
  };
}

/** Documented statuses (https://ai.google.dev/gemini-api/docs/troubleshooting). */
export function mapGeminiError(status: number, body: string): ProviderError {
  let message = body.slice(0, 300);
  let st = "";
  let reason = "";
  let quotaIds: string[] = [];
  try {
    const e = JSON.parse(body).error as { message?: string; status?: string; details?: Array<{ reason?: string; violations?: Array<{ quotaId?: string }> }> };
    message = e.message ?? message;
    st = e.status ?? "";
    reason = e.details?.find((d) => d.reason)?.reason ?? "";
    quotaIds = (e.details ?? []).flatMap((d) => (d.violations ?? []).map((v) => v.quotaId ?? ""));
  } catch {
    /* not JSON */
  }
  const msg = `Gemini API ${status}${st ? ` ${st}` : ""}: ${message}`;
  if (status === 429) {
    // Per-minute limits pass; a per-day quota does not. Neither is ever retried elsewhere.
    return quotaIds.some((q) => /PerDay/i.test(q)) ? new ProviderError(`${msg} (daily free-tier quota used up)`, "quota", 429) : new ProviderError(msg, "retryable", 429);
  }
  if (status === 402) return new ProviderError(`${msg} (prepaid credit used up)`, "quota", 402);
  if (status === 401 || (status === 400 && reason === "API_KEY_INVALID") || (status === 403 && st === "PERMISSION_DENIED")) return new ProviderError(msg, "auth", status);
  if (status === 400 && st === "FAILED_PRECONDITION") return new ProviderError(msg, "unavailable", status);
  if (status === 404) return new ProviderError(msg, "unavailable", status);
  if (status >= 500) return new ProviderError(msg, "retryable", status);
  if (status === 400 && /token count|too long|exceeds the maximum/i.test(message)) return new ProviderError(msg, "context_overflow", status);
  return new ProviderError(msg, "fatal", status);
}
