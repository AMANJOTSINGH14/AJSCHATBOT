import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { appPaths } from "../src/config";
import { compactTurnCopies } from "../src/core/compactTurn";
import { agentChanges, keysOf, readManifest, takeTurnSnapshot } from "../src/core/editorSnapshot";
import { chatCopy } from "../src/link/copy";
import { createApp } from "../src/server/app";
import { changesOfRun } from "../src/server/editorService";
import { getRun, openDb, type RunRow } from "../src/store/db";
import { compactableTurns, compactChat, COMPACTED_MARK } from "../src/worker/compaction";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 25: a finished turn's copies keep one copy of each file the agent didn't change (a hard
// link to the turn's starting version). Unit tests of the compaction itself, then the worker on a
// real VS Code chat with several turns, a try and "Use this version": every view gives the same result.

const write = (root: string, rel: string, data: string | Buffer) => {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
};
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
const ino = (root: string, rel: string) => fs.statSync(path.join(root, ...rel.split("/")), { bigint: true }).ino;
const shared = (a: string, b: string, rel: string) => ino(a, rel) === ino(b, rel);
/** Every file under a folder with a hash of its bytes. */
const hashes = (root: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else out[path.relative(root, abs).split(path.sep).join("/")] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
    }
  };
  walk(root);
  return out;
};

/** A finished turn made by hand: a folder, its snapshot, and the agent's edits in the workspace. */
async function turn() {
  const folder = tmpDir("hlab-m25-folder-");
  const runDir = tmpDir("hlab-m25-run-");
  write(folder, "a.js", "export const a = 1;\n");
  write(folder, "b.js", "export const b = 1;\n");
  write(folder, "sub/c.js", "export const c = 1;\n");
  write(folder, "moved-cr.txt", "a\r\nb\n");
  write(folder, "img.bin", Buffer.from([0, 1, 2, 3, 0, 255]));
  const baseline = path.join(runDir, "baseline");
  const workspace = path.join(runDir, "workspace");
  await takeTurnSnapshot({ folder, baseline, workspace });
  // The agent: changes b.js, creates new.js, deletes sub/c.js, and moves a CR in moved-cr.txt
  // (same size, same content key: keys treat CRLF and LF as equal, so only the bytes tell).
  write(workspace, "b.js", "export const b = 2;\n");
  write(workspace, "new.js", "new\n");
  fs.rmSync(path.join(workspace, "sub", "c.js"));
  write(workspace, "moved-cr.txt", "a\nb\r\n");
  return { folder, runDir, baseline, workspace, tmp: path.join(runDir, ".compact-tmp"), done: () => (rmrf(folder), rmrf(runDir)) };
}

describe("Milestone 25: compacting a finished turn's copies", () => {
  it("links byte-identical files to the starting version; the agent's changes, the bytes and the keys stay the same", async () => {
    const t = await turn();
    try {
      expect(keysOf(t.workspace).get("moved-cr.txt")).toBe(keysOf(t.baseline).get("moved-cr.txt")); // why bytes are compared
      const bytes = hashes(t.workspace);
      const keys = keysOf(t.workspace);
      const changes = agentChanges(t.baseline, t.workspace, t.folder, false);
      // A Team role copy of the same baseline, with one change of its own.
      const role = path.join(t.runDir, "roles", "coder");
      fs.cpSync(t.baseline, role, { recursive: true });
      write(role, "a.js", "role edit\n");

      const r = await compactTurnCopies({ baseline: t.baseline, workspace: t.workspace, extraDirs: [role], tmpDir: t.tmp });
      // Workspace: a.js and img.bin. The role copy: everything but its own a.js.
      expect(r).toMatchObject({ linked: 6, already: 0, skipped: 0, final: true, stopped: false });
      for (const rel of ["a.js", "img.bin"]) expect(shared(t.workspace, t.baseline, rel)).toBe(true);
      for (const rel of ["b.js", "moved-cr.txt"]) expect(shared(t.workspace, t.baseline, rel)).toBe(false);
      for (const rel of ["b.js", "sub/c.js", "moved-cr.txt", "img.bin"]) expect(shared(role, t.baseline, rel)).toBe(true);
      expect(shared(role, t.baseline, "a.js")).toBe(false);
      expect(read(role, "a.js")).toBe("role edit\n");
      // Nothing changed for anyone reading the turn.
      expect(hashes(t.workspace)).toEqual(bytes);
      expect(read(t.workspace, "moved-cr.txt")).toBe("a\nb\r\n");
      expect(fs.existsSync(path.join(t.workspace, "sub", "c.js"))).toBe(false);
      expect(keysOf(t.workspace)).toEqual(keys);
      expect(agentChanges(t.baseline, t.workspace, t.folder, false)).toEqual(changes);
      expect(readManifest(t.workspace, "workspace")?.final).toBe(true);
      expect(fs.existsSync(t.tmp)).toBe(false);
      // The starting version is untouched.
      expect(read(t.baseline, "b.js")).toBe("export const b = 1;\n");
      expect(read(t.baseline, "moved-cr.txt")).toBe("a\r\nb\n");

      // Again: nothing more to do.
      const again = await compactTurnCopies({ baseline: t.baseline, workspace: t.workspace, extraDirs: [role], tmpDir: t.tmp });
      expect(again).toMatchObject({ linked: 0, final: true });
      expect(again.already).toBe(4); // the role copy's (the final workspace isn't walked again)
    } finally {
      t.done();
    }
  });

  it("skips what can't be replaced, removes leftovers, keeps the link limit, and stops cleanly", async () => {
    const t = await turn();
    try {
      const bytes = hashes(t.workspace);
      const keys = keysOf(t.workspace);
      // Leftovers of an interrupted run: removed, and never part of the copy.
      write(t.tmp, "0", "leftover");
      // The link limit: the baseline's files have 1 link each, so a limit of 1 links nothing.
      const limited = await compactTurnCopies({ baseline: t.baseline, workspace: t.workspace, tmpDir: t.tmp, maxLinks: 1 });
      expect(limited).toMatchObject({ linked: 0, skipped: 2, final: true });
      expect(fs.existsSync(t.tmp)).toBe(false);
      expect(hashes(t.workspace)).toEqual(bytes);
      expect(keysOf(t.workspace)).toEqual(keys);
    } finally {
      t.done();
    }

    const u = await turn();
    const rename = fs.promises.rename;
    try {
      const bytes = hashes(u.workspace);
      // a.js is open in another program (Windows can't replace it): skipped, the old copy stays.
      const spy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        if (String(to).endsWith("a.js")) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        return rename(from, to);
      });
      const r = await compactTurnCopies({ baseline: u.baseline, workspace: u.workspace, tmpDir: u.tmp });
      spy.mockRestore();
      expect(r).toMatchObject({ linked: 1, skipped: 1, final: true });
      expect(shared(u.workspace, u.baseline, "a.js")).toBe(false);
      expect(shared(u.workspace, u.baseline, "img.bin")).toBe(true);
      expect(hashes(u.workspace)).toEqual(bytes);
      expect(fs.existsSync(u.tmp)).toBe(false);

      // Paused while a run works (here: the first three checks), then it carries on and finishes.
      await takeTurnSnapshot({ folder: u.folder, baseline: u.baseline, workspace: u.workspace });
      let busy = 3;
      const paused = await compactTurnCopies({ baseline: u.baseline, workspace: u.workspace, tmpDir: u.tmp, shouldPause: () => busy-- > 0 });
      expect(busy).toBeLessThan(0);
      expect(paused).toMatchObject({ linked: 5, final: true, stopped: false });

      // Stopping between files: the file list stays the old (not final) one, and still gives the right keys.
      await takeTurnSnapshot({ folder: u.folder, baseline: u.baseline, workspace: u.workspace });
      write(u.workspace, "b.js", "export const b = 2;\n");
      const keys2 = keysOf(u.workspace);
      let calls = 0;
      const stopped = await compactTurnCopies({ baseline: u.baseline, workspace: u.workspace, tmpDir: u.tmp, shouldStop: () => ++calls > 1 });
      expect(stopped).toMatchObject({ stopped: true, final: false });
      expect(readManifest(u.workspace, "workspace")?.final).toBeUndefined();
      expect(keysOf(u.workspace)).toEqual(keys2);
    } finally {
      vi.restoreAllMocks();
      u.done();
    }
  });

  it("leaves a turn without manifests (before Milestone 18) as it is", async () => {
    const t = await turn();
    try {
      fs.rmSync(t.workspace + ".manifest.json");
      const r = await compactTurnCopies({ baseline: t.baseline, workspace: t.workspace, tmpDir: t.tmp });
      expect(r).toMatchObject({ linked: 0, final: false });
      expect(shared(t.workspace, t.baseline, "a.js")).toBe(false);
    } finally {
      t.done();
    }
  });
});

// ---- Through the worker: a VS Code chat with several turns, a try and "Use this version" ----

const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  saved.HANDOFF_LAB_MOCK_DELAY_MS = process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
});
afterAll(() => {
  if (saved.HANDOFF_LAB_MOCK_DELAY_MS === undefined) delete process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  else process.env.HANDOFF_LAB_MOCK_DELAY_MS = saved.HANDOFF_LAB_MOCK_DELAY_MS;
});

const TERMINAL = ["succeeded", "failed", "checks_failed", "cancelled", "budget_exceeded", "step_limit", "time_limit", "paused"];

describe("Milestone 25: the worker compacts finished turns that are no longer in use", () => {
  it("only older turns; Changes, versions, checkpoints, Compare with now, run details and the website's copy are the same", async () => {
    const dataDir = tmpDir("hlab-m25-data-");
    const folder = tmpDir("hlab-m25-chat-");
    write(folder, "package.json", JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
    write(folder, "app.js", "export const a = 1;\n");
    write(folder, "util.js", "export const u = 1;\n");
    write(folder, "notes.txt", "line one\r\nline two\r\n");
    for (let i = 0; i < 30; i++) write(folder, `lib/f${i}.js`, `export const f${i} = ${i};\n`.repeat(20));
    // A file saved within 2 s of a snapshot is copied, not linked (its time can't prove it unchanged):
    // let the project's files settle so the later turns' linking below doesn't depend on timing.
    await new Promise((r) => setTimeout(r, 2100));
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox(() => ({ exitCode: 0, stdout: "ok" }));
    const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" } }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const logs: string[] = [];
    // First without compaction, to record what every view shows.
    let worker: WorkerHandle = startWorker({ db, sandbox, pollMs: 20, dataDir, compactFinishedTurns: false });
    const api = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(base + url, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: (await res.json().catch(() => null)) as any };
    };
    const finished = (runId: string) => waitFor(() => {
      const r = getRun(db, runId);
      return r && TERMINAL.includes(r.status) ? r : undefined;
    }, 20_000, `run ${runId}`);
    const say = async (chat: string, message: string): Promise<RunRow> => {
      const r = await api("POST", `/api/editor/chats/${chat}/messages`, { message });
      expect(r.status).toBe(201);
      return finished(r.json.runId);
    };
    try {
      const started = await api("POST", "/api/editor/chats", { folder, message: "edit app.js", modelId: "mock-editor-v1" });
      const chat = started.json.runId as string;
      const t1 = await finished(chat);
      const t2 = await say(chat, "edit util.js");
      const t3 = await say(chat, "edit app.js");
      const tried = await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "mock-editor-alt-v1" });
      const alt = await finished(tried.json.runId);
      expect((await api("POST", `/api/editor/chats/${chat}/adopt`, { runId: alt.id })).status).toBe(200);
      for (const r of [t1, t2, t3, alt]) expect(r.status).toBe("succeeded");

      // In use: the latest agent turn (t3), its try, and the turn its carried changes came from (t2).
      expect(compactableTurns(db, chat).map((r) => r.id)).toEqual([t1.id]);
      write(folder, "mine.txt", "a file you made after turn 1\n"); // so Compare with now has something to show
      const views = async () => ({
        changes: (await api("GET", `/api/editor/chats/${chat}/changes`)).json,
        options: (await api("GET", `/api/editor/chats/${chat}/options`)).json,
        checkpoints: (await api("GET", `/api/editor/chats/${chat}/checkpoints`)).json,
        since: (await api("GET", `/api/editor/runs/${t1.id}/since`)).json,
        details: (await api("GET", `/api/runs/${t1.id}`)).json.changes,
        t1Changes: changesOfRun(db, paths, getRun(db, t1.id)!, folder, false).files,
        copy: chatCopy(db, paths, chat, []),
        bytes: [t1, t2, t3, alt].map((r) => hashes(r.workspace)),
      });
      const before = await views();
      // Each view really has something to compare (not an error).
      expect(before.t1Changes.map((f: { path: string }) => f.path)).toEqual(["app.js"]);
      expect(before.details.map((c: { path: string }) => c.path)).toEqual(["app.js"]);
      expect(before.changes.files.length).toBeGreaterThan(0);
      expect(before.options).toMatchObject({ turnId: t3.id, adopted: alt.id });
      expect(before.checkpoints.checkpoints).toHaveLength(3);
      expect(before.since.error).toBeUndefined();
      expect(JSON.stringify(before.since)).toContain("mine.txt");
      expect(JSON.stringify(before.copy)).toContain("edited by");

      const done = await compactChat(db, chat, { log: (l) => logs.push(l) });
      expect(done.map((d) => d.runId)).toEqual([t1.id]);
      expect(done[0]).toMatchObject({ final: true, skipped: 0 });
      expect(done[0].linked).toBeGreaterThanOrEqual(33); // package.json, util.js, notes.txt, lib/* (30)
      expect(fs.existsSync(path.join(t1.run_dir, COMPACTED_MARK))).toBe(true);
      expect(shared(t1.workspace, t1.baseline, "lib/f7.js")).toBe(true);
      expect(shared(t1.workspace, t1.baseline, "notes.txt")).toBe(true);
      expect(shared(t1.workspace, t1.baseline, "app.js")).toBe(false); // the agent changed it
      for (const r of [t2, t3, alt]) expect(shared(r.workspace, r.baseline, "lib/f7.js")).toBe(false); // still real copies
      expect(await views()).toEqual(before);

      // Switch back and Use this version still work, and the next message continues from the version in use.
      expect((await api("POST", `/api/editor/chats/${chat}/adopt`, { runId: null })).status).toBe(200);
      expect((await api("POST", `/api/editor/chats/${chat}/adopt`, { runId: alt.id })).status).toBe(200);

      // Now with compaction on (the default): the startup sweep, then after each VS Code run.
      await worker.stop();
      worker = startWorker({ db, sandbox, pollMs: 20, dataDir, log: (l) => logs.push(l) });
      const t4 = await say(chat, "edit util.js");
      expect(t4.status).toBe("succeeded");
      expect(read(t4.workspace, "app.js")).toBe(read(alt.workspace, "app.js")); // carried from the version in use
      // t4 is in use and carried from the try; t2 and t3 (not the version in use) are compacted.
      await waitFor(() => [t2, t3].every((r) => fs.existsSync(path.join(r.run_dir, COMPACTED_MARK))) || undefined, 20_000, "t2 and t3 compacted");
      expect(fs.existsSync(path.join(alt.run_dir, COMPACTED_MARK))).toBe(false);
      expect(fs.existsSync(path.join(t4.run_dir, COMPACTED_MARK))).toBe(false);
      expect(shared(t3.workspace, t3.baseline, "lib/f7.js")).toBe(true);
      expect(hashes(t2.workspace)).toEqual(before.bytes[1]);
      expect(hashes(t3.workspace)).toEqual(before.bytes[2]);
      expect(logs.some((l) => /unchanged file\(s\) now share the turn's starting version/.test(l))).toBe(true);
      // Every later turn of the folder can still link its unchanged files.
      const t5 = await say(chat, "edit app.js");
      expect(JSON.parse(t5.editor_snapshot!).linked).toBeGreaterThan(30);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    }
  }, 60_000); // ~10 s alone; over 20 s when the whole suite runs at once
});
