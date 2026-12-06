import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { ConnectionStore } from "../src/connections/store";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb, type Db } from "../src/store/db";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { emptyProject, FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Empty-folder chats: every turn starts from what is ACTUALLY in the chosen save folder, so the
// agent sees the user's own edits between turns. The "model" is a fake Groq server that behaves
// like a tiny coding agent (creates app.js; reads it and adds a footer). No paid calls.

const KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of KEYS) (saved[k] = process.env[k]), delete process.env[k];
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

const MODEL = "openai/gpt-oss-20b";
const FOOTER = "<footer>Footer</footer>";

/** A deferred "pause point" the test can hold the fake agent at. */
function gate() {
  let reached!: () => void;
  let release!: () => void;
  const hit = new Promise<void>((r) => (reached = r));
  const go = new Promise<void>((r) => (release = r));
  return { hit, go, reached, release };
}

function fakeAgent() {
  let n = 0;
  const holds = new Map<string, ReturnType<typeof gate>>();
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const answer = (message: Record<string, unknown>) =>
    json({ id: `c${++n}`, object: "chat.completion", created: 0, model: MODEL, choices: [{ index: 0, finish_reason: message.tool_calls ? "tool_calls" : "stop", message: { role: "assistant", content: null, ...message } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
  const call = (name: string, args: Record<string, unknown>) => answer({ tool_calls: [{ id: `call_${++n}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
  const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const msgs = body.messages as Array<{ role: string; content: string | null; tool_call_id?: string; tool_calls?: Array<{ id: string; function: { name: string } }> }>;
    const task = msgs.find((m) => m.role === "user" && !String(m.content).startsWith("[Chat history]"))?.content ?? "";
    const last = msgs[msgs.length - 1];
    if (last.role === "tool") {
      const name = msgs.flatMap((m) => m.tool_calls ?? []).find((c) => c.id === last.tool_call_id)?.function.name;
      if (name === "read_file") {
        const hold = holds.get("beforeWrite");
        if (hold) {
          holds.delete("beforeWrite");
          hold.reached();
          await hold.go;
        }
        // A targeted edit (write_file only creates new files): the footer goes after the existing content.
        const existing = String(last.content).trimEnd();
        return call("edit_file", { path: "app.js", old_text: existing, new_text: `${existing}\n${FOOTER}` });
      }
      return answer({ content: "Done." });
    }
    if (/Create app\.js/.test(task)) return call("write_file", { path: "app.js", content: "<h1>Original title</h1>\n" });
    if (/footer/i.test(task)) return call("read_file", { path: "app.js" });
    return answer({ content: "OK." });
  }) as typeof fetch;
  return { fetchFn, hold: (name: string) => { const g = gate(); holds.set(name, g); return g; } };
}

async function startApp(dataDir: string, fetchFn: typeof fetch) {
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  new ConnectionStore(db, dataDir).saveKey("groq", "gsk_empty_folder_test_1");
  const sandbox = new FakeSandbox();
  const server: Server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let worker: WorkerHandle = startWorker({ db, sandbox, pollMs: 20, dataDir, providerDeps: { fetchFor: () => fetchFn } });
  const post = async (url: string, body: unknown = {}) => {
    const res = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const done = (id: string) => waitFor(() => !["queued", "running"].includes(getRun(db, id)!.status) && getRun(db, id)!, 20_000, id);
  const patch = async (id: string) => (await fetch(`${base}/api/runs/${id}/patch`)).text();
  const detail = async (id: string) => (await fetch(`${base}/api/runs/${id}`)).json();
  return {
    db,
    post,
    done,
    patch,
    detail,
    restartWorker: async () => {
      worker = startWorker({ db, sandbox, pollMs: 20, dataDir, providerDeps: { fetchFor: () => fetchFn } });
    },
    stopWorker: () => worker.stop(),
    stop: async () => {
      await worker.stop();
      server.close();
      db.close();
    },
  };
}

const events = (db: Db, id: string, type: string) => listEvents(db, id).filter((e) => e.type === type).map((e) => e.payload);
const read = (dir: string, f: string) => fs.readFileSync(path.join(dir, f), "utf8");

async function newChat(app: Awaited<ReturnType<typeof startApp>>, folder: string) {
  const r = await app.post("/api/runs", { task: "Create app.js with a title.", source: { kind: "empty", outputDir: folder }, modelId: MODEL, rules: "Keep every page in English.", settings: { orchestration: "direct" }, dataPolicy: { allowedProviders: ["groq"] } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const run = await app.done(r.body.runId);
  expect(run.status, String(run.error)).toBe("succeeded");
  expect(read(folder, "app.js")).toBe("<h1>Original title</h1>\n");
  return run.id;
}

describe("Empty-folder follow-ups start from the save folder", () => {
  it("a manual title edit + 'add a footer': the saved file has both, and Proposed changes shows only the footer", async () => {
    const dataDir = tmpDir("hlab-ef-");
    const { outputDir: folder } = emptyProject();
    const agent = fakeAgent();
    const app = await startApp(dataDir, agent.fetchFn);
    try {
      const first = await newChat(app, folder);
      fs.writeFileSync(path.join(folder, "app.js"), "<h1>My manual title</h1>\n"); // the user's own edit on disk
      const r = await app.post(`/api/runs/${first}/messages`, { message: "Add a footer to app.js." });
      const turn = await app.done(r.body.runId);
      expect(turn.status, String(turn.error)).toBe("succeeded");
      expect(read(folder, "app.js")).toBe(`<h1>My manual title</h1>\n${FOOTER}\n`);
      // Proposed changes / patch: only the footer, relative to the snapshot that already had the manual title.
      const d = await app.detail(turn.id);
      expect(d.changes.map((c: { path: string; change: string }) => [c.path, c.change])).toEqual([["app.js", "modified"]]);
      const p = await app.patch(turn.id);
      expect(p).toContain(`+${FOOTER}`);
      expect(p).not.toMatch(/^[-+]<h1>/m);
      expect(read(turn.baseline, "app.js")).toBe("<h1>My manual title</h1>\n");
      expect(events(app.db, turn.id, "save_folder_snapshot")).toHaveLength(1);
      expect(events(app.db, turn.id, "saved_to_folder")[0]).toMatchObject({ written: ["app.js"], conflicts: [] });
      // Chat history, model and pinned rules carried over.
      expect(turn.model_id).toBe(MODEL);
      expect(turn.constraints).toContain("Keep every page in English.");
      expect(events(app.db, turn.id, "chat_history_prepared")[0]).toMatchObject({ verbatimTurns: 1 });
    } finally {
      await app.stop();
      rmrf(dataDir);
      rmrf(path.dirname(folder));
    }
  });

  it("an edit saved while the turn runs: the user's file is kept, the conflict is reported, and the next turn starts from it", async () => {
    const dataDir = tmpDir("hlab-ef-run-");
    const { outputDir: folder } = emptyProject();
    const agent = fakeAgent();
    const app = await startApp(dataDir, agent.fetchFn);
    try {
      const first = await newChat(app, folder);
      const hold = agent.hold("beforeWrite");
      const r = await app.post(`/api/runs/${first}/messages`, { message: "Add a footer to app.js." });
      await hold.hit; // the agent has read app.js and is about to write it
      fs.writeFileSync(path.join(folder, "app.js"), "<h1>Edited during the run</h1>\n");
      fs.writeFileSync(path.join(folder, "notes.txt"), "my notes\n");
      hold.release();
      const turn = await app.done(r.body.runId);
      expect(turn.status).toBe("succeeded");
      expect(read(folder, "app.js")).toBe("<h1>Edited during the run</h1>\n"); // never overwritten
      expect(read(folder, "notes.txt")).toBe("my notes\n");
      expect(events(app.db, turn.id, "saved_to_folder")[0]).toMatchObject({ written: [], conflicts: ["app.js"] });
      expect(await app.patch(turn.id)).toContain(`+${FOOTER}`); // the agent's version stays available
      // The next follow-up starts from what is actually saved.
      const r2 = await app.post(`/api/runs/${turn.id}/messages`, { message: "Add a footer to app.js." });
      const next = await app.done(r2.body.runId);
      expect(read(next.baseline, "app.js")).toBe("<h1>Edited during the run</h1>\n");
      expect(read(next.baseline, "notes.txt")).toBe("my notes\n");
      expect(read(folder, "app.js")).toBe(`<h1>Edited during the run</h1>\n${FOOTER}\n`);
    } finally {
      await app.stop();
      rmrf(dataDir);
      rmrf(path.dirname(folder));
    }
  });

  it("a queued follow-up starts from the folder as it is when it is dispatched (edits made while it waited included)", async () => {
    const dataDir = tmpDir("hlab-ef-q-");
    const { outputDir: folder } = emptyProject();
    const agent = fakeAgent();
    const app = await startApp(dataDir, agent.fetchFn);
    try {
      const first = await newChat(app, folder);
      const hold = agent.hold("beforeWrite");
      const r = await app.post(`/api/runs/${first}/messages`, { message: "Add a footer to app.js." });
      await hold.hit;
      const queued = await app.post(`/api/runs/${r.body.runId}/messages`, { message: "Add a footer to app.js again." });
      expect(queued.status).toBe(202);
      fs.writeFileSync(path.join(folder, "late.txt"), "written while the message waited\n");
      hold.release();
      const turn = await app.done(r.body.runId);
      const nextId = await waitFor(() => app.db.prepare("SELECT run_id FROM chat_turns WHERE previous_id=?").get(turn.id) as { run_id: string } | undefined, 20_000, "queued turn");
      const next = await app.done(nextId.run_id);
      expect(next.status).toBe("succeeded");
      expect(read(next.baseline, "late.txt")).toBe("written while the message waited\n");
      expect(read(next.baseline, "app.js")).toBe(`<h1>Original title</h1>\n${FOOTER}\n`); // turn 2's saved result
      expect(read(folder, "app.js")).toBe(`<h1>Original title</h1>\n${FOOTER}\n${FOOTER}\n`);
    } finally {
      await app.stop();
      rmrf(dataDir);
      rmrf(path.dirname(folder));
    }
  });

  it("a worker restart during a turn resumes from that turn's ORIGINAL snapshot", async () => {
    const dataDir = tmpDir("hlab-ef-rs-");
    const { outputDir: folder } = emptyProject();
    const agent = fakeAgent();
    const app = await startApp(dataDir, agent.fetchFn);
    try {
      const first = await newChat(app, folder);
      const hold = agent.hold("beforeWrite");
      const r = await app.post(`/api/runs/${first}/messages`, { message: "Add a footer to app.js." });
      await hold.hit;
      const snapshotBefore = getRun(app.db, r.body.runId)!.output_snapshot;
      fs.writeFileSync(path.join(folder, "extra.txt"), "added during the restart\n");
      const stopping = app.stopWorker(); // graceful shutdown: the turn is handed back to the queue
      hold.release();
      await stopping;
      expect(getRun(app.db, r.body.runId)!.status).toBe("queued");
      await app.restartWorker();
      const turn = await app.done(r.body.runId);
      expect(turn.status, String(turn.error)).toBe("succeeded");
      expect(events(app.db, turn.id, "save_folder_snapshot")).toHaveLength(1); // not retaken
      expect(events(app.db, turn.id, "run_resumed").length).toBeGreaterThan(0);
      expect(turn.output_snapshot).toBe(snapshotBefore);
      expect(fs.existsSync(path.join(turn.baseline, "extra.txt"))).toBe(false);
      expect(read(folder, "extra.txt")).toBe("added during the restart\n"); // the user's file is untouched
      expect(read(folder, "app.js")).toBe(`<h1>Original title</h1>\n${FOOTER}\n`);
    } finally {
      await app.stop();
      rmrf(dataDir);
      rmrf(path.dirname(folder));
    }
  });

  it("a missing save folder pauses the turn with an actionable message; restoring it and pressing Retry continues", async () => {
    const dataDir = tmpDir("hlab-ef-miss-");
    const { outputDir: folder } = emptyProject();
    const agent = fakeAgent();
    const app = await startApp(dataDir, agent.fetchFn);
    try {
      const first = await newChat(app, folder);
      const away = `${folder}-moved`;
      fs.renameSync(folder, away);
      const r = await app.post(`/api/runs/${first}/messages`, { message: "Add a footer to app.js." });
      expect(r.status).toBe(201);
      const paused = await app.done(r.body.runId);
      expect(paused).toMatchObject({ status: "paused", pause_kind: "save_folder", model_calls: 0 });
      expect(paused.paused_reason).toContain(folder);
      expect(paused.paused_reason).toMatch(/Restore the folder.*Retry/);
      expect(getRun(app.db, first)).toMatchObject({ status: "succeeded" }); // earlier turn and results kept
      fs.renameSync(away, folder);
      expect((await app.post(`/api/runs/${r.body.runId}/retry`)).status).toBe(200);
      const turn = await app.done(r.body.runId);
      expect(turn.status, String(turn.error)).toBe("succeeded");
      expect(read(folder, "app.js")).toBe(`<h1>Original title</h1>\n${FOOTER}\n`);
    } finally {
      await app.stop();
      rmrf(dataDir);
      rmrf(path.dirname(folder));
    }
  });
});
