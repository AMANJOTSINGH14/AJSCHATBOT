import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { appPaths, type AppPaths } from "../src/config";
import type { LiveProvider } from "../src/core/disclosure";
import { createApp } from "../src/server/app";
import { maybeAutoEscalate } from "../src/server/routeService";
import { getRun, listEvents, openDb, type Db } from "../src/store/db";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { anthropicError, anthropicMessage, FakeHttp, oaiMessage, openaiResponse, type RecordedRequest } from "./fakeProviders";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 15 acceptance: the real app + worker against FAKE provider endpoints.
// Chat on Auto (per-turn routing with stickiness), the tie-breaker call, health failover with
// the circuit breaker and call timeouts, "Retry with a stronger model", the automatic retry,
// cache-priced usage, and the settings API. No network, $0.

const KEYS = { OPENAI_API_KEY: "sk-oai-m15-fake-1234", ANTHROPIC_API_KEY: "sk-ant-m15-fake-4321", GROQ_API_KEY: "gsk_m15_fake_5678", GEMINI_API_KEY: "" };
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(KEYS)) {
    saved[k] = process.env[k];
    if (v) process.env[k] = v;
    else delete process.env[k];
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

type Mode = "ok" | "529" | "hang" | "max_tokens" | "refusal";
interface Behavior {
  /** Per Anthropic model id ("*" = every model). */
  anthropic: Record<string, Mode>;
  groqVerdict: string;
  anthropicUsage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

// The tie-breaker prompt: in `messages` (OpenAI-compatible) or in `system` (Anthropic).
const isTieBreak = (body: any) => JSON.stringify([body.messages, body.system, body.input, body.instructions]).includes("decide how demanding a request");

interface Env {
  db: Db;
  paths: AppPaths;
  http: Record<"openai" | "anthropic" | "groq", FakeHttp>;
  behavior: Behavior;
  api<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }>;
  close(): Promise<void>;
}
const envs: Env[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) await e.close();
});

async function makeEnv(opts: { callTimeoutMs?: number } = {}): Promise<Env> {
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
  const behavior: Behavior = { anthropic: {}, groqVerdict: "heavy" };
  const modeFor = (model: string): Mode => behavior.anthropic[model] ?? behavior.anthropic["*"] ?? "ok";
  const http = {
    anthropic: new FakeHttp((req: RecordedRequest) => {
      const model = req.body.model;
      const mode = modeFor(model);
      if (mode === "529") return anthropicError(529, "overloaded_error");
      if (mode === "max_tokens") return anthropicMessage([{ type: "text", text: "partial…" }], { stop: "max_tokens", model });
      if (mode === "refusal") return anthropicMessage([], { stop: "refusal", model });
      const reply = anthropicMessage([{ type: "text", text: isTieBreak(req.body) ? "heavy" : `Answer from ${model}` }], { model });
      if (behavior.anthropicUsage) (reply.json as any).usage = behavior.anthropicUsage;
      return reply;
    }),
    openai: new FakeHttp((req) => {
      const r = openaiResponse([oaiMessage(`Answer from ${req.body.model}`)]);
      (r.json as any).model = req.body.model;
      return r;
    }),
    groq: new FakeHttp((req) => ({
      json: {
        id: "c",
        object: "chat.completion",
        created: 0,
        model: req.body.model,
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: isTieBreak(req.body) ? behavior.groqVerdict : `Answer from ${req.body.model}` } }],
        usage: { prompt_tokens: 120, completion_tokens: 1, total_tokens: 121 },
      },
    })),
  };
  // A provider that never answers (until the call is aborted): for the call-timeout test.
  const hanging = (inner: typeof fetch): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (modeFor(body.model) !== "hang") return inner(input, init);
    http.anthropic.requests.push({ url: String(input), method: "POST", body, rawBody: String(init?.body ?? "") });
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  }) as typeof fetch;

  const dataDir = tmpDir("hlab-m15-");
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const sandbox = new FakeSandbox();
  const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker: WorkerHandle = startWorker({
    db,
    sandbox,
    pollMs: 20,
    dataDir,
    callTimeoutMs: opts.callTimeoutMs,
    providerDeps: { fetchFor: (p: LiveProvider) => (p === "anthropic" ? hanging(http.anthropic.fetch) : http[p as "openai" | "groq"].fetch) },
  });
  const env: Env = {
    db,
    paths,
    http,
    behavior,
    async api(method, url, body) {
      const res = await fetch(base + url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    },
    async close() {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    },
  };
  envs.push(env);
  return env;
}

const TERMINAL = ["succeeded", "failed", "paused", "checks_failed", "cancelled", "budget_exceeded"];
const settle = (env: Env, id: string) => waitFor(() => TERMINAL.includes(getRun(env.db, id)?.status ?? "") && getRun(env.db, id)!, 20_000, `run ${id} to settle (is ${getRun(env.db, id)?.status})`);
const route = (env: Env, id: string) => JSON.parse(getRun(env.db, id)!.route!);
const types = (env: Env, id: string) => listEvents(env.db, id).map((e) => e.type);
const outcome = (env: Env, id: string) => env.db.prepare(`SELECT * FROM route_outcomes WHERE run_id=?`).get(id) as any;
const lastModel = (h: FakeHttp) => h.requests.at(-1)?.body.model;
const ANTHROPIC_ONLY = { allowedProviders: ["anthropic"] };
const HARD = "The payment worker crashes:\n    at send (src/a.js:4:2)\nfix the race condition and the deadlock";

describe("chat on Auto: each message is routed, sticky for the prompt cache", () => {
  it("light → heavy (moves up) → light while warm (stays) → light after idle (moves down) → manual → Auto again", async () => {
    const env = await makeEnv();
    const send = async (prev: string, message: string, modelId?: string) => {
      const r = await env.api("POST", `/api/runs/${prev}/messages`, { message, ...(modelId ? { modelId } : {}) });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      await settle(env, r.body.runId);
      return r.body as { runId: string; modelId: string; switched: boolean };
    };

    const first = await env.api("POST", "/api/runs", { task: "hi there, thanks!", source: { kind: "chat" }, modelId: "auto", dataPolicy: ANTHROPIC_ONLY });
    expect(first.body.route).toMatchObject({ mode: "auto", tier: "light", modelId: "claude-haiku-5-5", basis: "tier" });
    const t1 = first.body.runId;
    expect((await settle(env, t1)).status).toBe("succeeded");
    expect(lastModel(env.http.anthropic)).toBe("claude-haiku-5-5");

    const t2 = await send(t1, HARD);
    expect(t2).toMatchObject({ modelId: "claude-opus-5-5", switched: true });
    expect(route(env, t2.runId)).toMatchObject({ mode: "auto", tier: "heavy", sticky: { action: "moved_up", from: "claude-haiku-5-5" } });
    expect(listEvents(env.db, t2.runId).find((e) => e.type === "model_switched_in_chat")!.payload).toMatchObject({ from: "claude-haiku-5-5", to: "claude-opus-5-5", auto: true });
    expect(lastModel(env.http.anthropic)).toBe("claude-opus-5-5");
    expect(getRun(env.db, t2.runId)!.final_text).toBe("Answer from claude-opus-5-5");

    const t3 = await send(t2.runId, "thanks!");
    expect(t3).toMatchObject({ modelId: "claude-opus-5-5", switched: false });
    expect(route(env, t3.runId)).toMatchObject({ basis: "sticky", tier: "heavy", sticky: { action: "stayed" } });

    // 10 minutes without a message: the cache has gone cold, so the chat may move down.
    env.db.prepare(`UPDATE runs SET finished_at=? WHERE id=?`).run(new Date(Date.now() - 10 * 60_000).toISOString(), t3.runId);
    const t4 = await send(t3.runId, "thanks again!");
    expect(t4).toMatchObject({ modelId: "claude-haiku-5-5", switched: true });
    expect(route(env, t4.runId).sticky).toMatchObject({ action: "moved_down" });

    // Choosing a model is manual from then on, and recorded as "the user overrode Auto".
    const t5 = await send(t4.runId, "explain more", "claude-sonnet-5-5");
    expect(route(env, t5.runId).mode).toBe("manual");
    expect(outcome(env, t4.runId).user_switched_next).toBe(1);
    const t6 = await send(t5.runId, "and another thing");
    expect(t6.modelId).toBe("claude-sonnet-5-5");
    expect(route(env, t6.runId).mode).toBe("manual");
    // "Auto" again turns it back on (sticky: same chat, warm cache → stays on Sonnet for a light message).
    const t7 = await send(t6.runId, "ok thanks", "auto");
    expect(route(env, t7.runId)).toMatchObject({ mode: "auto", modelId: "claude-sonnet-5-5", sticky: { action: "stayed" } });

    // Every turn is in the outcome log; the turn list carries what the routing badge shows.
    const log = (await env.api("GET", "/api/routing/log")).body;
    expect(log.rows).toHaveLength(7);
    expect(log.rows.every((r: any) => r.status === "succeeded")).toBe(true);
    const detail = (await env.api("GET", `/api/runs/${t7.runId}`)).body;
    expect(detail.turns).toHaveLength(7);
    expect(JSON.parse(detail.turns[1].route)).toMatchObject({ tier: "heavy" });
    expect(detail.turns[1]).toMatchObject({ model_id: "claude-opus-5-5", input_tokens: 1000, output_tokens: 100 });
    // Only Anthropic was allowed: nothing went anywhere else.
    expect(env.http.openai.requests.length + env.http.groq.requests.length).toBe(0);
  });

  it("cached input is stored per turn and priced at the cache rate", async () => {
    const env = await makeEnv();
    env.behavior.anthropicUsage = { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 1600, cache_creation_input_tokens: 200 };
    const r = await env.api("POST", "/api/runs", { task: "hi there", source: { kind: "chat" }, modelId: "auto", dataPolicy: ANTHROPIC_ONLY });
    const run = await settle(env, r.body.runId);
    expect(run).toMatchObject({ model_id: "claude-haiku-5-5", input_tokens: 2000, cached_tokens: 1600 });
    // Haiku: input 0.1, cache read 0.01, cache write 0.125, output 0.5 (per 1M).
    expect(run.cost_usd).toBeCloseTo((200 * 0.1 + 1600 * 0.01 + 200 * 0.125 + 100 * 0.5) / 1e6, 12);
    expect(outcome(env, run.id).cached_tokens).toBe(1600);
  });
});

describe("tie-breaker: a small model judges only what the rules can't", () => {
  it("unclear message → one call to the first allowed small model → re-routed before the turn starts", async () => {
    const env = await makeEnv();
    const policy = { allowedProviders: ["anthropic", "groq"] };
    const task = "Tell me about the Roman empire";
    const preview = await env.api("POST", "/api/route/preview", { task, source: { kind: "chat" }, modelId: "auto", dataPolicy: policy });
    expect(preview.body.route.tieBreak).toEqual({ state: "pending", provisionalTier: "standard" });
    expect(env.http.groq.requests.length + env.http.anthropic.requests.length).toBe(0); // the preview calls nobody

    const r = await env.api("POST", "/api/runs", { task, source: { kind: "chat" }, modelId: "auto", dataPolicy: policy });
    expect(r.body.route.modelId).toBe("openai/gpt-oss-120b"); // provisional: cheapest standard model (Groq)
    const run = await settle(env, r.body.runId);
    expect(env.http.groq.requests).toHaveLength(1);
    const tb = env.http.groq.requests[0].body;
    expect(tb.model).toBe("openai/gpt-oss-20b");
    expect(JSON.stringify(tb.messages)).toContain("Roman empire");
    expect(tb.tools).toBeUndefined();
    // Judged heavy → the run moved to Opus before anything else was sent.
    expect(run).toMatchObject({ status: "succeeded", model_id: "claude-opus-5-5", final_text: "Answer from claude-opus-5-5", model_calls: 2 });
    expect(env.http.anthropic.requests.map((q) => q.body.model)).toEqual(["claude-opus-5-5"]);
    expect(listEvents(env.db, run.id).find((e) => e.type === "route_tiebreak")!.payload).toMatchObject({ modelId: "openai/gpt-oss-20b", verdict: "heavy", previous: "openai/gpt-oss-120b", chosen: "claude-opus-5-5", changed: true });
    expect(route(env, run.id)).toMatchObject({ tier: "heavy", tieBreak: { state: "done", tier: "heavy", modelId: "openai/gpt-oss-20b" } });
    // The tie-breaker's tokens and cost are part of the turn.
    expect(run.input_tokens).toBe(1000 + 120);
    expect(run.cost_usd).toBeCloseTo((1000 * 4 + 100 * 20 + 120 * 0.17 + 1 * 0.36) / 1e6, 10);
    expect(outcome(env, run.id)).toMatchObject({ tier: "heavy", model_id: "claude-opus-5-5" });

    // A clear message: no tie-breaker call.
    const clear = await env.api("POST", "/api/runs", { task: "hi!", source: { kind: "chat" }, modelId: "auto", dataPolicy: policy });
    await settle(env, clear.body.runId);
    const tieBreaks = [...env.http.groq.requests, ...env.http.anthropic.requests].filter((q) => isTieBreak(q.body));
    expect(tieBreaks).toHaveLength(1);
  });

  it("respects the data-sharing policy (Anthropic only → Haiku judges, Groq gets nothing) and can be turned off", async () => {
    const env = await makeEnv();
    const r = await env.api("POST", "/api/runs", { task: "Tell me about the Roman empire", source: { kind: "chat" }, modelId: "auto", dataPolicy: ANTHROPIC_ONLY });
    const run = await settle(env, r.body.runId);
    expect(env.http.groq.requests).toHaveLength(0);
    const judged = env.http.anthropic.requests.find((q) => isTieBreak(q.body))!;
    expect(judged.body.model).toBe("claude-haiku-5-5");
    expect(run.model_id).toBe("claude-opus-5-5"); // the fake Haiku answers "heavy"

    expect((await env.api("POST", "/api/settings/routing", { tieBreaker: false })).status).toBe(200);
    const before = env.http.anthropic.requests.length;
    const off = await env.api("POST", "/api/runs", { task: "Tell me about the Roman empire", source: { kind: "chat" }, modelId: "auto", dataPolicy: ANTHROPIC_ONLY });
    expect(off.body.route.tieBreak).toBeUndefined();
    await settle(env, off.body.runId);
    expect(env.http.anthropic.requests.slice(before).some((q) => isTieBreak(q.body))).toBe(false);
  });

  it("nothing usable to judge with → skipped with a reason, the provisional choice stands", async () => {
    const env = await makeEnv();
    const r = await env.api("POST", "/api/runs", { task: "Tell me about the Roman empire", source: { kind: "chat" }, modelId: "auto", dataPolicy: { allowedProviders: ["openai"] } });
    // gpt-5.4-mini is the only allowed tie-breaker model; the OpenAI fake answers "Answer from …", not a tier word.
    const run = await settle(env, r.body.runId);
    expect(run).toMatchObject({ status: "succeeded", model_id: "gpt-6.2-sol" }); // provisional standard kept
    expect(env.http.openai.requests[0].body.model).toBe("gpt-5.4-mini");
    expect(JSON.stringify(env.http.openai.requests[0].body)).toContain("decide how demanding a request");
    const ev = listEvents(env.db, run.id).find((e) => e.type === "route_tiebreak" || e.type === "route_tiebreak_skipped")!;
    expect(ev.type).toBe("route_tiebreak_skipped");
    expect(ev.payload.note).toMatch(/gpt-5\.4-mini gave no usable answer/);
    expect(route(env, run.id).tieBreak.state).toBe("skipped");
    expect(run.model_calls).toBe(2); // the tie-breaker call still counts
  });
});

describe("health failover (Auto only) and the circuit breaker", () => {
  it("Opus overloaded (529 ×3) → paused → continues on its pair gpt-6.2-astra from the checkpoint; breaker opens; next Auto skips Opus", async () => {
    const env = await makeEnv();
    env.behavior.anthropic["claude-opus-5-5"] = "529";
    const policy = { allowedProviders: ["anthropic", "openai"] };
    const r = await env.api("POST", "/api/runs", { task: "think hard: design the architecture for our payment service", source: { kind: "chat" }, modelId: "auto", dataPolicy: policy });
    expect(r.body.route).toMatchObject({ tier: "heavy", modelId: "claude-opus-5-5" });
    const run = await waitFor(() => getRun(env.db, r.body.runId)!.status === "succeeded" && getRun(env.db, r.body.runId)!, 20_000, "failover to succeed");
    expect(run).toMatchObject({ model_id: "gpt-6.2-astra", final_text: "Answer from gpt-6.2-astra" });
    expect(env.http.anthropic.requests.map((q) => q.body.model)).toEqual(["claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5"]);
    expect(env.http.openai.requests.map((q) => q.body.model)).toEqual(["gpt-6.2-astra"]);
    const t = types(env, run.id);
    expect(t.filter((x) => x === "model_retry")).toHaveLength(2);
    expect(t).toEqual(expect.arrayContaining(["model_unavailable", "model_failover", "circuit_opened"]));
    expect(listEvents(env.db, run.id).find((e) => e.type === "model_failover")!.payload).toMatchObject({ from: "claude-opus-5-5", to: "gpt-6.2-astra" });
    expect(route(env, run.id).failovers).toEqual([expect.objectContaining({ from: "claude-opus-5-5", to: "gpt-6.2-astra" })]);
    expect(outcome(env, run.id)).toMatchObject({ failover_to: "gpt-6.2-astra", status: "succeeded" });

    // Breaker open: Auto skips Opus for a while and says why.
    const preview = await env.api("POST", "/api/route/preview", { task: "think hard about caching", source: { kind: "chat" }, modelId: "auto", dataPolicy: policy });
    expect(preview.body.route.modelId).toBe("gpt-6.2-astra");
    expect(preview.body.route.candidates.find((c: any) => c.modelId === "claude-opus-5-5").excluded.join(" ")).toMatch(/temporarily skipped: 3 failed calls in a row/);
    const health = (await env.api("GET", "/api/routing/log")).body.health;
    expect(health.find((h: any) => h.model_id === "claude-opus-5-5").consecutive_failures).toBe(3);
  });

  it("never for a model you chose yourself, never when turned off, never outside the data-sharing policy", async () => {
    const env = await makeEnv();
    env.behavior.anthropic["*"] = "529";
    const manual = await env.api("POST", "/api/runs", { task: "think hard: plan it", source: { kind: "chat" }, modelId: "claude-opus-5-5", dataPolicy: { allowedProviders: ["anthropic", "openai"] } });
    expect((await settle(env, manual.body.runId)).status).toBe("paused");
    expect(types(env, manual.body.runId)).not.toContain("model_failover");

    env.db.prepare(`DELETE FROM model_health`).run();
    await env.api("POST", "/api/settings/routing", { failover: false });
    const off = await env.api("POST", "/api/runs", { task: "think hard: plan it", source: { kind: "chat" }, modelId: "auto", dataPolicy: { allowedProviders: ["anthropic", "openai"] } });
    expect((await settle(env, off.body.runId)).status).toBe("paused");
    expect(types(env, off.body.runId)).not.toContain("model_failover");

    env.db.prepare(`DELETE FROM model_health`).run();
    await env.api("POST", "/api/settings/routing", { failover: true });
    const only = await env.api("POST", "/api/runs", { task: "think hard: plan it", source: { kind: "chat" }, modelId: "auto", dataPolicy: ANTHROPIC_ONLY });
    expect((await settle(env, only.body.runId)).status).toBe("paused");
    expect(types(env, only.body.runId)).toContain("failover_unavailable");
    expect(env.http.openai.requests).toHaveLength(0);
  });

  it("a call that takes longer than the timeout counts as a failure → same failover path", async () => {
    const env = await makeEnv({ callTimeoutMs: 150 });
    env.behavior.anthropic["claude-opus-5-5"] = "hang";
    const r = await env.api("POST", "/api/runs", { task: "think hard: design it", source: { kind: "chat" }, modelId: "auto", dataPolicy: { allowedProviders: ["anthropic", "openai"] } });
    const run = await waitFor(() => getRun(env.db, r.body.runId)!.status === "succeeded" && getRun(env.db, r.body.runId)!, 20_000, "timeout failover");
    expect(run.model_id).toBe("gpt-6.2-astra");
    const retry = listEvents(env.db, run.id).find((e) => e.type === "model_retry")!;
    expect(String(retry.payload.error)).toMatch(/did not answer within 0 s|did not answer within/);
    expect(types(env, run.id)).toContain("model_failover");
  });
});

describe("Retry with a stronger model", () => {
  it("output limit on a light model → one click → a new turn on the cheapest standard model; once per turn", async () => {
    const env = await makeEnv();
    env.behavior.anthropic["claude-haiku-5-5"] = "max_tokens";
    const r = await env.api("POST", "/api/runs", { task: "hi, what is a closure?", source: { kind: "chat" }, modelId: "auto", dataPolicy: ANTHROPIC_ONLY });
    const failed = await settle(env, r.body.runId);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/output limit/);

    const offer = (await env.api("GET", `/api/runs/${failed.id}/escalation`)).body;
    expect(offer).toMatchObject({ available: true, trigger: "output_limit", to: "claude-sonnet-5-5", toTier: "standard" });
    expect(offer.maxFirstCallUsd).toBeGreaterThan(0);
    expect((await env.api("POST", `/api/runs/${failed.id}/escalate`, {})).status).toBe(400); // needs explicit approval

    const esc = await env.api("POST", `/api/runs/${failed.id}/escalate`, { approved: true });
    expect(esc.body).toMatchObject({ modelId: "claude-sonnet-5-5", resumed: false });
    const next = await settle(env, esc.body.runId);
    expect(next).toMatchObject({ status: "succeeded", final_text: "Answer from claude-sonnet-5-5" });
    expect(env.db.prepare(`SELECT message FROM chat_turns WHERE run_id=?`).get(next.id)).toEqual({ message: "hi, what is a closure?" });
    expect(route(env, next.id)).toMatchObject({ mode: "auto", basis: "escalation", tier: "standard", escalatedFrom: { runId: failed.id, auto: false } });
    expect(types(env, failed.id)).toContain("escalated");
    expect(outcome(env, failed.id)).toMatchObject({ escalated_to: "claude-sonnet-5-5", user_switched_next: 0 });
    expect((await env.api("GET", `/api/runs/${failed.id}/escalation`)).body.available).toBe(false); // a later message exists
  });

  it("refusal (paused) → the same run continues from its checkpoint on the stronger model", async () => {
    const env = await makeEnv();
    env.behavior.anthropic["claude-haiku-5-5"] = "refusal";
    const r = await env.api("POST", "/api/runs", { task: "hi there", source: { kind: "chat" }, modelId: "auto", dataPolicy: ANTHROPIC_ONLY });
    const paused = await settle(env, r.body.runId);
    expect(paused).toMatchObject({ status: "paused", pause_kind: "refused" });
    const offer = (await env.api("GET", `/api/runs/${paused.id}/escalation`)).body;
    expect(offer).toMatchObject({ available: true, trigger: "refused", to: "claude-sonnet-5-5" });
    const esc = await env.api("POST", `/api/runs/${paused.id}/escalate`, { approved: true });
    expect(esc.body).toMatchObject({ runId: paused.id, resumed: true });
    const done = await waitFor(() => getRun(env.db, paused.id)!.status === "succeeded" && getRun(env.db, paused.id)!, 20_000, "resumed");
    expect(done.model_id).toBe("claude-sonnet-5-5");
    expect(types(env, paused.id)).toEqual(expect.arrayContaining(["model_switch_approved", "escalated"]));
  });

  it("automatic retry (opt-in): failed checks → once, within the limit; off by default; never twice", async () => {
    const env = await makeEnv();
    const r = await env.api("POST", "/api/runs", { task: "hi there", source: { kind: "chat" }, modelId: "auto", dataPolicy: ANTHROPIC_ONLY });
    await settle(env, r.body.runId);
    // Pretend the turn's checks failed (checks need a real sandbox; the trigger logic is what's tested here).
    env.db.prepare(`UPDATE runs SET status='checks_failed' WHERE id=?`).run(r.body.runId);
    expect(maybeAutoEscalate(env.db, env.paths, r.body.runId)).toMatchObject({ reason: "automatic retry is off" });

    await env.api("POST", "/api/settings/routing", { autoRetryOnce: true, maxExtraUsd: 0.0001 });
    expect(maybeAutoEscalate(env.db, env.paths, r.body.runId).reason).toBe("over the automatic-retry limit");
    expect(types(env, r.body.runId)).toContain("auto_retry_skipped");

    await env.api("POST", "/api/settings/routing", { maxExtraUsd: 1 });
    const auto = maybeAutoEscalate(env.db, env.paths, r.body.runId);
    expect(auto.runId).toBeDefined();
    const next = await settle(env, auto.runId!);
    expect(next).toMatchObject({ status: "succeeded", model_id: "claude-sonnet-5-5" });
    expect(route(env, next.id).escalatedFrom).toMatchObject({ runId: r.body.runId, auto: true });
    env.db.prepare(`UPDATE runs SET status='checks_failed' WHERE id=?`).run(next.id);
    expect(maybeAutoEscalate(env.db, env.paths, next.id).reason).toMatch(/already was a retry/);
  });
});

describe("settings API", () => {
  it("validates and stores the Auto choices; /api/config and new runs use them", async () => {
    const env = await makeEnv();
    expect((await env.api("GET", "/api/settings/routing")).body.effective).toMatchObject({ preference: "balanced", tieBreaker: true, failover: true, autoRetryOnce: false });
    expect((await env.api("POST", "/api/settings/routing", { preference: "turbo" })).status).toBe(400);
    expect((await env.api("POST", "/api/settings/routing", { failover: "yes" })).status).toBe(400);
    expect((await env.api("POST", "/api/settings/routing", { maxExtraUsd: -1 })).status).toBe(400);
    expect((await env.api("POST", "/api/settings/routing", { preference: "best" })).status).toBe(200);
    expect((await env.api("GET", "/api/config")).body.routing.preference).toBe("best");
    const p = await env.api("POST", "/api/route/preview", { task: "Fix the bug in checkout", source: { kind: "fixture", name: "hello-service" }, modelId: "auto", dataPolicy: ANTHROPIC_ONLY });
    expect(p.body.route).toMatchObject({ preference: "best", tier: "heavy", modelId: "claude-opus-5-5" });
    const cards = (await env.api("GET", "/api/config")).body.models.filter((m: any) => !m.scripted);
    expect(cards.every((m: any) => m.card?.tier && m.card.whenToUse && m.pricing.cacheReadPerMTok !== undefined)).toBe(true);
  });
});
