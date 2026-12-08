import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { appPaths, type AppPaths } from "../src/config";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb, type Db } from "../src/store/db";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { FakeHttp, type RecordedRequest } from "./fakeProviders";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 16 acceptance: the real app + worker against a FAKE Groq endpoint (chat model gpt-oss-120b, memory
// extractor gpt-oss-20b). Explicit remember/forget, the frozen (cache-safe) memory block, categories a later
// message needs, the extractor contract (filter, UPDATE → History, secrets/sensitive refused, Undo), incognito,
// project memory, pause, and past-chat search (recall phrase and tool call). No network, $0.

const KEYS = { GROQ_API_KEY: "gsk_m16_fake_5678", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", GEMINI_API_KEY: "" };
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

const MAIN = "openai/gpt-oss-120b";
const GROQ_ONLY = { allowedProviders: ["groq"] };
const isExtract = (req: RecordedRequest) => req.rawBody.includes("You maintain a short memory");

interface Behavior {
  /** What the extractor answers (JSON text); default NOOP. */
  extract: (req: RecordedRequest) => string;
  /** Main model: answer with a search_past_chats tool call first (once per turn). */
  toolSearch?: string;
}

interface Env {
  db: Db;
  paths: AppPaths;
  groq: FakeHttp;
  behavior: Behavior;
  api<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }>;
  main(): RecordedRequest[];
  extracts(): RecordedRequest[];
}
const envs: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) await e.close();
});

async function makeEnv(): Promise<Env> {
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
  const behavior: Behavior = { extract: () => '{"actions":[{"op":"NOOP"}]}' };
  let n = 0;
  const groq = new FakeHttp((req) => {
    const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 };
    if (isExtract(req)) {
      return { json: { id: "x", object: "chat.completion", created: 0, model: req.body.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: behavior.extract(req) } }], usage } };
    }
    const msgs = req.body.messages as { role: string; content: string }[];
    const answeredTool = msgs.some((m) => m.role === "tool");
    if (behavior.toolSearch && req.body.tools?.some((t: any) => t.function.name === "search_past_chats") && !answeredTool) {
      return {
        json: {
          id: "t", object: "chat.completion", created: 0, model: req.body.model,
          choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [{ id: `call_${++n}`, type: "function", function: { name: "search_past_chats", arguments: JSON.stringify({ query: behavior.toolSearch }) } }] } }],
          usage,
        },
      };
    }
    return { json: { id: "c", object: "chat.completion", created: 0, model: req.body.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: `Answer ${++n}` } }], usage } };
  });
  const dataDir = tmpDir("hlab-m16-");
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const sandbox = new FakeSandbox();
  const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker: WorkerHandle = startWorker({ db, sandbox, pollMs: 20, dataDir, providerDeps: { fetchFor: () => groq.fetch } });
  envs.push({
    async close() {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    },
  });
  return {
    db,
    paths,
    groq,
    behavior,
    async api(method, url, body) {
      const res = await fetch(base + url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    },
    main: () => groq.requests.filter((r) => !isExtract(r)),
    extracts: () => groq.requests.filter(isExtract),
  };
}

const TERMINAL = ["succeeded", "failed", "paused", "checks_failed", "cancelled", "budget_exceeded"];
/** Settled = finished AND its memory step after the reply is done (or skipped). */
const settle = (env: Env, id: string) =>
  waitFor(() => {
    const r = getRun(env.db, id);
    if (!r || !TERMINAL.includes(r.status)) return false;
    const m = r.memory ? JSON.parse(r.memory) : {};
    return (m.off || m.incognito || m.extract) && r;
  }, 20_000, `run ${id} to settle (is ${getRun(env.db, id)?.status})`);
const memoryOf = (env: Env, id: string) => JSON.parse(getRun(env.db, id)!.memory ?? "{}");
const systemOf = (req: RecordedRequest) => (req.body.messages as { role: string; content: string }[]).find((m) => m.role === "system")!.content;
const userMessages = (req: RecordedRequest) => (req.body.messages as { role: string; content: string }[]).filter((m) => m.role === "user").map((m) => m.content);
const entries = async (env: Env) => (await env.api("GET", "/api/memory")).body.entries as { id: number; category: string; text: string; status: string; scope: string; origin: string }[];

async function startChat(env: Env, task: string, extra: Record<string, unknown> = {}) {
  const r = await env.api("POST", "/api/runs", { task, source: { kind: "chat" }, modelId: MAIN, dataPolicy: GROQ_ONLY, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  await settle(env, r.body.runId);
  return r.body.runId as string;
}
async function send(env: Env, prev: string, message: string) {
  const r = await env.api("POST", `/api/runs/${prev}/messages`, { message });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  await settle(env, r.body.runId);
  return r.body.runId as string;
}

describe("memory across chats: explicit remember/forget and a cache-safe memory block", () => {
  it("remember → used in the next chat; the system prompt stays byte-identical across turns; automatic saves wait for new chats; forget changes it once", async () => {
    const env = await makeEnv();
    const a = await startChat(env, "Remember that I prefer short answers in bullet points.");
    let list = await entries(env);
    expect(list).toMatchObject([{ category: "style", text: "I prefer short answers in bullet points", origin: "explicit", status: "active", scope: "user" }]);
    expect(memoryOf(env, a).saved).toMatchObject([{ op: "ADD", origin: "explicit", category: "style" }]);
    expect(listEvents(env.db, a).map((e) => e.type)).toContain("memory_saved");

    // A new chat: Response style is always sent, in the system prompt.
    env.behavior.extract = () => '{"actions":[{"op":"ADD","category":"coding","text":"Prefers TypeScript"}]}';
    const b1 = await startChat(env, "I like TypeScript. What is a good tip for generics?");
    const sys1 = systemOf(env.main().at(-1)!);
    expect(sys1).toContain("<user_memory>");
    expect(sys1).toContain("Response style:\n- I prefer short answers in bullet points");
    // The extractor saved "Prefers TypeScript" after the reply…
    list = await entries(env);
    expect(list.map((e) => e.text)).toContain("Prefers TypeScript");
    expect(memoryOf(env, b1).saved).toMatchObject([{ op: "ADD", origin: "auto", text: "Prefers TypeScript" }]);

    // …but this chat keeps the memory it started with: same bytes on the next turn (prompt cache stays warm).
    env.behavior.extract = () => '{"actions":[{"op":"NOOP"}]}';
    const b2 = await send(env, b1, "And one more tip please");
    const sys2 = systemOf(env.main().at(-1)!);
    expect(sys2).toBe(sys1);
    expect(memoryOf(env, b2).frozen.refreshed).toBeUndefined();

    // A brand-new chat does see the automatic save.
    await startChat(env, "Show me a TypeScript generic constraint example");
    expect(systemOf(env.main().at(-1)!)).toContain("Coding:\n- Prefers TypeScript");

    // An explicit forget is the one thing that re-renders an open chat's memory.
    const b3 = await send(env, b2, "Forget that I prefer short answers.");
    const sys3 = systemOf(env.main().at(-1)!);
    expect(sys3).not.toContain("short answers");
    expect(memoryOf(env, b3).frozen.refreshed).toBe(true);
    expect(memoryOf(env, b3).saved).toMatchObject([{ op: "FORGET", origin: "explicit" }]);
    expect((await entries(env)).some((e) => e.text.includes("short answers"))).toBe(false);
  });

  it("categories a later message needs go with that message only, never into the cached system prompt", async () => {
    const env = await makeEnv();
    for (const [category, text] of [["coding", "Prefers TypeScript"], ["food", "Vegetarian, loves Punjabi food"]]) {
      expect((await env.api("POST", "/api/memory/entries", { category, text })).status).toBe(201);
    }
    const c1 = await startChat(env, "Explain TypeScript enums briefly");
    const sys1 = systemOf(env.main().at(-1)!);
    expect(sys1).toContain("Prefers TypeScript");
    expect(sys1).not.toContain("Punjabi");
    // (No "should/must/never" here: those words pin the sentence as a chat rule, which changes the system prompt by design.)
    await send(env, c1, "Any good dinner recipe for tonight?");
    const req = env.main().at(-1)!;
    expect(systemOf(req)).toBe(sys1);
    const users = userMessages(req);
    const memoryMsg = users.find((u) => u.includes("<user_memory_for_this_message>"))!;
    expect(memoryMsg).toContain("Food & lifestyle:\n- Vegetarian, loves Punjabi food");
    // It sits right before the new message (after the earlier conversation).
    expect(users.at(-1)).toBe("Any good dinner recipe for tonight?");
    expect(users.at(-2)).toBe(memoryMsg);
  });
});

describe("the extractor: local filter, existing entries, strict actions", () => {
  it("skips trivial turns; UPDATE moves the old entry to History; only the user's message is sent; Undo restores", async () => {
    const env = await makeEnv();
    const created = await env.api("POST", "/api/memory/entries", { category: "coding", text: "Prefers Python" });
    const pythonId = created.body.id as number;
    const c1 = await startChat(env, "looks good, run the tests");
    expect(env.extracts()).toHaveLength(0);
    expect(memoryOf(env, c1).extract).toMatchObject({ state: "skipped" });
    expect(memoryOf(env, c1).extract.reason).toContain("short command");

    env.behavior.extract = (req) => {
      expect(req.rawBody).toContain(`${pythonId} [coding] Prefers Python`);
      return JSON.stringify({ actions: [{ op: "UPDATE", id: pythonId, text: "Uses TypeScript for backend (switched from Python)" }] });
    };
    const before = getRun(env.db, c1)!;
    const c2 = await send(env, c1, "I'm stuck debugging a SQLite lock right now, btw I switched my backend stack to TypeScript permanently.");
    expect(env.extracts()).toHaveLength(1);
    const body = env.extracts()[0].rawBody;
    expect(body).toContain("I switched my backend stack to TypeScript");
    expect(body).not.toContain("Answer "); // never the assistant's reply
    const list = await entries(env);
    expect(list.find((e) => e.id === pythonId)).toMatchObject({ status: "history" });
    expect(list.filter((e) => e.status === "active").map((e) => e.text)).toEqual(["Uses TypeScript for backend (switched from Python)"]);
    // The call counts in the turn's totals.
    const run = getRun(env.db, c2)!;
    expect(run.model_calls).toBe(2);
    expect(before.id).not.toBe(c2);
    const change = memoryOf(env, c2).saved[0];
    expect(change).toMatchObject({ op: "UPDATE", previous: "Prefers Python", origin: "auto" });

    // Undo under the reply.
    expect((await env.api("POST", `/api/memory/changes/${change.changeId}/undo`)).status).toBe(200);
    const after = await entries(env);
    expect(after.filter((e) => e.status === "active").map((e) => e.text)).toEqual(["Prefers Python"]);
    expect(memoryOf(env, c2).saved[0].undone).toBe(true);
  });

  it("never stores secrets; sensitive topics only on an explicit request; unknown ids are ignored", async () => {
    const env = await makeEnv();
    env.behavior.extract = () => JSON.stringify({ actions: [{ op: "ADD", category: "about", text: "Has diabetes" }, { op: "DELETE", id: 999 }, { op: "ADD", category: "tools", text: "Uses a Windows laptop" }] });
    const c1 = await startChat(env, "I have diabetes and I use a Windows laptop, what snacks are good?");
    expect((await entries(env)).map((e) => e.text)).toEqual(["Uses a Windows laptop"]);
    expect(memoryOf(env, c1).notes.join(" ")).toContain("sensitive topic");

    env.behavior.extract = () => '{"actions":[{"op":"NOOP"}]}';
    const c2 = await startChat(env, "Remember that my api key is sk-proj-abcdefghijklmnopqrstuvwxyz0123456789.");
    expect((await entries(env)).map((e) => e.text)).toEqual(["Uses a Windows laptop"]);
    expect(memoryOf(env, c2).notes.join(" ")).toContain("secret");

    await startChat(env, "Remember that I'm a practicing Sikh.");
    expect((await entries(env)).map((e) => e.text)).toContain("I'm a practicing Sikh");
  });
});

describe("incognito, pause and project memory", () => {
  it("an incognito chat saves nothing, uses nothing and is never searched", async () => {
    const env = await makeEnv();
    await env.api("POST", "/api/memory/entries", { category: "style", text: "Short answers" });
    const inc = await startChat(env, "Remember that I love cricket. Who won the 2011 world cup?", { incognito: true });
    expect(memoryOf(env, inc)).toMatchObject({ incognito: true });
    expect(systemOf(env.main().at(-1)!)).not.toContain("<user_memory>");
    expect(env.main().at(-1)!.body.tools).toBeUndefined();
    expect(env.extracts()).toHaveLength(0);
    expect((await entries(env)).map((e) => e.text)).toEqual(["Short answers"]);
    expect(env.db.prepare(`SELECT COUNT(*) AS n FROM chat_index WHERE root_id=?`).get(inc)).toEqual({ n: 0 });
  });

  it("paused memory sends nothing and saves nothing", async () => {
    const env = await makeEnv();
    await env.api("POST", "/api/memory/entries", { category: "style", text: "Short answers" });
    expect((await env.api("POST", "/api/settings/memory", { enabled: false })).status).toBe(200);
    const c = await startChat(env, "Remember that I'm vegetarian.");
    expect(systemOf(env.main().at(-1)!)).not.toContain("<user_memory>");
    expect(memoryOf(env, c).off).toContain("paused");
    expect((await entries(env)).map((e) => e.text)).toEqual(["Short answers"]);
    expect((await env.api("POST", "/api/settings/memory", { enabled: "yes" })).status).toBe(400);
  });

  it("project memory stays with its project", async () => {
    const env = await makeEnv();
    const p1 = await env.api("POST", "/api/runs", { task: "Remember that this project uses SQLite for storage.", source: { kind: "fixture", name: "hello-service" }, modelId: MAIN, dataPolicy: GROQ_ONLY });
    await settle(env, p1.body.runId);
    expect(await entries(env)).toMatchObject([{ category: "project", scope: "project:fixture:hello-service", text: "This project uses SQLite for storage" }]);
    await startChat(env, "Tell me a joke about databases");
    expect(systemOf(env.main().at(-1)!)).not.toContain("SQLite");
    const p2 = await env.api("POST", "/api/runs", { task: "Add a health endpoint", source: { kind: "fixture", name: "hello-service" }, modelId: MAIN, dataPolicy: GROQ_ONLY });
    await settle(env, p2.body.runId);
    expect(systemOf(env.main().at(-1)!)).toContain("Project memory:\n- This project uses SQLite for storage");
  });
});

describe("past-chat search", () => {
  it("a recall question is answered with excerpts + links; an unrelated question pulls nothing in", async () => {
    const env = await makeEnv();
    const decided = await startChat(env, "Let's use local difficulty scoring for Auto routing tiers");
    await startChat(env, "Recipe for dal makhani?");
    const ask = await startChat(env, "What did we decide about routing?");
    const req = env.main().at(-1)!;
    const block = userMessages(req).find((u) => u.includes("<past_chats"))!;
    expect(block).toContain('"Let\'s use local difficulty scoring for Auto routing tiers"');
    expect(block).not.toContain("dal makhani");
    expect(systemOf(req)).not.toContain("<past_chats"); // never in the cached opening
    expect(memoryOf(env, ask).searches).toMatchObject([{ trigger: "recall", hits: [{ rootId: decided }] }]);

    await startChat(env, "How does BGP routing work?");
    expect(userMessages(env.main().at(-1)!).some((u) => u.includes("<past_chats"))).toBe(false);
  });

  it("a question about the past gets the replaced note and the earlier chat (Baltimore → Florida → 'where i used to live')", async () => {
    const env = await makeEnv();
    env.behavior.extract = () => '{"actions":[{"op":"ADD","category":"about","text":"Lives in Baltimore"}]}';
    const baltimore = await startChat(env, "I live in baltimore");
    const [old] = await entries(env);
    env.behavior.extract = () => JSON.stringify({ actions: [{ op: "UPDATE", id: old.id, text: "Lives in Florida" }] });
    await startChat(env, "I have moved to florida");
    expect((await entries(env)).map((e) => `${e.text}:${e.status}`).sort()).toEqual(["Lives in Baltimore:history", "Lives in Florida:active"]);

    const before = env.extracts().length;
    const ask = await startChat(env, "do u know i where i used to live");
    const req = env.main().at(-1)!;
    expect(systemOf(req)).toContain("- Lives in Florida");
    expect(systemOf(req)).not.toContain("Baltimore"); // History never enters the cached system prompt
    const forMessage = userMessages(req).join("\n");
    expect(forMessage).toContain("<user_memory_history>");
    expect(forMessage).toContain("- Lives in Baltimore (replaced by: Lives in Florida");
    expect(forMessage).toContain("<past_chats");
    expect(forMessage).toContain("I live in baltimore");
    expect(memoryOf(env, ask)).toMatchObject({ history: 1, searches: [{ trigger: "recall", hits: [{ rootId: baltimore }] }] });
    expect(env.extracts().length).toBe(before); // a question, even without "?": no extractor call

    // An ordinary question doesn't pull History in.
    await startChat(env, "Where should I go hiking this weekend?");
    expect(userMessages(env.main().at(-1)!).join("\n")).not.toContain("Baltimore");
  });

  it("the model can call search_past_chats in Just chat (the only tool offered)", async () => {
    const env = await makeEnv();
    const decided = await startChat(env, "Let's use local difficulty scoring for Auto routing tiers");
    env.behavior.toolSearch = "difficulty routing";
    const c = await startChat(env, "Which approach did we pick for choosing models?");
    const reqs = env.main().slice(-2);
    expect(reqs[0].body.tools.map((t: any) => t.function.name)).toEqual(["search_past_chats"]);
    const toolMsg = (reqs[1].body.messages as { role: string; content: string }[]).find((m) => m.role === "tool")!;
    expect(toolMsg.content).toContain("Let's use local difficulty scoring");
    expect(memoryOf(env, c).searches).toMatchObject([{ trigger: "tool", hits: [{ rootId: decided }] }]);
    expect(getRun(env.db, c)!.status).toBe("succeeded");
  });

  it("Reset deletes every entry but keeps chats", async () => {
    const env = await makeEnv();
    await env.api("POST", "/api/memory/entries", { category: "food", text: "Vegetarian" });
    const c = await startChat(env, "hello");
    expect((await env.api("POST", "/api/memory/reset", {})).status).toBe(400);
    expect((await env.api("POST", "/api/memory/reset", { confirm: true })).body).toEqual({ deleted: 1 });
    expect(await entries(env)).toEqual([]);
    expect(getRun(env.db, c)).toBeTruthy();
  });
});
