import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { runAgent, type RunEvent } from "../src/core/harness";
import { AnthropicProvider, fromAnthropicResponse } from "../src/core/providers/anthropic";
import { OpenAICompatProvider } from "../src/core/providers/openaiCompat";
import { ScriptedMockProvider } from "../src/core/providers/mock";
import { ProviderError, type ModelProvider, type ModelRequest, type ModelResponse } from "../src/core/types";
import { DisclosureGate } from "../src/core/disclosure";
import { createApp } from "../src/server/app";
import { sendFollowUp } from "../src/server/chat";
import { enqueueRun } from "../src/server/runService";
import { getRun, listEvents, openDb } from "../src/store/db";
import { contextWindowView, type ContextWindowView, type EventLike } from "../src/web/contextWindow";
import { anthropicMessage, FakeHttp } from "./fakeProviders";
import { emptyProject, FakeSandbox, rmrf, tmpDir } from "./helpers";

// Run details → "Context window": the last reply-producing request of a turn, from stored events only.

/** Run an agent and return its events in the shape the UI receives. */
async function runEvents(provider: ModelProvider, opts: { settings?: Record<string, unknown>; contextLimits?: { contextWindow: number; maxOutputTokens: number }; workspace?: string } = {}) {
  const ws = opts.workspace ?? tmpDir("hlab-cw-");
  const events: RunEvent[] = [];
  try {
    const out = await runAgent({ task: "Do the thing", provider, workspaceRoot: ws, settings: { maxModelRetries: 2, ...opts.settings }, contextLimits: opts.contextLimits, retryBackoffMs: 1, onEvent: (e) => events.push(e) });
    return { out, events: events.map((e, i): EventLike => ({ seq: i + 1, type: e.type, payload: e.payload })) };
  } finally {
    if (!opts.workspace) rmrf(ws);
  }
}
const view = (events: EventLike[], provider = "anthropic", active = false) => contextWindowView(events, { active, provider }) as ContextWindowView;

/** A provider that answers with fixed responses (one per call). */
class Fixed implements ModelProvider {
  readonly received: ModelRequest[] = [];
  constructor(readonly provider: string, readonly modelId: string, private readonly answers: Array<ModelResponse | Error>) {}
  async complete(request: ModelRequest): Promise<ModelResponse> {
    this.received.push(request);
    const a = this.answers.shift() ?? { text: "done", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, inputSource: "provider" } };
    if (a instanceof Error) throw a;
    return a;
  }
}

describe("Context window row: values from the actual request", () => {
  it("before any call: 'No model request yet'", () => {
    expect(contextWindowView([{ seq: 1, type: "run_queued", payload: {} }], { active: true, provider: "mock" })).toEqual({ kind: "none" });
  });

  it("Claude with prompt caching: the provider's normalized count (incl. cache reads and writes) and the budget used", async () => {
    const msg = anthropicMessage([{ type: "text", text: "Done." }]).json as any;
    msg.usage = { input_tokens: 1_200, output_tokens: 90, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 2_000 };
    const normalized = fromAnthropicResponse(msg, "claude-opus-5-5", 16_000);
    expect(normalized.usage).toEqual({ inputTokens: 33_200, outputTokens: 90, inputSource: "provider", cacheReadTokens: 30_000, cacheWriteTokens: 2_000 });
    // Through the real adapter (fake HTTP) and the harness.
    const http = new FakeHttp().reply({ json: msg });
    const provider = new AnthropicProvider({ modelId: "claude-opus-5-5", apiKey: "sk-ant-test", fetch: new DisclosureGate({ provider: "anthropic", modelId: "claude-opus-5-5", policy: { allowedProviders: ["anthropic"] } }).wrapFetch("anthropic", http.fetch), maxOutputTokens: 16_000 });
    const { events } = await runEvents(provider, { contextLimits: { contextWindow: 200_000, maxOutputTokens: 16_000 } });
    const v = view(events);
    expect(v).toMatchObject({ modelId: "claude-opus-5-5", status: "answered", source: "provider", inputUsed: 33_200, inputLimit: 184_000, remaining: 150_800, contextWindow: 200_000, outputReserve: 16_000, customBudget: null, cacheReadTokens: 30_000, cacheWriteTokens: 2_000, attempt: 1 });
    expect(v.estimate).toBeGreaterThan(0); // the local estimate is kept too
  });

  it("several calls whose cumulative input exceeds one window: the row shows only the LAST request", async () => {
    const big = (n: number): ModelResponse => ({ text: "", toolCalls: [{ id: `c${n}`, name: "list_files", args: { path: "." } }], usage: { inputTokens: 150_000, outputTokens: 10, inputSource: "provider" } });
    const provider = new Fixed("openai", "gpt-6.2-astra", [big(1), big(2), { text: "done", toolCalls: [], usage: { inputTokens: 151_000, outputTokens: 5, inputSource: "provider" } }]);
    const { out, events } = await runEvents(provider, { contextLimits: { contextWindow: 200_000, maxOutputTokens: 4_000 } });
    expect(out.usage.inputTokens).toBe(451_000); // cumulative (Usage row) > the 200K window
    expect(view(events, "openai")).toMatchObject({ inputUsed: 151_000, inputLimit: 196_000, remaining: 45_000, step: 3, source: "provider" });
  });

  it("a genuine zero stays zero; a missing count is not shown as zero (Groq answer without usage)", async () => {
    const zero = await runEvents(new Fixed("openai", "m", [{ text: "ok", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, inputSource: "provider" } }]));
    expect(view(zero.events, "openai")).toMatchObject({ inputUsed: 0, source: "provider", remaining: 196_000 });
    // Real adapter: the response has no `usage` at all.
    const http = new FakeHttp().reply({ json: { id: "c", object: "chat.completion", created: 0, model: "openai/gpt-oss-20b", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Hi" } }] } });
    const groq = new OpenAICompatProvider({ provider: "groq", modelId: "openai/gpt-oss-20b", apiKey: "gsk_x", fetch: http.fetch, maxOutputTokens: 8_000, baseURL: "https://api.groq.com/openai/v1" });
    const missing = await runEvents(groq, { contextLimits: { contextWindow: 131_072, maxOutputTokens: 8_000 } });
    const v = view(missing.events, "groq");
    expect(v.source).toBe("provider_missing_estimate");
    expect(v.inputUsed).toBe(v.estimate); // the local estimate, labelled as such
    expect(v.inputUsed).toBeGreaterThan(0);
  });

  it("retries: the numbers belong to the attempt that was answered", async () => {
    const provider = new Fixed("anthropic", "claude-sonnet-5-5", [new ProviderError("overloaded", "retryable", 529), { text: "ok", toolCalls: [], usage: { inputTokens: 700, outputTokens: 3, inputSource: "provider" } }]);
    const { events } = await runEvents(provider);
    expect(events.filter((e) => e.type === "model_request")).toHaveLength(2);
    expect(view(events)).toMatchObject({ attempt: 2, requestId: "s1-step1-a2", inputUsed: 700, status: "answered" });
  });

  it("a custom run budget is used and labelled; after compaction the row shows the smaller request", async () => {
    const ws = tmpDir("hlab-cw-big-");
    for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(ws, `big${i}.txt`), `${"line of text\n".repeat(220)}`);
    const reads = [0, 1, 2, 3].map((i) => () => ({ text: "", toolCalls: [{ name: "read_file", args: { path: `big${i}.txt` } }] }));
    const provider = new ScriptedMockProvider([...reads, () => ({ text: "All read." })], "mock-cw-v1");
    try {
      const { events } = await runEvents(provider, { settings: { contextBudgetTokens: 2_400 }, workspace: ws });
      const compacted = events.filter((e) => e.type === "context_compacted" || e.type === "context_rollover");
      expect(compacted.length).toBeGreaterThan(0);
      const v = view(events, "mock");
      expect(v).toMatchObject({ customBudget: 2_400, outputReserve: 600, inputLimit: 1_800, source: "mock_estimate", status: "answered" });
      // The last request is the compacted one: within the budget, smaller than before compaction.
      const before = Math.max(...compacted.map((e) => Number(e.payload.beforeTokens)));
      expect(v.estimate!).toBeLessThan(before);
      expect(v.estimate!).toBeLessThanOrEqual(1_800);
      expect(v.remaining).toBe(Math.max(0, 1_800 - v.inputUsed!));
    } finally {
      rmrf(ws);
    }
  });

  it("in flight: the local estimate, labelled; a request that got no answer says so", () => {
    const req: EventLike = { seq: 5, type: "model_request", payload: { purpose: "reply", requestId: "s1-step2-a1", step: 2, attempt: 1, modelId: "gemini-3.5-flash-lite", estimatedTokens: 4_321, inputLimit: 1_000_000, contextWindow: 1_048_576, outputReserve: 48_576 } };
    expect(view([req], "gemini", true)).toMatchObject({ status: "in_flight", source: "in_flight_estimate", inputUsed: 4_321, remaining: 995_679 });
    expect(view([req], "gemini", false)).toMatchObject({ status: "no_response", source: "no_response_estimate" });
  });

  it("team runs: the request and its answer are matched by role; summary calls are not the reply request", () => {
    const events: EventLike[] = [
      { seq: 1, type: "chat_summary_call", payload: { phase: "done", call: 1 } },
      { seq: 2, type: "model_request", payload: { role: "coder", requestId: "s1-step4-a1", step: 4, inputLimit: 100, estimatedTokens: 50 } },
      { seq: 3, type: "model_request", payload: { role: "reviewer", requestId: "s1-step1-a1", step: 1, inputLimit: 100, estimatedTokens: 40 } },
      { seq: 4, type: "model_response", payload: { role: "coder", requestId: "s1-step4-a1", usage: { inputTokens: 60, inputSource: "provider" } } },
    ];
    expect(view(events)).toMatchObject({ role: "reviewer", status: "no_response", inputUsed: 40, summaryCalls: 1 });
  });

  it("historical runs: shows what was recorded, marks the rest unavailable", () => {
    // A request from before this feature: no window, reserve, request id or count source.
    const old: EventLike[] = [
      { seq: 1, type: "model_request", payload: { step: 1, attempt: 1, modelId: "gpt-6.2-sol", estimatedTokens: 900, inputLimit: 380_000 } },
      { seq: 2, type: "model_response", payload: { step: 1, usage: { inputTokens: 1_234, outputTokens: 50 } } },
    ];
    expect(view(old, "openai")).toMatchObject({ inputUsed: 1_234, remaining: 378_766, contextWindow: null, outputReserve: null, requestId: null, source: "provider" });
    // Older still: nothing but the request.
    expect(view([{ seq: 1, type: "model_request", payload: { step: 1 } }], "openai")).toMatchObject({ inputUsed: null, inputLimit: null, remaining: null, source: "unavailable" });
    // A recorded zero from a live provider without a source can't be trusted as a real zero.
    expect(view([old[0], { seq: 2, type: "model_response", payload: { step: 1, usage: { inputTokens: 0, outputTokens: 0 } } }], "openai")).toMatchObject({ source: "provider_missing_estimate", inputUsed: 900 });
  });
});

describe("Context window through the app: one snapshot per turn, no provider calls to read it", () => {
  it("each turn keeps its own model's numbers across a model switch; GET /api/runs/:id calls no provider", async () => {
    const dataDir = tmpDir("hlab-cw-app-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    try {
      const first = enqueueRun(db, paths, { task: "Hi", source: { kind: "chat" }, modelId: "mock-chat-v1", dataPolicy: { allowedProviders: [] } });
      // Simulate the two turns' recorded calls (what the harness emits).
      const ev = (id: string, type: string, payload: Record<string, unknown>) => db.prepare("INSERT INTO events(run_id, seq, type, payload, created_at) VALUES (?, (SELECT COALESCE(MAX(seq),0)+1 FROM events WHERE run_id=?), ?, ?, ?)").run(id, id, type, JSON.stringify(payload), new Date().toISOString());
      ev(first.runId, "model_request", { purpose: "reply", requestId: "s1-step1-a1", step: 1, attempt: 1, modelId: "mock-chat-v1", estimatedTokens: 120, inputLimit: 196_000, contextWindow: 200_000, outputReserve: 4_000 });
      ev(first.runId, "model_response", { requestId: "s1-step1-a1", step: 1, attempt: 1, usage: { inputTokens: 118, outputTokens: 40, inputSource: "estimate" } });
      db.prepare("UPDATE runs SET status='succeeded', final_text='hello' WHERE id=?").run(first.runId);
      const second = sendFollowUp(db, paths, first.runId, "Again, on Gemini", "gemini-3.5-flash-lite");
      ev(second.runId, "model_request", { purpose: "reply", requestId: "s1-step1-a1", step: 1, attempt: 1, modelId: "gemini-3.5-flash-lite", estimatedTokens: 300, inputLimit: 983_040, contextWindow: 1_048_576, outputReserve: 65_536 });
      ev(second.runId, "model_response", { requestId: "s1-step1-a1", step: 1, attempt: 1, usage: { inputTokens: 310, outputTokens: 12, inputSource: "provider" } });
      db.prepare("UPDATE runs SET status='succeeded', final_text='ok' WHERE id=?").run(second.runId);

      let providerCalls = 0;
      const server = createApp(db, paths, new FakeSandbox(), undefined, { authFetch: (async () => { providerCalls++; throw new Error("no network in this test"); }) as typeof fetch }).listen(0, "127.0.0.1");
      await new Promise((r) => server.once("listening", r));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const get = async (id: string) => (await (await fetch(`${base}/api/runs/${id}`)).json()) as { events: EventLike[]; run: { provider: string; status: string } };
        const a = await get(first.runId);
        const b = await get(second.runId);
        expect(view(a.events, a.run.provider)).toMatchObject({ modelId: "mock-chat-v1", contextWindow: 200_000, inputUsed: 118, source: "mock_estimate" });
        expect(view(b.events, b.run.provider)).toMatchObject({ modelId: "gemini-3.5-flash-lite", contextWindow: 1_048_576, inputUsed: 310, remaining: 982_730, source: "provider" });
        expect(providerCalls).toBe(0);
      } finally {
        server.close();
      }
    } finally {
      db.close();
      rmrf(dataDir);
    }
  });
});

describe("Deleting a chat permanently", () => {
  it("removes every turn and its records and files, keeps other chats and the user's folders, unlinks comparison branches; refused while running", async () => {
    const dataDir = tmpDir("hlab-del-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const project = emptyProject();
    const server = createApp(db, paths, new FakeSandbox()).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const del = async (id: string) => {
      const res = await fetch(`${base}/api/chats/${id}`, { method: "DELETE" });
      return { status: res.status, body: await res.json() };
    };
    try {
      const done = (id: string, text = "ok") => db.prepare("UPDATE runs SET status='succeeded', final_text=? WHERE id=?").run(text, id);
      // Chat A: an Empty-folder project with three turns, a queued message, a summary, events, state, a checkpoint + comparison.
      const a1 = enqueueRun(db, paths, { task: "Start", source: project, modelId: "mock-explore-v1", dataPolicy: { allowedProviders: [] } });
      fs.writeFileSync(path.join(project.outputDir, "mine.txt"), "the user's file");
      done(a1.runId);
      const a2 = sendFollowUp(db, paths, a1.runId, "Second");
      done(a2.runId);
      const a3 = sendFollowUp(db, paths, a2.runId, "Third");
      db.prepare("INSERT INTO chat_queue(root_id, message, status, created_at) VALUES (?, 'later', 'failed', ?)").run(a1.runId, new Date().toISOString());
      db.prepare("INSERT INTO chat_summaries(root_id, summary, covered_turn_id, covered_turns, version, updated_at) VALUES (?, 's', ?, 1, 1, ?)").run(a1.runId, a1.runId, new Date().toISOString());
      db.prepare("INSERT INTO run_state(run_id, state, updated_at) VALUES (?, '{}', ?)").run(a2.runId, new Date().toISOString());
      db.prepare("INSERT INTO checkpoints(id, run_id, scope, step, session, label, file_count, manifest_hash, manifest, state, created_at) VALUES ('cp1', ?, 'main', 1, 1, 'x', 0, 'h', '{}', '{}', ?)").run(a2.runId, new Date().toISOString());
      db.prepare("INSERT INTO comparisons(id, source_run_id, checkpoint_id, mode, plan, confirmed_paid, created_at) VALUES ('cmp1', ?, 'cp1', 'models', '{}', 0, ?)").run(a2.runId, new Date().toISOString());
      const branch = enqueueRun(db, paths, { task: "Branch", source: { kind: "chat" }, modelId: "mock-chat-v1", dataPolicy: { allowedProviders: [] } });
      db.prepare("UPDATE runs SET comparison_id='cmp1', parent_run_id=?, checkpoint_id='cp1', status='succeeded' WHERE id=?").run(a2.runId, branch.runId);
      // Chat B: unrelated.
      const b1 = enqueueRun(db, paths, { task: "Other chat", source: { kind: "chat" }, modelId: "mock-chat-v1", dataPolicy: { allowedProviders: [] } });
      done(b1.runId);

      // A reply still running: refused, nothing removed.
      const refused = await del(a1.runId);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/still running/);
      expect(getRun(db, a3.runId)).toBeDefined();

      done(a3.runId);
      const dirs = [a1, a2, a3].map((r) => path.dirname(getRun(db, r.runId)!.workspace));
      const ok = await del(a2.runId); // any turn id deletes the whole chat
      expect(ok.status).toBe(200);
      expect(ok.body.deleted.sort()).toEqual([a1.runId, a2.runId, a3.runId].sort());
      for (const id of [a1.runId, a2.runId, a3.runId]) {
        expect(getRun(db, id)).toBeUndefined();
        expect(listEvents(db, id)).toHaveLength(0);
      }
      for (const t of ["chat_turns", "chat_queue", "chat_summaries", "run_state", "checkpoints", "comparisons"]) {
        expect((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n, t).toBe(0);
      }
      for (const d of dirs) expect(fs.existsSync(d)).toBe(false);
      // The user's folder and other chats are untouched; the branch stays, unlinked.
      expect(fs.readFileSync(path.join(project.outputDir, "mine.txt"), "utf8")).toBe("the user's file");
      expect(getRun(db, b1.runId)).toMatchObject({ status: "succeeded" });
      expect(getRun(db, branch.runId)).toMatchObject({ comparison_id: null, parent_run_id: null, checkpoint_id: null });
      expect((await (await fetch(`${base}/api/chats`)).json()).map((c: { id: string }) => c.id).sort()).toEqual([b1.runId, branch.runId].sort());
      expect((await del(a1.runId)).status).toBe(404);
    } finally {
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(path.dirname(project.outputDir));
    }
  });
});
