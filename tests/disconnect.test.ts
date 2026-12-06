import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { ConnectionStore } from "../src/connections/store";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Sign out / remove a key: the credential is deleted at once and never sent again, also by a reply
// that is already running (it pauses and can be resumed with another connection). Fake Groq HTTP.

const KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of KEYS) (saved[k] = process.env[k]), delete process.env[k];
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

const MODEL = "openai/gpt-oss-20b";

it("removing a key mid-reply: no request uses it afterwards, the reply pauses, and resumes with a new key", async () => {
  const dataDir = tmpDir("hlab-disconnect-");
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const store = new ConnectionStore(db, dataDir);
  const first = store.saveKey("groq", "gsk_first_key_to_remove_1");
  // Fake Groq: records which key each request carried; holds the 2nd agent call until released.
  const seen: string[] = [];
  let release!: () => void;
  let reached!: () => void;
  const atSecond = new Promise<void>((r) => (reached = r));
  const go = new Promise<void>((r) => (release = r));
  let n = 0;
  const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    seen.push(auth.replace(/^Bearer\s+/i, ""));
    const body = JSON.parse(String(init?.body));
    const tools = body.messages.filter((m: { role: string }) => m.role === "tool").length;
    const msg = tools === 0
      ? { role: "assistant", content: null, tool_calls: [{ id: `call_${++n}`, type: "function", function: { name: "list_files", arguments: JSON.stringify({ path: "." }) } }] }
      : { role: "assistant", content: "Done." };
    return new Response(JSON.stringify({ id: `c${++n}`, object: "chat.completion", created: 0, model: MODEL, choices: [{ index: 0, finish_reason: tools === 0 ? "tool_calls" : "stop", message: msg }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const sandbox = new FakeSandbox();
  // The worker's tool step is where we remove the key: the first call has been answered, the next one hasn't started.
  const worker = startWorker({
    db,
    sandbox,
    pollMs: 20,
    dataDir,
    providerDeps: {
      fetchFor: () => (async (u: RequestInfo | URL, i?: RequestInit) => {
        const res = await fetchFn(u, i);
        if (seen.length === 1) {
          reached();
          await go;
        }
        return res;
      }) as typeof fetch,
    },
  });
  const server: Server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const started = await call("POST", "/api/runs", { task: "List the files.", source: { kind: "fixture", name: "hello-service" }, modelId: MODEL, settings: { orchestration: "direct" }, dataPolicy: { allowedProviders: ["groq"] } });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const runId = started.body.runId;
    await atSecond; // the reply is running and has used the key once
    const removed = await call("DELETE", `/api/connections/${first.id}`);
    expect(removed).toMatchObject({ status: 200, body: { ok: true, affectedRuns: 1 } });
    expect(store.get(first.id)).toBeUndefined();
    expect(store.secret(first.id)).toBeUndefined();
    release();
    const run = await waitFor(() => !["queued", "running"].includes(getRun(db, runId)!.status) && getRun(db, runId)!, 20_000, "pause");
    expect(run).toMatchObject({ status: "paused", pause_kind: "auth" });
    expect(run.paused_reason).toMatch(/was removed/);
    expect(seen).toEqual(["gsk_first_key_to_remove_1"]); // never sent again after removal
    // Retry on the removed connection is refused; resuming with a new key continues the same run.
    expect((await call("POST", `/api/runs/${runId}/retry`)).status).toBe(400);
    const second = store.saveKey("groq", "gsk_second_key_after_1");
    expect((await call("POST", `/api/runs/${runId}/connection`, { connectionId: second.id })).status).toBe(200);
    const done = await waitFor(() => getRun(db, runId)!.status === "succeeded" && getRun(db, runId)!, 20_000, "resume");
    expect(done.connection_id).toBe(second.id);
    expect(seen.slice(1).every((k) => k === "gsk_second_key_after_1")).toBe(true);
    expect(listEvents(db, runId).some((e) => e.type === "model_unavailable" || e.type === "run_finished")).toBe(true);
  } finally {
    await worker.stop();
    server.close();
    db.close();
    rmrf(dataDir);
  }
});

it("a key from .env can't be removed in the app (it says where to remove it)", async () => {
  const dataDir = tmpDir("hlab-disconnect-env-");
  const db = openDb(appPaths(dataDir).dbFile);
  try {
    const store = new ConnectionStore(db, dataDir, { GROQ_API_KEY: "gsk_from_env_file_1" });
    const env = store.list("groq").find((c) => c.source === "environment")!;
    expect(() => store.remove(env.id)).toThrow(/\.env/);
  } finally {
    db.close();
    rmrf(dataDir);
  }
});
