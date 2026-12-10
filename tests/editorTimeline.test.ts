import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import type { Constraint } from "../src/core/constraints";
import { getSnapshot } from "../src/server/contextService";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 20 acceptance, engine side: locks for the agent (per folder, fresh on every turn, never
// carried as text), carry-forward that respects them, the checkpoint timeline ("Compare with now")
// and "Branch from here". Scripted models and a fake sandbox only: no network, $0.

const write = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};

const saved: Record<string, string | undefined> = {};
const KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
beforeAll(() => {
  for (const k of [...KEYS, "HANDOFF_LAB_MOCK_DELAY_MS"]) saved[k] = process.env[k];
  for (const k of KEYS) delete process.env[k];
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "20";
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const TERMINAL = ["succeeded", "failed", "checks_failed", "cancelled", "budget_exceeded", "step_limit", "time_limit", "paused"];

async function makeEnv() {
  const dataDir = tmpDir("hlab-m20-");
  const folder = fs.realpathSync.native(tmpDir("hlab-m20-folder-"));
  write(folder, "package.json", JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
  write(folder, "app.js", "export const a = 1;\n");
  write(folder, "util.js", "export const u = 1;\n");
  write(folder, "legacy/old.js", "// old\n");
  write(folder, "test/app.test.js", "// the project's own test (run by the fake sandbox)\n");
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const sandbox = new FakeSandbox(() => ({ exitCode: 0, stdout: "ok" }));
  const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" } }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker = startWorker({ db, sandbox, pollMs: 20, dataDir });
  const api = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* a file */
    }
    return { status: res.status, json, text };
  };
  const finished = (runId: string) =>
    waitFor(() => {
      const r = getRun(db, runId);
      return r && TERMINAL.includes(r.status) ? r : undefined;
    }, 20_000, `run ${runId}`);
  const startChat = async (message: string, model = "mock-editor-v1") => {
    const r = await api("POST", "/api/editor/chats", { folder, message, modelId: model });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return finished(r.json.runId as string);
  };
  const followUp = async (chat: string, message: string) => {
    const r = await api("POST", `/api/editor/chats/${chat}/messages`, { message });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return finished(r.json.runId as string);
  };
  const ledger = (runId: string) => JSON.parse(getRun(db, runId)!.constraints ?? "[]") as Constraint[];
  const events = (runId: string) => listEvents(db, runId, 0);
  return {
    db,
    folder,
    api,
    finished,
    startChat,
    followUp,
    ledger,
    events,
    async close() {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    },
  };
}

describe("Locks for the agent (per folder)", () => {
  it("add, list and remove; bad paths refused; case ignored; a folder lock covers what is under it", async () => {
    const env = await makeEnv();
    const { api, folder } = env;
    try {
      expect((await api("GET", `/api/editor/locks?folder=${encodeURIComponent(folder)}`)).json).toMatchObject({ locks: [], note: null });
      const a = await api("POST", "/api/editor/locks", { folder, path: "legacy" }); // an existing folder → "legacy/"
      expect(a.status).toBe(200);
      expect(a.json).toMatchObject({ added: true, lock: { path: "legacy/" } });
      const b = await api("POST", "/api/editor/locks", { folder, path: ".\\util.js" });
      expect(b.json.lock.path).toBe("util.js");
      const again = await api("POST", "/api/editor/locks", { folder, path: "UTIL.JS" });
      expect(again.json).toMatchObject({ added: false });
      expect(again.json.locks.map((l: { path: string }) => l.path)).toEqual(["legacy/", "util.js"]);
      const notYet = await api("POST", "/api/editor/locks", { folder, path: "generated/" });
      expect(notYet.json.lock.path).toBe("generated/"); // locking a path that doesn't exist yet blocks creating it
      for (const bad of ["", "../outside.js", "a/../../x", "/etc/passwd", "C:/Windows/x", ".", "   "]) {
        const r = await api("POST", "/api/editor/locks", { folder, path: bad });
        expect(r.status, `path ${JSON.stringify(bad)}`).toBe(400);
      }
      expect((await api("POST", "/api/editor/locks", { folder: "relative/folder", path: "x.js" })).status).toBe(400);
      expect((await api("POST", "/api/editor/locks/remove", { folder, path: "generated" })).status).toBe(200); // the stored "generated/"
      expect((await api("POST", "/api/editor/locks/remove", { folder, path: "util.js" })).json.locks.map((l: { path: string }) => l.path)).toEqual(["legacy/"]);
      expect((await api("POST", "/api/editor/locks/remove", { folder, path: "util.js" })).status).toBe(404);
      // Another folder has its own locks.
      const other = fs.realpathSync.native(tmpDir("hlab-m20-other-"));
      try {
        expect((await api("GET", `/api/editor/locks?folder=${encodeURIComponent(other)}`)).json.locks).toEqual([]);
      } finally {
        rmrf(other);
      }
    } finally {
      await env.close();
    }
  });

  it("every turn gets the folder's locks as enforced rules; the agent's edit is denied; unlocking applies at the next turn, message rules still carry", async () => {
    const env = await makeEnv();
    const { api, folder, startChat, followUp, ledger, events } = env;
    try {
      await api("POST", "/api/editor/locks", { folder, path: "util.js" });
      const t1 = await startChat("edit app.js and util.js. Do not edit legacy/.");
      expect(t1.status).toBe("succeeded");
      const l1 = ledger(t1.id);
      expect(l1.find((c) => c.source === "lock")).toMatchObject({ kind: "no_write", enforcement: "enforced", paths: ["util.js"], text: "Locked in VS Code: do not change util.js." });
      expect(l1.find((c) => c.source === "task")).toMatchObject({ kind: "no_write", paths: ["legacy/"] });
      const blocked = events(t1.id).filter((e) => e.type === "constraint_blocked");
      expect(blocked.map((e) => (e.payload as { paths: string[] }).paths)).toEqual([["util.js"]]);
      expect(t1.final_text).toContain("Could not change: util.js");
      const changes = await api("GET", `/api/editor/chats/${t1.id}/changes`);
      expect(changes.json.files.map((f: { path: string }) => f.path)).toEqual(["app.js"]);
      expect(fs.readFileSync(path.join(t1.workspace, "util.js"), "utf8")).toBe("export const u = 1;\n");

      // Unlock: the next turn has no lock rule (it isn't copied as text), the message rule still is.
      await api("POST", "/api/editor/locks/remove", { folder, path: "util.js" });
      const t2 = await followUp(t1.id, "edit util.js");
      const l2 = ledger(t2.id);
      expect(l2.some((c) => c.source === "lock")).toBe(false);
      expect(l2.find((c) => c.text === "Do not edit legacy/.")).toMatchObject({ source: "rules", enforcement: "enforced" });
      expect(t2.final_text).toContain("Done: changed util.js");

      // Lock again: a turn that changes nothing doesn't run checks just because of a lock.
      await api("POST", "/api/editor/locks", { folder, path: "legacy/" });
      const quiet = await startChat("say hello");
      expect(ledger(quiet.id).map((c) => c.source)).toEqual(["lock"]);
      expect(events(quiet.id).some((e) => e.type === "verification_skipped")).toBe(true);

      // The chat view shows the chat's own rules (not the folder's locks).
      const view = await api("GET", `/api/editor/chats/${t1.id}`);
      expect(view.json.rules).toEqual([expect.objectContaining({ text: "Do not edit legacy/.", kind: "no_write", paths: ["legacy/"], enforcement: "enforced" })]);
    } finally {
      await env.close();
    }
  });

  it("an earlier unapplied change to a file locked since isn't carried; Changes tag it", async () => {
    const env = await makeEnv();
    const { api, folder, startChat, followUp, events } = env;
    try {
      const t1 = await startChat("edit util.js");
      let changes = await api("GET", `/api/editor/chats/${t1.id}/changes`);
      expect(changes.json.files).toEqual([expect.objectContaining({ path: "util.js", locked: false })]);
      await api("POST", "/api/editor/locks", { folder, path: "util.js" });
      changes = await api("GET", `/api/editor/chats/${t1.id}/changes`);
      expect(changes.json.files).toEqual([expect.objectContaining({ path: "util.js", locked: true })]);

      const t2 = await followUp(t1.id, "edit app.js");
      const snap = JSON.parse(getRun(env.db, t2.id)!.editor_snapshot!);
      expect(snap.carried).toEqual([]);
      expect(snap.dropped).toEqual([{ path: "util.js", reason: expect.stringContaining("locked for the agent") }]);
      expect(fs.readFileSync(path.join(t2.workspace, "util.js"), "utf8")).toBe("export const u = 1;\n");
      expect(String((events(t2.id).find((e) => e.type === "editor_snapshot")!.payload as { note: string }).note)).toContain("Not continued: util.js (it is locked for the agent");
      changes = await api("GET", `/api/editor/chats/${t1.id}/changes`);
      expect(changes.json.files.map((f: { path: string }) => f.path)).toEqual(["app.js"]);
    } finally {
      await env.close();
    }
  });
});

describe("Checkpoint timeline", () => {
  it("one checkpoint per turn (newest first, tries aren't checkpoints); Compare with now lists changed, new and deleted files", async () => {
    const env = await makeEnv();
    const { api, folder, db, startChat, followUp, finished } = env;
    try {
      const t1 = await startChat("edit app.js");
      const t2 = await followUp(t1.id, "edit util.js");
      const alt = await api("POST", `/api/editor/chats/${t1.id}/alternatives`, { modelId: "mock-editor-alt-v1" });
      expect(alt.status, JSON.stringify(alt.json)).toBe(202);
      await finished(alt.json.runId);
      const re = await api("POST", `/api/editor/chats/${t1.id}/recheck`);
      const t3 = await finished(re.json.runId);

      const list = await api("GET", `/api/editor/chats/${t2.id}/checkpoints`);
      expect(list.json.chatId).toBe(t1.id);
      expect(list.json.checkpoints.map((c: { runId: string; n: number; checkOnly: boolean; tries: number; available: boolean }) => [c.runId, c.n, c.checkOnly, c.tries, c.available])).toEqual([
        [t3.id, 3, true, 0, true],
        [t2.id, 2, false, 1, true],
        [t1.id, 1, false, 0, true],
      ]);
      expect(list.json.checkpoints[2]).toMatchObject({ message: "edit app.js", modelId: "mock-editor-v1", status: "succeeded" });
      expect((await api("GET", `/api/editor/runs/${alt.json.runId}/since`)).status).toBe(404);

      // Nothing changed in your folder since message 1 started.
      expect((await api("GET", `/api/editor/runs/${t1.id}/since`)).json).toMatchObject({ same: true, changed: [], added: [], deleted: [] });
      // Now: app.js changed (CRLF), new.js added, util.js deleted, a binary file changed.
      write(folder, "app.js", "export const a = 2;\r\n");
      write(folder, "new.js", "new\n");
      fs.rmSync(path.join(folder, "util.js"));
      const since = (await api("GET", `/api/editor/runs/${t1.id}/since`)).json;
      expect(since).toMatchObject({ same: false, changed: [{ path: "app.js", binary: false }], added: [{ path: "new.js" }], deleted: [{ path: "util.js", binary: false }] });
      // A line-ending-only difference is not a change (same rule as the rest of the app).
      write(folder, "app.js", "export const a = 1;\r\n");
      expect((await api("GET", `/api/editor/runs/${t1.id}/since`)).json.changed).toEqual([]);
      // The checkpoint's version of a file is served like any turn's starting version.
      expect((await api("GET", `/api/editor/runs/${t1.id}/file?side=base&path=util.js`)).text).toBe("export const u = 1;\n");

      // A checkpoint whose copy is gone is listed as unavailable.
      fs.rmSync(getRun(db, t2.id)!.baseline, { recursive: true, force: true });
      const after = await api("GET", `/api/editor/chats/${t1.id}/checkpoints`);
      expect(after.json.checkpoints[1]).toMatchObject({ runId: t2.id, available: false, reason: expect.stringContaining("no longer exists") });
      expect((await api("GET", `/api/editor/runs/${t2.id}/since`)).status).toBe(409);
    } finally {
      await env.close();
    }
  });

  it("Branch from here: the new chat's background is exactly the messages before N; the original chat is unchanged", async () => {
    const env = await makeEnv();
    const { api, db, folder, startChat, followUp } = env;
    try {
      const t1 = await startChat("first message alpha");
      const t2 = await followUp(t1.id, "second message beta");
      const t3 = await followUp(t1.id, "third message gamma");

      const fromFirst = await api("POST", `/api/editor/chats/${t1.id}/branch`, { turnId: t1.id });
      expect(fromFirst.json).toMatchObject({ n: 1, message: "first message alpha", context: null });

      const b = await api("POST", `/api/editor/chats/${t3.id}/branch`, { turnId: t3.id });
      expect(b.status, JSON.stringify(b.json)).toBe(200);
      expect(b.json).toMatchObject({ chatId: t1.id, runId: t3.id, n: 3, message: "third message gamma", context: { status: "ready", throughTurn: 2 } });
      const md = getSnapshot(db, b.json.context.id)!.markdown!;
      expect(md).toContain("first message alpha");
      expect(md).toContain("second message beta");
      expect(md).not.toContain("third message gamma");
      expect((await api("GET", `/api/editor/context/${b.json.context.id}`)).json).toMatchObject({ status: "ready" });
      // Asking again reuses the same export.
      expect((await api("POST", `/api/editor/chats/${t1.id}/branch`, { turnId: t3.id })).json.context.id).toBe(b.json.context.id);
      // Branching from message 2 carries only message 1.
      expect((await api("POST", `/api/editor/chats/${t1.id}/branch`, { turnId: t2.id })).json.context.throughTurn).toBe(1);

      const started = await api("POST", "/api/editor/chats", { folder, message: "third message, done differently", modelId: "mock-editor-v1", importedContext: { snapshotId: b.json.context.id } });
      expect(started.status, JSON.stringify(started.json)).toBe(201);
      await env.finished(started.json.runId);
      const view = (await api("GET", `/api/editor/chats/${started.json.runId}`)).json;
      expect(view.turns).toHaveLength(1);
      expect(view.background).toMatchObject({ source: "chat", sourceChatId: t1.id });
      expect(view.background.covers).toBe("messages 1–2");
      // The original chat: still three turns, nothing imported.
      const original = (await api("GET", `/api/editor/chats/${t1.id}`)).json;
      expect(original.turns.map((t: { id: string }) => t.id)).toEqual([t1.id, t2.id, t3.id]);
      expect(original.background).toBeNull();

      const re = await api("POST", `/api/editor/chats/${t1.id}/recheck`);
      await env.finished(re.json.runId);
      expect((await api("POST", `/api/editor/chats/${t1.id}/branch`, { turnId: re.json.runId })).status).toBe(400);
      expect((await api("POST", `/api/editor/chats/${t1.id}/branch`, { turnId: started.json.runId })).status).toBe(404);
      expect((await api("GET", `/api/editor/context/999999`)).status).toBe(404);
    } finally {
      await env.close();
    }
  });
});
