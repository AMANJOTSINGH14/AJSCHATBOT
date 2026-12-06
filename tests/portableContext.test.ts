import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { ConnectionStore } from "../src/connections/store";
import { estimateTextTokens } from "../src/core/chatContext";
import { contextBudget } from "../src/core/contextManager";
import { findModel } from "../src/core/models";
import { MockSummarizer, mockSummary } from "../src/core/providers/mockSummarizer";
import { createApp } from "../src/server/app";
import { sendFollowUp } from "../src/server/chat";
import { buildQueuedSnapshot, getSnapshot, refreshPendingContext, requestSnapshot } from "../src/server/contextService";
import { enqueueRun } from "../src/server/runService";
import { getChatSummary } from "../src/store/chatSummary";
import { getRun, listEvents, openDb, type Db } from "../src/store/db";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 12: portable chat context (Export context / Import context / New chat with import).
// Deterministic: the MockSummarizer (rule-based) and a fake Groq server. No paid calls.

const KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of KEYS) (saved[k] = process.env[k]), delete process.env[k];
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

/** A finished chat built directly in the database (mock chat model), one turn per [message, reply]. */
function chat(db: Db, data: string, turns: Array<[string, string | null]>, settings: Record<string, unknown> = {}) {
  const paths = appPaths(data);
  const first = enqueueRun(db, paths, { task: turns[0][0], source: { kind: "chat" }, modelId: "mock-chat-v1", dataPolicy: { allowedProviders: [] }, settings });
  const ids = [first.runId];
  const finish = (id: string, reply: string | null) => db.prepare("UPDATE runs SET status=?, final_text=? WHERE id=?").run(reply === null ? "running" : "succeeded", reply, id);
  finish(first.runId, turns[0][1]);
  for (const [message, reply] of turns.slice(1)) {
    const r = sendFollowUp(db, paths, ids[ids.length - 1], message);
    ids.push(r.runId);
    finish(r.runId, reply);
  }
  return { paths, ids, root: ids[0], latest: ids[ids.length - 1] };
}

const section = (md: string, heading: string) => {
  const at = md.indexOf(heading);
  if (at < 0) return "";
  const rest = md.slice(at + heading.length);
  const end = rest.search(/\n#{2,3} /);
  return end < 0 ? rest : rest.slice(0, end);
};

describe("snapshots: least work, reuse, corrections, pending replies, credentials", () => {
  it("a chat that fits is exported with zero model calls; exporting the same state again reuses it", async () => {
    const data = tmpDir("hlab-ctx-");
    const db = openDb(":memory:");
    try {
      const c = chat(db, data, [["Use PostgreSQL and keep daily backups.", "Noted: PostgreSQL with daily backups."], ["Actually, use SQLite.", "OK: SQLite, still with daily backups."]]);
      const a = await requestSnapshot(db, c.paths, c.latest);
      expect(a).toMatchObject({ reused: false, snapshot: { status: "ready", calls: 0, through_turn: 2, pending_turn: null } });
      const md = a.snapshot.markdown!;
      expect(md).toMatch(/^# Chat context: Use PostgreSQL and keep daily backups\./);
      expect(md.indexOf("Use PostgreSQL and keep daily backups.")).toBeLessThan(md.indexOf("Actually, use SQLite."));
      expect(md).toMatch(/a later correction replaces only what it changes/);
      expect(md).toMatch(/<!-- ajs-context v1 \| chat: \S+ \| through: 2 \| pending: none \| tokens: \d+ -->/);
      expect(a.snapshot.tokens).toBeLessThanOrEqual(a.snapshot.budget_tokens);
      // Same chat state → same snapshot, zero calls (also from any turn id of the chat).
      const b = await requestSnapshot(db, c.paths, c.root);
      expect(b).toMatchObject({ reused: true, snapshot: { id: a.snapshot.id, calls: 0 } });
      expect((db.prepare("SELECT COUNT(*) AS n FROM context_snapshots").get() as { n: number }).n).toBe(1);
    } finally {
      db.close();
      rmrf(data);
    }
  });

  it("too long: the compactor (chat's model) folds older turns; the latest correction replaces only what it changes; repeats make zero calls", async () => {
    const data = tmpDir("hlab-ctx-big-");
    const db = openDb(":memory:");
    try {
      const filler = (i: number) => `Requirement ${i}: ${"the importer keeps every column and logs rejected rows ".repeat(6)}`;
      const c = chat(
        db,
        data,
        [
          ["Use PostgreSQL and keep daily backups.", "Noted."],
          ...Array.from({ length: 6 }, (_, i) => [filler(i + 1), "Noted."] as [string, string]),
          ["Actually, use SQLite.", "Switched to SQLite; backups stay daily."],
          ["Thanks. Next we write the importer.", "Agreed: the importer is next."],
        ],
        { contextBudgetTokens: 3000 },
      );
      const queued = await requestSnapshot(db, c.paths, c.latest);
      expect(queued.snapshot.status).toBe("queued"); // the server never calls a model
      const model = findModel("mock-chat-v1")!;
      const summarizer = new MockSummarizer("mock-chat-v1 (mock summarizer)", contextBudget({ contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens }, { contextBudgetTokens: 3000 }).inputLimit);
      const built = await buildQueuedSnapshot(db, c.paths, queued.snapshot, { summarizer, pricing: model.pricing, remainingUsd: () => 1 });
      expect(built).toMatchObject({ status: "ready", error: null });
      expect(built.calls).toBeGreaterThan(0);
      expect(built.tokens).toBeLessThanOrEqual(built.budget_tokens);
      const md = built.markdown!;
      const decisions = section(md, "### Current decisions (user)");
      expect(decisions).toContain("Use SQLite");
      expect(decisions).toContain("Keep daily backups");
      expect(decisions).not.toContain("PostgreSQL");
      expect(md).toContain("Thanks. Next we write the importer."); // the newest turn stays verbatim
      // The chat's own rolling summary advanced (reused by later turns and exports).
      expect(getChatSummary(db, c.root)!.coveredTurns).toBeGreaterThan(0);
      const calls = summarizer.received.length;
      const again = await requestSnapshot(db, c.paths, c.latest);
      expect(again).toMatchObject({ reused: true, snapshot: { id: built.id } });
      expect(summarizer.received.length).toBe(calls); // zero extra model calls
    } finally {
      db.close();
      rmrf(data);
    }
  });

  it("a later QUESTION is not a correction: the decision stays and the question is open", () => {
    const summary = mockSummary({
      messages: [
        { role: "system", content: "You maintain the running summary. At most 200 words." },
        { role: "user", content: "PREVIOUS SUMMARY:\n<<<summary\n(none yet)\nsummary>>>\n\nNEW MESSAGES TO MERGE (oldest first):\n<<<turn 1>>>\nUSER:\nUse PostgreSQL and keep daily backups.\nAJS:\nOK.\n<<<turn 2>>>\nUSER:\nShould we use SQLite?\nAJS:\nIt depends." },
      ],
      tools: [],
    });
    expect(section(summary, "## Current decisions (user)")).toContain("Use PostgreSQL");
    expect(section(summary, "## Open questions")).toContain("Should we use SQLite?");
  });

  it("export while a reply is running: the request is included and labelled pending; after it finishes the snapshot is refreshed", async () => {
    const data = tmpDir("hlab-ctx-pending-");
    const db = openDb(":memory:");
    try {
      const c = chat(db, data, [["Plan the CLI.", "Plan: three commands."], ["Add a --json flag.", null]]);
      const p = await requestSnapshot(db, c.paths, c.latest);
      expect(p.snapshot).toMatchObject({ status: "ready", through_turn: 1, pending_turn: 2, pending_run_id: c.latest });
      expect(p.snapshot.markdown).toContain("## Pending message 2");
      expect(p.snapshot.markdown).toContain("Add a --json flag.");
      expect(p.snapshot.markdown).toContain("Reply pending");
      expect(await refreshPendingContext(db, c.paths)).toBe(0); // still running: nothing to refresh
      db.prepare("UPDATE runs SET status='succeeded', final_text='Added --json.' WHERE id=?").run(c.latest);
      expect(await refreshPendingContext(db, c.paths)).toBe(1);
      const fresh = getSnapshot(db, getSnapshot(db, p.snapshot.id)!.refreshed_id!)!;
      expect(fresh).toMatchObject({ status: "ready", through_turn: 2, pending_turn: null, calls: 0 });
      expect(fresh.markdown).toContain("Added --json.");
      expect(fresh.markdown).not.toContain("Reply pending");
    } finally {
      db.close();
      rmrf(data);
    }
  });

  it("credentials never leave in an export", async () => {
    const data = tmpDir("hlab-ctx-secret-");
    const db = openDb(":memory:");
    try {
      new ConnectionStore(db, data).saveKey("groq", "gsk_storedsecretvalue_0123456789abcdef");
      const c = chat(db, data, [["My key is gsk_storedsecretvalue_0123456789abcdef and the other is sk-proj-abcdefghijklmnopqrstuvwxyz123456.", "Don't paste keys here."]]);
      const s = (await requestSnapshot(db, c.paths, c.latest)).snapshot;
      expect(s.markdown).not.toContain("gsk_storedsecretvalue");
      expect(s.markdown).not.toContain("sk-proj-abcdefghijklmnop");
      expect(s.markdown).toContain("[redacted]");
      expect(s.redactions).toBeGreaterThanOrEqual(2);
    } finally {
      db.close();
      rmrf(data);
    }
  });
});

// ---------------------------------------------------------------------------
// Through the app + worker: fake Groq answers chats and summary requests; every request is captured.
// ---------------------------------------------------------------------------

const MODEL = "openai/gpt-oss-20b";
const SUMMARY_PROMPT = "You maintain the running summary";

function fakeGroq() {
  let n = 0;
  const requests: Array<{ summary: boolean; messages: Array<{ role: string; content: string }> }> = [];
  let hold: { hit: () => void; go: Promise<void> } | undefined;
  const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const messages = body.messages.map((m: { role: string; content: string | null }) => ({ role: m.role, content: String(m.content ?? "") }));
    const summary = messages[0]?.content.startsWith(SUMMARY_PROMPT);
    requests.push({ summary, messages });
    if (!summary && hold) {
      const h = hold;
      hold = undefined;
      h.hit();
      await h.go;
    }
    const text = summary ? mockSummary({ messages, tools: [] }) : `Reply ${++n}: noted.`;
    return new Response(JSON.stringify({ id: `c${n}`, object: "chat.completion", created: 0, model: MODEL, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return {
    fetchFn,
    requests,
    holdNext: () => {
      let hit!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((r) => (hit = r));
      const go = new Promise<void>((r) => (release = r));
      hold = { hit, go };
      return { reached, release };
    },
  };
}

async function startApp(dataDir: string, fetchFn: typeof fetch) {
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const store = new ConnectionStore(db, dataDir);
  if (!store.list("groq").length) store.saveKey("groq", "gsk_portable_context_test_1");
  const sandbox = new FakeSandbox();
  const server: Server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker: WorkerHandle = startWorker({ db, sandbox, pollMs: 20, dataDir, providerDeps: { fetchFor: () => fetchFn } });
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  };
  const done = (id: string) => waitFor(() => !["queued", "running"].includes(getRun(db, id)!.status) && getRun(db, id)!, 20_000, id);
  return { db, call, done, stop: async () => (await worker.stop(), server.close(), db.close()) };
}

async function sourceChat(app: Awaited<ReturnType<typeof startApp>>) {
  const start = { source: { kind: "chat" }, modelId: MODEL, dataPolicy: { allowedProviders: ["groq"] } };
  const r = await app.call("POST", "/api/runs", { task: "Use PostgreSQL and keep daily backups.", ...start });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  let last = (await app.done(r.body.runId)).id;
  for (const message of ["Actually, use SQLite.", "Next step: write the importer."]) {
    const f = await app.call("POST", `/api/runs/${last}/messages`, { message });
    last = (await app.done(f.body.runId)).id;
  }
  return last;
}

const userTexts = (req: { messages: Array<{ role: string; content: string }> }) => req.messages.filter((m) => m.role === "user").map((m) => m.content);
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

describe("Export / Import / New chat with import through the app", () => {
  it("New chat with import: the first request holds the compact handoff ONCE, honors the correction, and leaves room for the new task", async () => {
    const dataDir = tmpDir("hlab-ctx-app-");
    const g = fakeGroq();
    const app = await startApp(dataDir, g.fetchFn);
    try {
      const last = await sourceChat(app);
      const before = getRun(app.db, last)!;
      const snap = await app.call("POST", `/api/chats/${last}/context-snapshot`);
      expect(snap).toMatchObject({ status: 200, body: { snapshot: { status: "ready", calls: 0, through_turn: 3 } } });
      const sent = g.requests.length;
      const r = await app.call("POST", "/api/runs", { task: "Which database are we using, and what comes next?", source: { kind: "chat" }, modelId: MODEL, dataPolicy: { allowedProviders: ["groq"] }, importedContext: { snapshotId: snap.body.snapshot.id } });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const turn = await app.done(r.body.runId);
      expect(turn.status, String(turn.error)).toBe("succeeded");
      const first = g.requests.slice(sent).find((q) => !q.summary)!;
      const all = first.messages.map((m) => m.content).join("\n");
      expect(count(all, "<<<imported context")).toBe(1); // the handoff, once
      expect(count(all, "Actually, use SQLite.")).toBe(1); // no second copy of the source transcript
      expect(count(all, "Next step: write the importer.")).toBe(1);
      expect(all.indexOf("Use PostgreSQL and keep daily backups.")).toBeLessThan(all.indexOf("Actually, use SQLite.")); // the correction comes later
      expect(userTexts(first).at(-1)).toBe("Which database are we using, and what comes next?"); // the new task, verbatim and last
      // Room for the new task and the reply: the whole request stays well inside the receiving model's input budget.
      const model = findModel(MODEL)!;
      const limit = contextBudget({ contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens }, { contextBudgetTokens: 0 }).inputLimit;
      expect(estimateTextTokens(all)).toBeLessThan(limit * 0.4);
      expect(g.requests.slice(sent).filter((q) => q.summary)).toHaveLength(0); // zero summary calls for this handoff
      expect(listEvents(app.db, turn.id).find((e) => e.type === "imported_context_loaded")?.payload).toMatchObject({ condensed: false, covers: "messages 1–3" });
      // The original chat is untouched and still continues on its own.
      expect(getRun(app.db, last)).toMatchObject({ status: before.status, final_text: before.final_text });
      const detail = await app.call("GET", `/api/runs/${turn.id}`);
      expect(detail.body.importedContext).toMatchObject({ covers: "messages 1–3", source: "chat" });
      // Repeated exports of the same state: same snapshot, zero extra calls.
      const n = g.requests.length;
      const again = await app.call("POST", `/api/chats/${last}/context-snapshot`);
      expect(again.body).toMatchObject({ reused: true, snapshot: { id: snap.body.snapshot.id } });
      expect(g.requests.length).toBe(n);
    } finally {
      await app.stop();
      rmrf(dataDir);
    }
  });

  it("a downloaded file seeds a separate chat after a restart; Import context into an existing chat keeps its messages", async () => {
    const dataDir = tmpDir("hlab-ctx-file-");
    const g = fakeGroq();
    let app = await startApp(dataDir, g.fetchFn);
    let file: string;
    try {
      const last = await sourceChat(app);
      const snap = await app.call("POST", `/api/chats/${last}/context-snapshot`);
      const dl = await app.call("GET", `/api/context-snapshots/${snap.body.snapshot.id}/download`);
      expect(dl.status).toBe(200);
      file = dl.body as string;
      expect(file).toMatch(/^# Chat context: /);
    } finally {
      await app.stop();
    }
    app = await startApp(dataDir, g.fetchFn); // server + worker + database reopened
    try {
      const preview = await app.call("POST", "/api/context/preview", { markdown: file });
      expect(preview.body).toMatchObject({ title: "Use PostgreSQL and keep daily backups.", covers: "messages 1–3", source: "file", redactions: 0 });
      const sent = g.requests.length;
      const r = await app.call("POST", "/api/runs", { task: "Summarise where we are.", source: { kind: "chat" }, modelId: MODEL, dataPolicy: { allowedProviders: ["groq"] }, importedContext: { markdown: file } });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const turn = await app.done(r.body.runId);
      expect(turn.status).toBe("succeeded");
      const first = g.requests.slice(sent).find((q) => !q.summary)!;
      expect(count(first.messages.map((m) => m.content).join("\n"), "<<<imported context")).toBe(1);
      expect(first.messages.map((m) => m.content).join("\n")).toContain("Actually, use SQLite.");

      // Import into an EXISTING chat: its own turns stay; the next request has the import once + its own history.
      const other = await app.call("POST", "/api/runs", { task: "Unrelated chat: hello.", source: { kind: "chat" }, modelId: MODEL, dataPolicy: { allowedProviders: ["groq"] } });
      const o1 = await app.done(other.body.runId);
      const imp = await app.call("POST", `/api/chats/${o1.id}/context`, { markdown: file });
      expect(imp.status).toBe(201);
      const at = g.requests.length;
      const f = await app.call("POST", `/api/runs/${o1.id}/messages`, { message: "What did we decide earlier?" });
      const o2 = await app.done(f.body.runId);
      expect(o2.status).toBe("succeeded");
      const req = g.requests.slice(at).find((q) => !q.summary)!;
      const text = req.messages.map((m) => m.content).join("\n");
      expect(count(text, "<<<imported context")).toBe(1);
      expect(text).toContain("Unrelated chat: hello."); // the chat's own earlier message is kept
      expect(text.indexOf("<<<imported context")).toBeLessThan(text.indexOf("Unrelated chat: hello."));
      expect(getRun(app.db, o1.id)!.final_text).toBeTruthy();
    } finally {
      await app.stop();
      rmrf(dataDir);
    }
  });

  it("an import too large for the receiving model's budget is condensed ONCE with that model, then reused", async () => {
    const dataDir = tmpDir("hlab-ctx-small-");
    const g = fakeGroq();
    const app = await startApp(dataDir, g.fetchFn);
    try {
      const big = `# Chat context: big project\n\n### Message 1 · User\n\nUse PostgreSQL and keep daily backups.\n\n${Array.from({ length: 60 }, (_, i) => `### Message ${i + 2} · User\n\nRequirement ${i}: the importer keeps every column and logs rejected rows.`).join("\n\n")}\n\n### Message 62 · User\n\nActually, use SQLite.\n`;
      const small = { source: { kind: "chat" }, modelId: MODEL, dataPolicy: { allowedProviders: ["groq"] }, settings: { contextBudgetTokens: 3000 } };
      const r = await app.call("POST", "/api/runs", { task: "What is the current plan?", ...small, importedContext: { markdown: big } });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const t1 = await app.done(r.body.runId);
      expect(t1.status, String(t1.error)).toBe("succeeded");
      const loaded = listEvents(app.db, t1.id).find((e) => e.type === "imported_context_loaded")!.payload;
      expect(loaded).toMatchObject({ condensed: true });
      expect(loaded.tokens as number).toBeLessThan(estimateTextTokens(big));
      const condenseCalls = () => g.requests.filter((q) => q.summary && q.messages[1]?.content.includes("imported context")).length;
      expect(condenseCalls()).toBeGreaterThan(0);
      const first = condenseCalls();
      const req = g.requests.filter((q) => !q.summary).at(-1)!;
      const text = req.messages.map((m) => m.content).join("\n");
      expect(count(text, "<<<imported context")).toBe(1);
      expect(text).toContain("Use SQLite"); // the correction survived condensing (mock summarizer rules)
      expect(estimateTextTokens(text)).toBeLessThan(2250); // within the receiving model's input limit
      const f = await app.call("POST", `/api/runs/${t1.id}/messages`, { message: "And the backups?" });
      expect((await app.done(f.body.runId)).status).toBe("succeeded");
      expect(condenseCalls()).toBe(first); // reused: not condensed again
    } finally {
      await app.stop();
      rmrf(dataDir);
    }
  });

  it("New chat with import while a reply is still running: labelled pending, then refreshed once the reply finishes", async () => {
    const dataDir = tmpDir("hlab-ctx-live-");
    const g = fakeGroq();
    const app = await startApp(dataDir, g.fetchFn);
    try {
      const last = await sourceChat(app);
      const hold = g.holdNext();
      const f = await app.call("POST", `/api/runs/${last}/messages`, { message: "Also add CSV export." });
      await hold.reached; // the reply is being written
      const snap = await app.call("POST", `/api/chats/${f.body.runId}/context-snapshot`);
      expect(snap.body.snapshot).toMatchObject({ status: "ready", pending_turn: 4, through_turn: 3 });
      expect(snap.body.snapshot.markdown).toContain("Reply pending");
      const r = await app.call("POST", "/api/runs", { task: "Continue from there.", source: { kind: "chat" }, modelId: MODEL, dataPolicy: { allowedProviders: ["groq"] }, importedContext: { snapshotId: snap.body.snapshot.id } });
      const newChat = r.body.runId;
      expect((await app.call("GET", `/api/runs/${newChat}`)).body.importedContext).toMatchObject({ pending: true });
      hold.release();
      await app.done(f.body.runId);
      await waitFor(() => listEvents(app.db, newChat).some((e) => e.type === "imported_context_refreshed"), 20_000, "refresh");
      const view = (await app.call("GET", `/api/runs/${newChat}`)).body.importedContext;
      expect(view).toMatchObject({ pending: false, covers: "messages 1–4" });
      const stored = app.db.prepare("SELECT markdown FROM chat_imports WHERE root_id=?").get(newChat) as { markdown: string };
      expect(stored.markdown).toContain("Also add CSV export.");
      expect(stored.markdown).not.toContain("Reply pending");
    } finally {
      await app.stop();
      rmrf(dataDir);
    }
  });
});
