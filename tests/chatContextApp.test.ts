import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { ConnectionStore } from "../src/connections/store";
import { HISTORY_MARKER } from "../src/core/chatContext";
import { mockSummary } from "../src/core/providers/mockSummarizer";
import { createApp } from "../src/server/app";
import { sendFollowUp } from "../src/server/chat";
import { enqueueRun } from "../src/server/runService";
import { chatRootOf, getChatSummary } from "../src/store/chatSummary";
import { getRun, listEvents, openDb, type Db } from "../src/store/db";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 10 through the real app + worker: chat history sized for the answering model,
// one portable summary per chat, reused across models and restarts. Groq and Gemini run on
// fake HTTP (every outbound request captured); scripted mocks need no network. $0.

const KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
  for (const k of KEYS) (saved[k] = process.env[k]), delete process.env[k];
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

const SUMMARY_PROMPT = "You maintain the running summary";

interface Captured {
  provider: "groq" | "gemini";
  summary: boolean;
  system: string;
  userText: string[];
}

/** Fake Groq + Gemini HTTP: summary requests get the deterministic summary; chat requests a short reply. */
function fakeProviders() {
  const captured: Captured[] = [];
  let n = 0;
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetchFn = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).includes("api.groq.com")) {
      const system = body.messages.find((m: any) => m.role === "system")?.content ?? "";
      const users = body.messages.filter((m: any) => m.role === "user").map((m: any) => m.content as string);
      const summary = system.startsWith(SUMMARY_PROMPT);
      captured.push({ provider: "groq", summary, system, userText: users });
      const text = summary ? mockSummary({ messages: body.messages, tools: [] }) : `Groq reply ${++n}: noted.`;
      return json({ id: "c", object: "chat.completion", created: 0, model: body.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }], usage: { prompt_tokens: 500, completion_tokens: 40, total_tokens: 540 } });
    }
    const system = body.systemInstruction?.parts?.map((p: any) => p.text).join("\n") ?? "";
    const users = (body.contents as any[]).filter((c) => c.role === "user").flatMap((c) => c.parts.map((p: any) => p.text as string));
    const summary = system.startsWith(SUMMARY_PROMPT);
    captured.push({ provider: "gemini", summary, system, userText: users });
    const text = summary ? mockSummary({ messages: [{ role: "system", content: system }, { role: "user", content: users.join("\n") }], tools: [] }) : "Gemini says: SQLite.";
    return json({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 600, candidatesTokenCount: 5 } });
  }) as typeof fetch;
  return { captured, fetchFn };
}

async function startApp(dataDir: string, fetchFn: typeof fetch) {
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const sandbox = new FakeSandbox();
  const server: Server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker: WorkerHandle = startWorker({ db, sandbox, pollMs: 20, dataDir, providerDeps: { fetchFor: () => fetchFn } });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const done = (id: string) => waitFor(() => !["queued", "running"].includes(getRun(db, id)!.status) && getRun(db, id)!, 20_000, id);
  const stop = async () => {
    await worker.stop();
    server.close();
    db.close();
  };
  return { db, paths, post, done, stop };
}

const prepared = (db: Db, runId: string) => listEvents(db, runId).find((e) => e.type === "chat_history_prepared")?.payload as Record<string, any> | undefined;
const turnNumbers = (block: string) => [...block.matchAll(/^<<<turn (\d+)>>>$/gm)].map((m) => Number(m[1]));

describe("chat context across models (app + worker)", () => {
  it("Groq summarizes, a second model reuses it with zero summary calls, and after a restart Gemini gets summary + uncovered turns + the new message", async () => {
    const dataDir = tmpDir("hlab-m10-");
    const { captured, fetchFn } = fakeProviders();
    let app = await startApp(dataDir, fetchFn);
    const store = new ConnectionStore(app.db, dataDir);
    store.saveKey("groq", "gsk_m10_test_key_1");
    store.saveKey("gemini", "AIza_m10_test_key_000000000000000000");
    try {
      const RULE = "Always answer in British English.";
      const settings = { contextBudgetTokens: 4000 };
      const first = await app.post("/api/runs", { task: "Decision: use PostgreSQL for storage.", source: { kind: "chat" }, modelId: "openai/gpt-oss-20b", rules: RULE, settings, dataPolicy: { allowedProviders: ["groq", "gemini"] } });
      expect(first.status).toBe(201);
      let last = (await app.done(first.body.runId)).id;
      const root = first.body.runId;

      // 1. Groq answers until the history no longer fits: then it writes the chat's summary.
      let summarizingTurn: string | undefined;
      for (let i = 2; i <= 30 && !summarizingTurn; i++) {
        const text = i === 6 ? "Correction: use SQLite instead of PostgreSQL, because it needs no server." : `Requirement ${i}: ${"the importer keeps every column and logs rejected rows ".repeat(10)}`;
        const r = await app.post(`/api/runs/${last}/messages`, { message: text });
        const run = await app.done(r.body.runId);
        expect(run.status, String(run.error)).toBe("succeeded");
        if (Number(prepared(app.db, run.id)?.summaryCalls)) summarizingTurn = run.id;
        last = run.id;
      }
      expect(summarizingTurn).toBeDefined();
      const afterGroq = getChatSummary(app.db, root)!;
      expect(afterGroq.text).toContain("Correction: use SQLite instead of PostgreSQL");
      expect(app.db.prepare("SELECT model_id FROM chat_summaries WHERE root_id=?").get(root)).toEqual({ model_id: "openai/gpt-oss-20b" });
      const groqSummaryCalls = captured.filter((c) => c.provider === "groq" && c.summary);
      expect(groqSummaryCalls.length).toBe(Number(prepared(app.db, summarizingTurn!)!.summaryCalls));
      // Summary calls are in the turn's totals: calls, tokens and cost (fake usage: 500 in / 40 out per call).
      const sRun = getRun(app.db, summarizingTurn!)!;
      expect(sRun.model_calls).toBe(1 + groqSummaryCalls.length);
      expect(sRun.input_tokens).toBe(500 * (1 + groqSummaryCalls.length));
      expect(sRun.cost_usd).toBeGreaterThan(0);
      expect(Number(prepared(app.db, summarizingTurn!)!.summaryCostUsd)).toBeGreaterThan(0);

      // 2. Switch to the scripted chat model: the history fits, so no summary calls and no extra charge.
      for (const msg of ["Thanks.", "Shall we add tests?", "Yes, add tests for the importer."]) {
        const r = await app.post(`/api/runs/${last}/messages`, { message: msg, modelId: "mock-chat-v1" });
        const run = await app.done(r.body.runId);
        expect(run.status, String(run.error)).toBe("succeeded");
        expect(prepared(app.db, run.id)).toMatchObject({ summaryCalls: 0, summaryReused: true, summaryCostUsd: 0 });
        last = run.id;
      }
      const lastTurn = getRun(app.db, last)!;
      const before = getChatSummary(app.db, root)!;

      // 3. Restart everything (new worker, new server, database reopened).
      await app.stop();
      app = await startApp(dataDir, fetchFn);
      const geminiBefore = captured.filter((c) => c.provider === "gemini").length;

      // 4. Switch to Gemini.
      const r = await app.post(`/api/runs/${last}/messages`, { message: "Which database did we pick?", modelId: "gemini-3.5-flash-lite" });
      const gem = await app.done(r.body.runId);
      expect(gem).toMatchObject({ status: "succeeded", final_text: "Gemini says: SQLite." });
      const sent = captured.filter((c) => c.provider === "gemini").slice(geminiBefore);
      expect(sent.filter((c) => c.summary)).toHaveLength(0); // zero summary calls
      expect(sent).toHaveLength(1);
      const req = sent[0];
      const history = req.userText.find((t) => t.startsWith(HISTORY_MARKER))!;
      expect(history).toContain(before.text); // the saved summary, exactly
      // Every uncovered turn exactly once, in order, after the covered ones.
      const total = before.coveredTurns + turnNumbers(history).length;
      expect(turnNumbers(history)).toEqual(Array.from({ length: total - before.coveredTurns }, (_, i) => before.coveredTurns + i + 1));
      // The latest exchange verbatim; the new message last; the pinned rule in the system prompt.
      expect(history).toContain(`USER:\n${lastTurn.task}\nAJS:\n${lastTurn.final_text}`);
      expect(req.userText.at(-1)).toBe("Which database did we pick?");
      expect(req.system).toContain(RULE);
      expect(prepared(app.db, gem.id)).toMatchObject({ receivingModel: "gemini-3.5-flash-lite", summaryCalls: 0, summaryReused: true, summarizedTurns: before.coveredTurns });
      expect(getChatSummary(app.db, root)).toEqual(before); // untouched
      expect(gem.model_calls).toBe(1);

      // 5. A separate chat never sees this chat's summary.
      const other = await app.post("/api/runs", { task: "Unrelated question", source: { kind: "chat" }, modelId: "mock-chat-v1" });
      await app.done(other.body.runId);
      const o2 = await app.post(`/api/runs/${other.body.runId}/messages`, { message: "And another" });
      const o2run = await app.done(o2.body.runId);
      expect(prepared(app.db, o2run.id)).toMatchObject({ summarizedTurns: 0, verbatimTurns: 1, summaryReused: false });
      expect(getChatSummary(app.db, chatRootOf(app.db, o2run.id))).toBeNull();
      expect(o2run.final_text).toMatch(/message 2 of this chat/);
    } finally {
      await app.stop();
      rmrf(dataDir);
    }
  }, 120_000);

  it("legacy records, an interrupted reply, and a message too large for the model: explicit outcomes, chat preserved", async () => {
    const dataDir = tmpDir("hlab-m10-legacy-");
    const { fetchFn } = fakeProviders();
    const paths = appPaths(dataDir);
    // Build an OLD chat directly: a follow-up from before Milestone 10 (transcript baked into its task, no chat_history).
    {
      const db = openDb(paths.dbFile);
      const a = enqueueRun(db, paths, { task: "Legacy first question", source: { kind: "chat" }, modelId: "mock-chat-v1", dataPolicy: { allowedProviders: [] } });
      db.prepare("UPDATE runs SET status='succeeded', final_text='Legacy first answer' WHERE id=?").run(a.runId);
      const b = sendFollowUp(db, paths, a.runId, "Legacy second question");
      db.prepare(`UPDATE runs SET status='succeeded', final_text='Legacy second answer', chat_history=NULL, task=? WHERE id=?`).run(
        'Earlier chat messages for context (oldest first):\n{"user":"Legacy first question","assistant":"Legacy first answer"}\n\nCurrent user message:\nLegacy second question',
        b.runId,
      );
      // A third turn that was cancelled before it replied.
      const c = sendFollowUp(db, paths, b.runId, "Interrupted question");
      db.prepare("UPDATE runs SET status='cancelled', final_text=NULL WHERE id=?").run(c.runId);
      db.close();
    }
    const app = await startApp(dataDir, fetchFn);
    try {
      const lastOld = (app.db.prepare("SELECT id FROM runs ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id;
      const r = await app.post(`/api/runs/${lastOld}/messages`, { message: "Where were we?" });
      const run = await app.done(r.body.runId);
      expect(run.status, String(run.error)).toBe("succeeded");
      expect(run.final_text).toMatch(/message 4 of this chat/); // 3 earlier messages reached the model
      const state = JSON.parse((app.db.prepare("SELECT state FROM run_state WHERE run_id=?").get(run.id) as { state: string }).state);
      const history = state.messages.find((m: any) => m.role === "user" && m.content.startsWith(HISTORY_MARKER)).content as string;
      expect(turnNumbers(history)).toEqual([1, 2, 3]);
      expect(history).toContain("USER:\nLegacy second question\nAJS:\nLegacy second answer"); // the message, not the old baked task
      expect(history).not.toContain("Earlier chat messages for context");
      expect(history).toContain("USER:\nInterrupted question\nAJS:\n(no reply: this turn ended cancelled)");
      expect(state.messages.filter((m: any) => m.role === "user").at(-1).content).toBe("Where were we?");

      // A message larger than the model's whole budget: a clear error; the chat stays usable.
      const small = await app.post("/api/runs", { task: "hi", source: { kind: "chat" }, modelId: "mock-chat-v1", settings: { contextBudgetTokens: 800 } });
      await app.done(small.body.runId);
      const huge = await app.post(`/api/runs/${small.body.runId}/messages`, { message: "please read this: " + "lorem ipsum dolor sit amet ".repeat(150) });
      const failed = await app.done(huge.body.runId);
      expect(failed.status).toBe("failed");
      expect(failed.error).toMatch(/Shorten the message|larger context window/);
      expect(failed.model_calls).toBe(0);
      const again = await app.post(`/api/runs/${failed.id}/messages`, { message: "OK, short one." });
      const ok = await app.done(again.body.runId);
      expect(ok.status, String(ok.error)).toBe("succeeded");
      expect(getRun(app.db, small.body.runId)!.final_text).toBeTruthy(); // earlier turns untouched
    } finally {
      await app.stop();
      rmrf(dataDir);
    }
  }, 60_000);
});
