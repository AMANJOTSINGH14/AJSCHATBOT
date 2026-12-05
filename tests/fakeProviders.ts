// Fake provider HTTP endpoints for contract tests. They speak the real wire
// formats (Anthropic Messages API, OpenAI Responses API) so the official SDKs
// parse them exactly as they would parse live traffic. No network is used.

export interface RecordedRequest {
  url: string;
  method: string;
  body: any;
  rawBody: string;
}

export type Reply = { status?: number; json: unknown } | Error;

export class FakeHttp {
  readonly requests: RecordedRequest[] = [];
  private readonly queue: Reply[] = [];
  constructor(private readonly fallback?: (req: RecordedRequest) => Reply) {}

  /** Queue replies in order; when empty, `fallback` (or a 500) is used. */
  reply(...replies: Reply[]): this {
    this.queue.push(...replies);
    return this;
  }

  fetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const req: RecordedRequest = { url, method: init?.method ?? "GET", rawBody, body: rawBody ? JSON.parse(rawBody) : undefined };
    this.requests.push(req);
    const r = this.queue.shift() ?? this.fallback?.(req) ?? { status: 500, json: { error: { message: "no reply queued" } } };
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  bodiesContaining(text: string): number {
    return this.requests.filter((r) => r.rawBody.includes(text)).length;
  }
}

// ---- Anthropic Messages API shapes -------------------------------------------

export function anthropicMessage(content: unknown[], opts: { stop?: string; input?: number; output?: number; model?: string } = {}) {
  return {
    json: {
      id: `msg_${Math.random().toString(36).slice(2, 8)}`,
      type: "message",
      role: "assistant",
      model: opts.model ?? "claude-opus-5-5",
      content,
      stop_reason: opts.stop ?? (content.some((b: any) => b.type === "tool_use") ? "tool_use" : "end_turn"),
      stop_sequence: null,
      usage: { input_tokens: opts.input ?? 1000, output_tokens: opts.output ?? 100 },
    },
  };
}

export function anthropicError(status: number, type: string, message = type) {
  return { status, json: { type: "error", error: { type, message } } };
}

// ---- OpenAI Responses API shapes ---------------------------------------------

export function openaiResponse(output: unknown[], opts: { input?: number; output?: number; status?: string; incomplete?: string } = {}) {
  return {
    json: {
      id: `resp_${Math.random().toString(36).slice(2, 8)}`,
      object: "response",
      created_at: 0,
      model: "gpt-6.2-astra",
      status: opts.status ?? "completed",
      incomplete_details: opts.incomplete ? { reason: opts.incomplete } : null,
      output,
      usage: { input_tokens: opts.input ?? 1000, output_tokens: opts.output ?? 100, total_tokens: (opts.input ?? 1000) + (opts.output ?? 100) },
    },
  };
}

export const oaiFunctionCall = (callId: string, name: string, args: unknown) => ({
  type: "function_call",
  id: `fc_${callId}`,
  call_id: callId,
  name,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
  status: "completed",
});

export const oaiMessage = (text: string) => ({
  type: "message",
  id: `msg_${Math.random().toString(36).slice(2, 8)}`,
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

export const oaiReasoning = (enc: string) => ({ type: "reasoning", id: `rs_${enc}`, summary: [], encrypted_content: enc });

export function openaiError(status: number, message = "error") {
  return { status, json: { error: { message, type: "invalid_request_error", code: null } } };
}
