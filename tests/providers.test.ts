import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { appPaths } from "../src/config";
import type { LiveProvider } from "../src/core/disclosure";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb, type Db } from "../src/store/db";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { anthropicError, anthropicMessage, FakeHttp, oaiFunctionCall, oaiMessage, openaiResponse, type RecordedRequest } from "./fakeProviders";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 3 acceptance: the full app (API → router → queue → worker → gate →
// official SDK) runs against FAKE provider endpoints. Proves that only the
// selected provider receives the task, and that a pinned model is never
// silently swapped.

const MARKER = "UNIQUE-TASK-MARKER-7f3a";
const FAKE_KEYS = { OPENAI_API_KEY: "sk-oai-fake-key-123456", ANTHROPIC_API_KEY: "sk-ant-fake-key-654321" };
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const [k, v] of Object.entries(FAKE_KEYS)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** Anthropic fake: first call asks to list files, later calls finish. */
const anthropicAgent = (req: RecordedRequest) => {
  const last = req.body.messages.at(-1);
  const hasToolResult = Array.isArray(last.content) && last.content.some((b: any) => b.type === "tool_result");
  return hasToolResult
    ? anthropicMessage([{ type: "text", text: "Done (fake Claude)." }])
    : anthropicMessage([{ type: "tool_use", id: "toolu_1", name: "list_files", input: { path: "." } }]);
};
/** OpenAI fake: same behavior in Responses API format. */
const openaiAgent = (req: RecordedRequest) => {
  const done = req.body.input.some((i: any) => i.type === "function_call_output");
  return done ? openaiResponse([oaiMessage("Done (fake GPT).")]) : openaiResponse([oaiFunctionCall("call_1", "list_files", { path: "." })]);
};

interface Env {
  db: Db;
  http: Record<"openai" | "anthropic", FakeHttp>;
  api<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }>;
  worker: WorkerHandle;
  close(): Promise<void>;
}
const envs: Env[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) await e.close();
  vi.restoreAllMocks();
});

async function makeEnv(http: Record<"openai" | "anthropic", FakeHttp>): Promise<Env> {
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
  const dataDir = tmpDir("hlab-prov-");
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const sandbox = new FakeSandbox();
  const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker = startWorker({ db, sandbox, pollMs: 25, providerDeps: { fetchFor: (p) => http[p as "openai" | "anthropic"].fetch } });
  const env: Env = {
    db,
    http,
    worker,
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

const waitForStatus = (db: Db, id: string, want: string) =>
  waitFor(() => getRun(db, id)?.status === want, 20_000, `run ${id} → ${want} (is ${getRun(db, id)?.status})`);

const startRun = (env: Env, extra: Record<string, unknown> = {}) =>
  env.api("POST", "/api/runs", { task: `Fix the bug ${MARKER}`, source: { kind: "fixture", name: "hello-service" }, modelId: "auto", ...extra });

describe("only the selected provider receives the task (acceptance)", () => {
  it("Auto → cheapest standard model (Anthropic here): OpenAI receives nothing, every Anthropic request is gated and logged", async () => {
    const env = await makeEnv({ anthropic: new FakeHttp(anthropicAgent), openai: new FakeHttp(openaiAgent) });

    // The preview is local: no provider is contacted to choose.
    const preview = await env.api("POST", "/api/route/preview", { task: `Fix the bug ${MARKER}`, source: { kind: "fixture", name: "hello-service" }, modelId: "auto" });
    // Milestone 15: a project bug fix scores "standard"; Sonnet and gpt-6.2-sol cost the same, the id breaks the tie.
    expect(preview.body.route).toMatchObject({ modelId: "claude-sonnet-5-5", basis: "tier", tier: "standard" });
    expect(env.http.anthropic.requests.length + env.http.openai.requests.length).toBe(0);

    const { body } = await startRun(env);
    await waitForStatus(env.db, body.runId, "succeeded");

    expect(env.http.openai.requests).toHaveLength(0);
    expect(env.http.anthropic.requests).toHaveLength(2);
    expect(env.http.anthropic.bodiesContaining(MARKER)).toBe(2);
    for (const r of env.http.anthropic.requests) expect(r.body.model).toBe("claude-sonnet-5-5"); // same model for every call
    for (const key of Object.values(FAKE_KEYS)) {
      expect(env.http.anthropic.bodiesContaining(key)).toBe(0); // credentials never in bodies
    }

    const run = getRun(env.db, body.runId)!;
    expect(run.model_id).toBe("claude-sonnet-5-5");
    expect(run.model_calls).toBe(2);
    expect(run.input_tokens).toBe(2000);
    expect(run.output_tokens).toBe(200);
    expect(run.cost_usd).toBeCloseTo((2000 * 2 + 200 * 10) / 1e6, 8);
    const route = JSON.parse(run.route!);
    expect(route.explanation).toMatch(/Cheapest eligible standard model for you: claude-sonnet-5-5/);

    const events = listEvents(env.db, body.runId);
    const transmissions = events.filter((e) => e.type === "provider_transmission");
    expect(transmissions.map((e) => [e.payload.provider, e.payload.kind])).toEqual([
      ["anthropic", "completion"],
      ["anthropic", "completion"],
    ]);
    expect(events.find((e) => e.type === "route_decided")?.payload.note).toMatch(/not sent to any provider to choose/);
  });

  it("data policy 'OpenAI only' → Anthropic receives nothing", async () => {
    const env = await makeEnv({ anthropic: new FakeHttp(anthropicAgent), openai: new FakeHttp(openaiAgent) });
    const { body } = await startRun(env, { dataPolicy: { allowedProviders: ["openai"] } });
    expect(body.route.modelId).toBe("gpt-6.2-sol"); // standard tier, OpenAI only
    await waitForStatus(env.db, body.runId, "succeeded");
    expect(env.http.anthropic.requests).toHaveLength(0);
    expect(env.http.openai.requests).toHaveLength(2);
    expect(env.http.openai.bodiesContaining(MARKER)).toBe(2);
    expect(getRun(env.db, body.runId)!.final_text).toBe("Done (fake GPT).");
  });

  it("retries go through the gate too, and each attempt is visible", async () => {
    const anthropic = new FakeHttp(anthropicAgent).reply(anthropicError(529, "overloaded_error"));
    const env = await makeEnv({ anthropic, openai: new FakeHttp(openaiAgent) });
    const { body } = await startRun(env, { modelId: "claude-opus-5-5" });
    await waitForStatus(env.db, body.runId, "succeeded");
    const types = listEvents(env.db, body.runId).map((e) => e.type);
    expect(types.filter((t) => t === "provider_transmission")).toHaveLength(3);
    expect(types).toContain("model_retry");
    expect(getRun(env.db, body.runId)!.model_calls).toBe(3);
    expect(env.http.openai.requests).toHaveLength(0);
  });

  it("a policy change after submission is enforced by the gate before anything is sent", async () => {
    const env = await makeEnv({ anthropic: new FakeHttp(anthropicAgent), openai: new FakeHttp(openaiAgent) });
    await env.worker.stop(); // keep the run queued while we change its policy
    const { body } = await startRun(env, { modelId: "claude-opus-5-5" });
    env.db.prepare(`UPDATE runs SET data_policy=? WHERE id=?`).run(JSON.stringify({ allowedProviders: ["openai"] }), body.runId);
    env.worker = startWorker({ db: env.db, sandbox: new FakeSandbox(), pollMs: 25, providerDeps: { fetchFor: (p) => env.http[p as "openai" | "anthropic"].fetch } });
    await waitForStatus(env.db, body.runId, "paused");
    expect(env.http.anthropic.requests).toHaveLength(0);
    expect(getRun(env.db, body.runId)!.paused_reason).toMatch(/data-sharing policy does not allow sending data to anthropic/);
  });
});

describe("pinned model becomes unavailable (acceptance)", () => {
  it("checkpoints and pauses; Retry resumes on the SAME model", async () => {
    const anthropic = new FakeHttp(anthropicAgent);
    anthropic.reply(anthropicMessage([{ type: "tool_use", id: "toolu_1", name: "list_files", input: { path: "." } }]), anthropicError(404, "not_found_error"));
    const env = await makeEnv({ anthropic, openai: new FakeHttp(openaiAgent) });
    const { body } = await startRun(env, { modelId: "claude-opus-5-5" });
    await waitForStatus(env.db, body.runId, "paused");
    const paused = getRun(env.db, body.runId)!;
    expect(paused.paused_reason).toMatch(/404/);
    expect(paused.finished_at).toBeNull();
    expect(env.http.openai.requests).toHaveLength(0); // no silent fallback

    expect((await env.api("POST", `/api/runs/${body.runId}/retry`)).status).toBe(200);
    await waitForStatus(env.db, body.runId, "succeeded");
    const types = listEvents(env.db, body.runId).map((e) => e.type);
    expect(types).toContain("model_unavailable");
    expect(types).toContain("retry_requested");
    expect(types).toContain("run_resumed");
    expect(env.http.anthropic.requests).toHaveLength(3);
    expect(env.http.openai.requests).toHaveLength(0);
  });

  it("switching to another model requires explicit approval and is recorded", async () => {
    const anthropic = new FakeHttp(() => anthropicError(401, "authentication_error"));
    const env = await makeEnv({ anthropic, openai: new FakeHttp(openaiAgent) });
    const { body } = await startRun(env, { modelId: "claude-opus-5-5" });
    await waitForStatus(env.db, body.runId, "paused");

    const refused = await env.api("POST", `/api/runs/${body.runId}/switch-model`, { modelId: "gpt-6.2-sol" });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/explicit approval/);
    expect(getRun(env.db, body.runId)!.status).toBe("paused");

    const ok = await env.api("POST", `/api/runs/${body.runId}/switch-model`, { modelId: "gpt-6.2-sol", approved: true });
    expect(ok.status).toBe(200);
    await waitForStatus(env.db, body.runId, "succeeded");

    const run = getRun(env.db, body.runId)!;
    expect(run.model_id).toBe("gpt-6.2-sol");
    expect(JSON.parse(run.route!).explanation).toMatch(/with your explicit approval/);
    const sw = listEvents(env.db, body.runId).find((e) => e.type === "model_switch_approved");
    expect(sw?.payload).toMatchObject({ from: "claude-opus-5-5", to: "gpt-6.2-sol", approvedBy: "user" });
    expect(env.http.anthropic.requests).toHaveLength(1); // only the failed attempt
    expect(env.http.openai.bodiesContaining(MARKER)).toBe(2);
  });
});
