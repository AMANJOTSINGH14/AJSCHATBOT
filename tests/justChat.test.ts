import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { ConnectionStore } from "../src/connections/store";
import { CHAT_SYSTEM_PROMPT, runAgent, type RunEvent } from "../src/core/harness";
import { ScriptedMockProvider } from "../src/core/providers/mock";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// "Just chat": a conversation with no project, no files and no tools.

const KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
  for (const k of KEYS) (saved[k] = process.env[k]), delete process.env[k];
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

describe("Just chat in the harness", () => {
  it("offers no tools, uses the chat prompt with no file listing, and refuses any tool a model tries", async () => {
    const ws = tmpDir("hlab-chat-ws-");
    const events: RunEvent[] = [];
    const provider = new ScriptedMockProvider([
      () => ({ text: "Let me look.", toolCalls: [{ name: "list_files", args: { path: "." } }] }),
      () => ({ text: "A closure is a function plus the variables it captured." }),
    ]);
    try {
      const out = await runAgent({ task: "What is a closure?", provider, workspaceRoot: ws, chatOnly: true, onEvent: (e) => events.push(e) });
      expect(out.status).toBe("succeeded");
      expect(out.finalText).toMatch(/closure is a function/);
      const first = provider.received[0];
      expect(first.tools).toEqual([]);
      expect(first.messages[0]).toEqual({ role: "system", content: CHAT_SYSTEM_PROMPT });
      expect(first.messages.filter((m) => m.role === "user")).toEqual([{ role: "user", content: "What is a closure?" }]);
      expect(events.find((e) => e.type === "permission")?.payload).toMatchObject({ decision: "deny", reason: expect.stringMatching(/chat without a project or tools/) });
    } finally {
      rmrf(ws);
    }
  });
});

describe("Just chat through the app", () => {
  it("with no keys: a labelled demo chat model answers in the chat; follow-ups stay in chat mode", async () => {
    const dataDir = tmpDir("hlab-chat-app-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox();
    const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 25, dataDir });
    const post = async (url: string, body: unknown) => (await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
    const done = (id: string) => waitFor(() => ["succeeded", "failed", "paused"].includes(getRun(db, id)!.status) && getRun(db, id)!, 20_000, id);
    try {
      const preview = await post("/api/route/preview", { task: "What is a closure?", source: { kind: "chat" }, modelId: "auto" });
      expect(preview.route.modelId).toBe("mock-chat-v1");
      const { runId } = await post("/api/runs", { task: "What is a closure?", source: { kind: "chat" }, modelId: "auto" });
      const run = await done(runId);
      expect(run).toMatchObject({ status: "succeeded", source_kind: "chat", model_id: "mock-chat-v1" });
      expect(run.final_text).toMatch(/Scripted demo chat model, message 1/);
      expect(run.final_text).toContain("> What is a closure?");
      expect(run.final_text).toMatch(/Settings → Connections & billing/);
      const types = listEvents(db, runId).map((e) => e.type);
      expect(types).not.toContain("tool_call");
      expect(types).not.toContain("checkpoint_saved");
      expect(types).not.toContain("verification_started");
      expect(sandbox.commands).toHaveLength(0);

      const follow = await post(`/api/runs/${runId}/messages`, { message: "Show an example in JavaScript" });
      const second = await done(follow.runId);
      expect(second).toMatchObject({ status: "succeeded", source_kind: "chat" });
      expect(second.final_text).toMatch(/message 2/);
      expect(second.final_text).toContain("> Show an example in JavaScript");
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    }
  });

  it("with a connected provider (fake Groq): the chat request carries the chat prompt and no tools", async () => {
    const dataDir = tmpDir("hlab-chat-groq-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const bodies: any[] = [];
    const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({ id: "c", object: "chat.completion", created: 0, model: "openai/gpt-oss-120b", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "A closure keeps access to its outer variables." } }], usage: { prompt_tokens: 30, completion_tokens: 9, total_tokens: 39 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const store = new ConnectionStore(db, dataDir);
    store.saveKey("groq", "gsk_chat_test_key_123");
    const sandbox = new FakeSandbox();
    const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 25, dataDir, providerDeps: { fetchFor: () => fakeFetch } });
    try {
      const r = await (await fetch(`${base}/api/runs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ task: "What is a closure?", source: { kind: "chat" }, modelId: "openai/gpt-oss-120b" }) })).json();
      await waitFor(() => ["succeeded", "failed", "paused"].includes(getRun(db, r.runId)!.status), 20_000, "groq chat");
      expect(getRun(db, r.runId)).toMatchObject({ status: "succeeded", final_text: "A closure keeps access to its outer variables." });
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).not.toHaveProperty("tools");
      expect(bodies[0].messages[0]).toEqual({ role: "system", content: CHAT_SYSTEM_PROMPT });
      expect(bodies[0].messages.slice(1)).toEqual([{ role: "user", content: "What is a closure?" }]);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    }
  });
});

describe("switching models inside a chat", () => {
  it("the next message can use a different model; the chat so far goes with it and the switch is recorded", async () => {
    const dataDir = tmpDir("hlab-chat-switch-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const bodies: any[] = [];
    const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({ id: "c", object: "chat.completion", created: 0, model: "openai/gpt-oss-120b", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Here is a JavaScript closure example." } }], usage: { prompt_tokens: 60, completion_tokens: 8, total_tokens: 68 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    new ConnectionStore(db, dataDir).saveKey("groq", "gsk_switch_test_key_1");
    const sandbox = new FakeSandbox();
    const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 25, dataDir, providerDeps: { fetchFor: () => fakeFetch } });
    const post = async (url: string, body: unknown) => {
      const res = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const done = (id: string) => waitFor(() => ["succeeded", "failed", "paused"].includes(getRun(db, id)!.status) && getRun(db, id)!, 20_000, id);
    try {
      // Start on the demo chat model, sharing data with Gemini only.
      const first = await post("/api/runs", { task: "What is a closure?", source: { kind: "chat" }, modelId: "mock-chat-v1", dataPolicy: { allowedProviders: ["gemini"] } });
      await done(first.body.runId);

      // An unknown model is refused; nothing is created.
      expect((await post(`/api/runs/${first.body.runId}/messages`, { message: "hi", modelId: "no-such-model" })).status).toBe(400);

      // Switch to Groq for the next message.
      const next = await post(`/api/runs/${first.body.runId}/messages`, { message: "Show an example in JavaScript", modelId: "openai/gpt-oss-120b" });
      expect(next.status).toBe(201);
      expect(next.body).toMatchObject({ modelId: "openai/gpt-oss-120b", switched: true });
      const second = await done(next.body.runId);
      expect(second).toMatchObject({ status: "succeeded", model_id: "openai/gpt-oss-120b", provider: "groq", source_kind: "chat", final_text: "Here is a JavaScript closure example." });
      expect(JSON.parse(second.data_policy!).allowedProviders).toEqual(["gemini", "groq"]);
      const ev = listEvents(db, next.body.runId).find((e) => e.type === "model_switched_in_chat");
      expect(ev?.payload).toMatchObject({ from: "mock-chat-v1", to: "openai/gpt-oss-120b", addedProvider: "groq" });

      // Groq got the earlier conversation and the new message, and no tools.
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).not.toHaveProperty("tools");
      const userText = bodies[0].messages.filter((m: any) => m.role === "user").map((m: any) => m.content).join("\n");
      expect(userText).toContain("What is a closure?");
      expect(userText).toContain("Scripted demo chat model");
      expect(userText).toContain("Show an example in JavaScript");

      // Each turn shows the model that answered it.
      const detail = await (await fetch(`${base}/api/runs/${next.body.runId}`)).json();
      expect(detail.turns.map((t: any) => t.model_id)).toEqual(["mock-chat-v1", "openai/gpt-oss-120b"]);

      // Without a modelId the chat keeps its (new) model.
      const third = await post(`/api/runs/${next.body.runId}/messages`, { message: "Thanks" });
      expect(third.body).toMatchObject({ modelId: "openai/gpt-oss-120b", switched: false });
      await done(third.body.runId);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    }
  });
});
