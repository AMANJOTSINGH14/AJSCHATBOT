import { describe, expect, it } from "vitest";
import { DisclosureGate, type DataPolicy } from "../src/core/disclosure";
import { AnthropicProvider } from "../src/core/providers/anthropic";
import { OpenAIProvider } from "../src/core/providers/openai";
import { TOOL_SPECS } from "../src/core/tools";
import { ProviderError, type Message } from "../src/core/types";
import { anthropicError, anthropicMessage, anthropicStream, FakeHttp, oaiFunctionCall, oaiMessage, oaiReasoning, openaiError, openaiResponse, openaiStream } from "./fakeProviders";

// CONTRACT tests: the real SDKs talk to fake HTTP endpoints that speak the
// providers' wire formats. They verify translation and error handling, not
// live behavior (see tests/live.test.ts for opt-in live checks).

const BOTH: DataPolicy = { allowedProviders: ["anthropic", "openai"] };
const gateFor = (provider: string, modelId: string) => new DisclosureGate({ provider, modelId, policy: BOTH });

const conversation: Message[] = [
  { role: "system", content: "SYS" },
  { role: "user", content: "Fix the bug" },
  { role: "user", content: "Repository snapshot..." },
  { role: "assistant", content: "Looking.", toolCalls: [{ id: "call.1", name: "read_file", args: { path: "a.js" } }] },
  { role: "tool", result: { callId: "call.1", name: "read_file", ok: true, output: "content of a.js" } },
  { role: "assistant", content: "", toolCalls: [{ id: "call.2", name: "read_file", args: { path: "missing.js" } }] },
  { role: "tool", result: { callId: "call.2", name: "read_file", ok: false, output: "File not found" } },
];

function anthropic(http: FakeHttp, opts: { effort?: string; apiKey?: string } = {}) {
  return new AnthropicProvider({
    modelId: "claude-opus-5-5",
    apiKey: opts.apiKey ?? "sk-ant-test",
    fetch: gateFor("anthropic", "claude-opus-5-5").wrapFetch("anthropic", http.fetch),
    maxOutputTokens: 16000,
    effort: opts.effort,
  });
}
function openai(http: FakeHttp, apiKey = "sk-oai-test") {
  return new OpenAIProvider({
    modelId: "gpt-6.2-astra",
    apiKey,
    fetch: gateFor("openai", "gpt-6.2-astra").wrapFetch("openai", http.fetch),
    maxOutputTokens: 16000,
    reasoning: true,
  });
}

describe("Anthropic Messages API adapter (contract-tested)", () => {
  it("translates the neutral conversation into Messages API params", async () => {
    const http = new FakeHttp().reply(anthropicMessage([{ type: "text", text: "done" }]));
    await anthropic(http, { effort: "high" }).complete({ messages: conversation, tools: TOOL_SPECS });
    const req = http.requests[0];
    expect(req.url).toBe("https://api.anthropic.com/v1/messages");
    expect(req.body.model).toBe("claude-opus-5-5");
    expect(req.body.max_tokens).toBe(16000);
    // Milestone 15: prompt-cache breakpoints on the system prompt, the last tool and the final user block.
    expect(req.body.system).toEqual([{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
    expect(req.body.tools.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(req.body.tools.filter((t: any) => t.cache_control)).toHaveLength(1);
    expect(req.body.messages.at(-1).content.at(-1)).toMatchObject({ type: "tool_result", tool_use_id: "call_2", cache_control: { type: "ephemeral" } });
    expect(JSON.stringify(req.body.messages.slice(0, -1))).not.toContain("cache_control"); // earlier turns unmarked
    expect(req.body.output_config).toEqual({ effort: "high" });
    expect(req.body.fallbacks).toBeUndefined(); // never silently switch models
    expect(req.body.tool_choice).toBeUndefined(); // forced tool_choice 400s on current models
    expect(req.body.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(req.body.messages[0].content).toEqual([
      { type: "text", text: "Fix the bug" },
      { type: "text", text: "Repository snapshot..." },
    ]);
    expect(req.body.messages[1].content).toEqual([
      { type: "text", text: "Looking." },
      { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.js" } }, // id sanitised
    ]);
    expect(req.body.messages[2].content).toEqual([{ type: "tool_result", tool_use_id: "call_1", content: "content of a.js", is_error: false }]);
    expect(req.body.messages[4].content[0]).toMatchObject({ tool_use_id: "call_2", is_error: true });
    const { cache_control: _c, ...lastTool } = req.body.tools[req.body.tools.length - 1];
    expect(lastTool.name).toBe(TOOL_SPECS[TOOL_SPECS.length - 1].name);
    expect(req.body.tools[0]).toEqual({
      name: "list_files",
      description: TOOL_SPECS[0].description,
      input_schema: { type: "object", properties: TOOL_SPECS[0].parameters.properties, required: ["path"] },
    });
  });

  it("parses text, tool calls and usage; replays raw blocks (incl. thinking) unchanged for the same model", async () => {
    const thinking = { type: "thinking", thinking: "", signature: "SIG123" };
    const http = new FakeHttp().reply(
      anthropicMessage([thinking, { type: "text", text: "Reading." }, { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "x" } }], { input: 1200, output: 80 }),
      anthropicMessage([{ type: "text", text: "ok" }]),
    );
    const p = anthropic(http);
    const r = await p.complete({ messages: conversation.slice(0, 3), tools: TOOL_SPECS });
    expect(r.text).toBe("Reading.");
    expect(r.toolCalls).toEqual([{ id: "toolu_1", name: "read_file", args: { path: "x" } }]);
    expect(r.usage).toEqual({ inputTokens: 1200, outputTokens: 80, inputSource: "provider" });
    expect(r.raw?.provider).toBe("anthropic");

    const next: Message[] = [
      ...conversation.slice(0, 3),
      { role: "assistant", content: r.text, toolCalls: r.toolCalls, raw: r.raw },
      { role: "tool", result: { callId: "toolu_1", name: "read_file", ok: true, output: "x" } },
    ];
    await p.complete({ messages: next, tools: TOOL_SPECS });
    expect(http.requests[1].body.messages[1].content[0]).toEqual(thinking); // byte-identical replay

    // A different model never receives another model's raw blocks.
    const other: Message[] = [...next];
    other[3] = { ...(next[3] as any), raw: { ...r.raw!, modelId: "claude-sonnet-5-5" } };
    await p.complete({ messages: other, tools: TOOL_SPECS }).catch(() => {});
    expect(JSON.stringify(http.requests[2].body.messages[1])).not.toContain("SIG123");
  });

  it("maps stop reasons and HTTP errors to pause / retry / fail", async () => {
    const cases: Array<[any, string]> = [
      [anthropicMessage([{ type: "text", text: "" }], { stop: "refusal" }), "refused"],
      [anthropicMessage([{ type: "text", text: "partial" }], { stop: "max_tokens" }), "fatal"],
      [anthropicError(429, "rate_limit_error"), "retryable"],
      [anthropicError(529, "overloaded_error"), "retryable"],
      [anthropicError(500, "api_error"), "retryable"],
      [anthropicError(401, "authentication_error"), "auth"],
      [anthropicError(403, "permission_error"), "unavailable"],
      [anthropicError(404, "not_found_error"), "unavailable"],
      [anthropicError(400, "invalid_request_error"), "fatal"],
      // Over the context window: the harness rolls over to a fresh context instead of failing.
      [anthropicError(400, "invalid_request_error", "prompt is too long: 1048577 tokens > 1048576 maximum"), "context_overflow"],
      [anthropicError(413, "request_too_large"), "context_overflow"],
      [new TypeError("fetch failed"), "retryable"],
    ];
    for (const [reply, kind] of cases) {
      const http = new FakeHttp().reply(reply);
      const err = await anthropic(http).complete({ messages: conversation.slice(0, 2), tools: TOOL_SPECS }).catch((e) => e);
      expect(err, JSON.stringify(reply)).toBeInstanceOf(ProviderError);
      expect(err.kind, JSON.stringify(reply)).toBe(kind);
      expect(http.requests).toHaveLength(1); // SDK retries are off; the harness retries visibly
    }
  });

  it("reports a missing key as 'unavailable' without sending anything", async () => {
    const http = new FakeHttp();
    const p = new AnthropicProvider({ modelId: "claude-opus-5-5", fetch: http.fetch, maxOutputTokens: 100 });
    const err = await p.complete({ messages: conversation.slice(0, 2), tools: TOOL_SPECS }).catch((e) => e);
    expect(err.kind).toBe("unavailable");
    expect(http.requests).toHaveLength(0);
  });

  it("remote token counting goes through the same gated transport", async () => {
    const http = new FakeHttp().reply({ json: { input_tokens: 4321 } });
    const seen: string[] = [];
    const gate = new DisclosureGate({ provider: "anthropic", modelId: "claude-opus-5-5", policy: BOTH, onTransmit: (t) => seen.push(t.kind) });
    const p = new AnthropicProvider({ modelId: "claude-opus-5-5", apiKey: "k", fetch: gate.wrapFetch("anthropic", http.fetch), maxOutputTokens: 100 });
    expect(await p.countTokens({ messages: conversation, tools: TOOL_SPECS })).toBe(4321);
    expect(http.requests[0].url).toBe("https://api.anthropic.com/v1/messages/count_tokens");
    expect(seen).toEqual(["token_count"]);
  });
});

describe("OpenAI Responses API adapter (contract-tested)", () => {
  it("translates the neutral conversation into a stateless Responses request", async () => {
    const http = new FakeHttp().reply(openaiResponse([oaiMessage("done")]));
    await openai(http).complete({ messages: conversation, tools: TOOL_SPECS });
    const req = http.requests[0];
    expect(req.url).toBe("https://api.openai.com/v1/responses");
    expect(req.body).toMatchObject({ model: "gpt-6.2-astra", instructions: "SYS", store: false, max_output_tokens: 16000, include: ["reasoning.encrypted_content"] });
    expect(req.body.input).toEqual([
      { role: "user", content: "Fix the bug" },
      { role: "user", content: "Repository snapshot..." },
      { role: "assistant", content: "Looking." },
      { type: "function_call", call_id: "call.1", name: "read_file", arguments: '{"path":"a.js"}' },
      { type: "function_call_output", call_id: "call.1", output: "content of a.js" },
      { type: "function_call", call_id: "call.2", name: "read_file", arguments: '{"path":"missing.js"}' },
      { type: "function_call_output", call_id: "call.2", output: "File not found" },
    ]);
    expect(req.body.tools[0]).toEqual({
      type: "function",
      name: "list_files",
      description: TOOL_SPECS[0].description,
      parameters: { type: "object", properties: TOOL_SPECS[0].parameters.properties, required: ["path"] },
      strict: false,
    });
  });

  it("parses function calls and usage; replays reasoning items unchanged for the same model", async () => {
    const http = new FakeHttp().reply(
      openaiResponse([oaiReasoning("ENC1"), oaiFunctionCall("call_a", "read_file", { path: "x" })], { input: 900, output: 40 }),
      openaiResponse([oaiMessage("ok")]),
    );
    const p = openai(http);
    const r = await p.complete({ messages: conversation.slice(0, 3), tools: TOOL_SPECS });
    expect(r.toolCalls).toEqual([{ id: "call_a", name: "read_file", args: { path: "x" } }]);
    expect(r.usage).toEqual({ inputTokens: 900, outputTokens: 40, inputSource: "provider" });
    await p.complete({
      messages: [
        ...conversation.slice(0, 3),
        { role: "assistant", content: r.text, toolCalls: r.toolCalls, raw: r.raw },
        { role: "tool", result: { callId: "call_a", name: "read_file", ok: true, output: "x" } },
      ],
      tools: TOOL_SPECS,
    });
    const input = http.requests[1].body.input;
    expect(input[2]).toEqual(oaiReasoning("ENC1")); // reasoning item precedes its function call
    expect(input[3]).toMatchObject({ type: "function_call", call_id: "call_a" });
    expect(input[4]).toEqual({ type: "function_call_output", call_id: "call_a", output: "x" });
  });

  it("turns malformed tool arguments into a validation failure instead of crashing", async () => {
    const http = new FakeHttp().reply(openaiResponse([oaiFunctionCall("c", "read_file", "{not json")]));
    const r = await openai(http).complete({ messages: conversation.slice(0, 2), tools: TOOL_SPECS });
    expect(r.toolCalls[0].args).toEqual({ _raw_arguments: "{not json" });
  });

  it("maps refusals, incomplete responses and HTTP errors", async () => {
    const cases: Array<[any, string]> = [
      [openaiResponse([{ ...oaiMessage(""), content: [{ type: "refusal", refusal: "no" }] }]), "refused"],
      [openaiResponse([], { status: "incomplete", incomplete: "content_filter" }), "refused"],
      [openaiResponse([], { status: "incomplete", incomplete: "max_output_tokens" }), "fatal"],
      [openaiError(429), "retryable"],
      [openaiError(503), "retryable"],
      [openaiError(401), "auth"],
      [openaiError(404), "unavailable"],
      [openaiError(400), "fatal"],
      [openaiError(400, "This model's maximum context length is 272000 tokens. However, your messages resulted in 300000 tokens."), "context_overflow"],
    ];
    for (const [reply, kind] of cases) {
      const http = new FakeHttp().reply(reply);
      const err = await openai(http).complete({ messages: conversation.slice(0, 2), tools: TOOL_SPECS }).catch((e) => e);
      expect(err.kind, JSON.stringify(reply)).toBe(kind);
      expect(http.requests).toHaveLength(1);
    }
    const http = new FakeHttp();
    expect((await openai(http, "").complete({ messages: conversation.slice(0, 2), tools: TOOL_SPECS }).catch((e) => e)).kind).toBe("unavailable");
    expect(http.requests).toHaveLength(0);
  });
});

describe("disclosure gate", () => {
  it("blocks other providers, disallowed providers and leaked credentials, before anything is sent", async () => {
    const http = new FakeHttp().reply(openaiResponse([oaiMessage("x")]));
    const blocked: string[] = [];
    const sent: string[] = [];
    const gate = new DisclosureGate({
      provider: "anthropic",
      modelId: "claude-opus-5-5",
      policy: { allowedProviders: ["anthropic"] },
      secrets: ["sk-very-secret-key"],
      onTransmit: (t) => sent.push(t.provider),
      onBlocked: (r) => blocked.push(r),
    });
    // 1. A provider other than the run's selected one.
    const wrongProvider = new OpenAIProvider({ modelId: "gpt-6.2-astra", apiKey: "k", fetch: gate.wrapFetch("openai", http.fetch), maxOutputTokens: 100, reasoning: false });
    const e1 = await wrongProvider.complete({ messages: conversation.slice(0, 2), tools: [] }).catch((e) => e);
    expect(e1.kind).toBe("unavailable");
    expect(e1.message).toMatch(/pinned to anthropic/);

    // 2. A body that contains a credential value.
    const a = new AnthropicProvider({ modelId: "claude-opus-5-5", apiKey: "k", fetch: gate.wrapFetch("anthropic", http.fetch), maxOutputTokens: 100 });
    const e2 = await a.complete({ messages: [{ role: "user", content: "here is sk-very-secret-key" }], tools: [] }).catch((e) => e);
    expect(e2.message).toMatch(/credential/);

    // 3. Policy excludes the provider entirely.
    const strict = new DisclosureGate({ provider: "openai", modelId: "m", policy: { allowedProviders: [] } });
    expect(() => strict.assertProviderAllowed("openai")).toThrow(/data-sharing policy/);

    expect(http.requests).toHaveLength(0); // nothing left the process
    expect(sent).toEqual([]);
    expect(blocked).toHaveLength(2);
  });
});

describe("Milestone 18: replies streamed while they're written (fake HTTP streams)", () => {
  it("Anthropic: text pieces arrive through onText; the final reply (text + tool call + usage) is unchanged", async () => {
    const http = new FakeHttp().reply(anthropicStream([{ text: ["Look", "ing at ", "a.js."] }, { tool: { id: "toolu_1", name: "read_file", input: { path: "a.js" } } }], { input: 1200, output: 40 }));
    const pieces: string[] = [];
    const res = await anthropic(http).complete({ messages: conversation, tools: TOOL_SPECS }, { onText: (d) => pieces.push(d) });
    expect(pieces).toEqual(["Look", "ing at ", "a.js."]);
    expect(res.text).toBe("Looking at a.js.");
    expect(res.toolCalls).toEqual([{ id: "toolu_1", name: "read_file", args: { path: "a.js" } }]);
    expect(res.usage).toMatchObject({ inputTokens: 1200, outputTokens: 40 });
    expect(http.requests[0].body.stream).toBe(true);
  });

  it("Anthropic: without a listener the request is not streamed (same as before)", async () => {
    const http = new FakeHttp().reply(anthropicMessage([{ type: "text", text: "done" }]));
    await anthropic(http).complete({ messages: conversation, tools: TOOL_SPECS });
    expect(http.requests[0].body.stream).toBeUndefined();
  });

  it("OpenAI (API key): output_text deltas arrive through onText; the final reply comes from response.completed", async () => {
    const http = new FakeHttp().reply(openaiStream(["Fix", "ed ", "it."], [oaiFunctionCall("call_9", "read_file", { path: "b.js" })]));
    const pieces: string[] = [];
    const res = await openai(http).complete({ messages: conversation, tools: TOOL_SPECS }, { onText: (d) => pieces.push(d) });
    expect(pieces).toEqual(["Fix", "ed ", "it."]);
    expect(res.text).toBe("Fixed it.");
    expect(res.toolCalls.map((c) => [c.id, c.name, c.args])).toEqual([["call_9", "read_file", { path: "b.js" }]]);
    expect(http.requests[0].body.stream).toBe(true);
    expect(http.requests[0].body.max_output_tokens).toBe(16000); // API-key requests keep their output limit
  });

  it("OpenAI: a stream that ends without response.completed is a retryable error, never a partial reply", async () => {
    const cut = openaiStream(["par", "tial"]).sse.split("event: response.completed")[0];
    const http = new FakeHttp().reply({ sse: cut });
    const err = await openai(http).complete({ messages: conversation, tools: TOOL_SPECS }, { onText: () => undefined }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("retryable");
  });
});
