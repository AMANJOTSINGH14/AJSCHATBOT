import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { contentKey, textKey } from "../src/core/contentKey";
import { agentChanges, compareWithTested, fingerprint, listFolderFiles, takeTurnSnapshot } from "../src/core/editorSnapshot";
import { createApp } from "../src/server/app";
import { DockerSandbox } from "../src/sandbox/docker";
import { getRun, listCheckpoints, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 17: the engine side of the VS Code extension.

const write = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
const gitInit = (dir: string) => execFileSync("git", ["init", "-q", dir], { windowsHide: true });

let delay: string | undefined;
beforeAll(() => {
  delay = process.env.HANDOFF_LAB_MOCK_DELAY_MS;
});
afterAll(() => {
  if (delay === undefined) delete process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  else process.env.HANDOFF_LAB_MOCK_DELAY_MS = delay;
});

describe("content keys", () => {
  it("treat CRLF and LF text as equal, binary byte for byte", () => {
    expect(contentKey(Buffer.from("a\r\nb\r\n"))).toBe(contentKey(Buffer.from("a\nb\n")));
    expect(textKey("a\nb")).toBe(contentKey(Buffer.from("a\r\nb")));
    expect(contentKey(Buffer.from("a\nb"))).not.toBe(contentKey(Buffer.from("a\nc")));
    expect(contentKey(Buffer.from([0, 13, 10]))).not.toBe(contentKey(Buffer.from([0, 10])));
    expect(contentKey(Buffer.from([0, 1]))).toMatch(/^b:/);
  });
});

describe("folder snapshots", () => {
  it("in a Git repo copy exactly Git's project files (ignored files, node_modules and the data dir left out)", () => {
    const dir = tmpDir("hlab-editor-git-");
    try {
      gitInit(dir);
      write(dir, ".gitignore", ".env\ndist/\ncoverage/\n");
      write(dir, "app.js", "a\n");
      write(dir, "sub/b.js", "b\n");
      write(dir, ".env", "SECRET=1\n");
      write(dir, "dist/x.js", "built\n");
      write(dir, "node_modules/m/index.js", "m\n");
      write(dir, ".data/runs/r/x.txt", "app data\n");
      const listing = listFolderFiles(dir, { exclude: [path.join(dir, ".data")] });
      expect(listing.git).toBe(true);
      expect(listing.files).toEqual([".gitignore", "app.js", "sub/b.js"]);
      // Non-Git folder: every file except .git/node_modules and the excluded data dir.
      const plain = tmpDir("hlab-editor-plain-");
      write(plain, "a.txt", "1");
      write(plain, "node_modules/x.js", "2");
      write(plain, "data/x", "3");
      expect(listFolderFiles(plain, { exclude: [path.join(plain, "data")] })).toMatchObject({ git: false, files: ["a.txt"] });
      rmrf(plain);
    } finally {
      rmrf(dir);
    }
  });

  it("carry the agent's unapplied changes forward only for files you didn't touch; never merge", async () => {
    const root = tmpDir("hlab-editor-carry-");
    try {
      const folder = path.join(root, "folder");
      const prevBase = path.join(root, "prev", "baseline");
      const prevWork = path.join(root, "prev", "workspace");
      for (const d of [folder, prevBase, prevWork]) {
        write(d, "a.js", "a1\n");
        write(d, "c.js", "c1\n");
        write(d, "d.js", "d1\n");
        write(d, "e.js", "e1\n");
      }
      // The agent's previous turn: changed a, c, d, e, created new.txt, deleted nothing else.
      write(prevWork, "a.js", "a-agent\n");
      write(prevWork, "c.js", "c-agent\n");
      write(prevWork, "d.js", "d-agent\n");
      fs.rmSync(path.join(prevWork, "e.js"));
      write(prevWork, "new.txt", "new\n");
      // Since then: you edited c.js, applied new.txt (CRLF: still the same text), saved nothing else.
      write(folder, "c.js", "c-yours\n");
      write(folder, "new.txt", "new\r\n");
      const baseline = path.join(root, "turn2", "baseline");
      const workspace = path.join(root, "turn2", "workspace");
      const r = await takeTurnSnapshot({ folder, baseline, workspace, previous: { runId: "prev", baseline: prevBase, workspace: prevWork }, discarded: new Set(["d.js"]) });
      expect(r.carried.sort()).toEqual(["a.js", "e.js"]);
      expect(r.dropped).toEqual([{ path: "c.js", reason: "you changed this file after the agent's turn" }]);
      expect(r.alreadyApplied).toEqual(["new.txt"]);
      expect(r.discarded).toEqual(["d.js"]);
      // The frozen baseline is exactly your saved files; the workspace adds only the carried changes.
      expect(read(baseline, "a.js")).toBe("a1\n");
      expect(read(baseline, "c.js")).toBe("c-yours\n");
      expect(read(workspace, "a.js")).toBe("a-agent\n");
      expect(fs.existsSync(path.join(workspace, "e.js"))).toBe(false);
      expect(read(workspace, "c.js")).toBe("c-yours\n");
      expect(read(workspace, "d.js")).toBe("d1\n");
      expect(r.files).toBe(5);
    } finally {
      rmrf(root);
    }
  });

  it("don't offer files the agent created where the project's rules say they don't belong", async () => {
    const root = tmpDir("hlab-editor-ignored-");
    try {
      const folder = path.join(root, "folder");
      gitInit(folder);
      write(folder, ".gitignore", "coverage/\n");
      write(folder, "a.js", "1\n");
      const base = path.join(root, "b");
      const work = path.join(root, "w");
      await takeTurnSnapshot({ folder, baseline: base, workspace: work });
      write(work, "coverage/report.txt", "x");
      write(work, "a.js", "2\n");
      expect(agentChanges(base, work, folder, true).map((c) => c.path)).toEqual(["a.js"]);
    } finally {
      rmrf(root);
    }
  });

  it("compare your saved files with a tested fingerprint (unsaved editors only when sent)", () => {
    const folder = tmpDir("hlab-editor-cmp-");
    try {
      write(folder, "a.js", "1\n");
      write(folder, "b.js", "2\n");
      const tested = fingerprint(folder, folder, false);
      expect(compareWithTested(folder, tested)).toEqual({ match: true, differ: [], onlyYours: [], onlyTested: [] });
      write(folder, "a.js", "1\r\n"); // line endings only
      expect(compareWithTested(folder, tested).match).toBe(true);
      write(folder, "b.js", "changed\n");
      write(folder, "c.js", "new\n");
      fs.rmSync(path.join(folder, "a.js"));
      expect(compareWithTested(folder, tested)).toEqual({ match: false, differ: ["b.js"], onlyYours: ["c.js"], onlyTested: ["a.js"] });
      expect(compareWithTested(folder, tested, { overrides: { "b.js": textKey("2\n"), "c.js": null, "a.js": textKey("1\n") } }).match).toBe(true);
    } finally {
      rmrf(folder);
    }
  });
});

/** Raw HTTP, so Host and Origin can be set like a browser would. */
function request(base: string, method: string, url: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; json: any; buf: Buffer }> {
  const u = new URL(url, base);
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { ...(data ? { "content-type": "application/json", "content-length": String(data.length) } : {}), ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          let json: unknown = null;
          try {
            json = JSON.parse(buf.toString("utf8"));
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode ?? 0, json, buf });
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

describe("local server guard", () => {
  it("refuses other websites and foreign Host names; the editor routes need the token", async () => {
    const dataDir = tmpDir("hlab-guard-");
    const db = openDb(appPaths(dataDir).dbFile);
    const server = createApp(db, appPaths(dataDir), new FakeSandbox(), undefined, { guard: { token: "secret-token" } }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect((await request(base, "GET", "/api/status")).status).toBe(200);
      expect((await request(base, "GET", "/api/status", { host: "evil.example:80" })).status).toBe(403); // DNS rebinding
      expect((await request(base, "GET", "/api/status", { origin: "https://evil.example" })).status).toBe(403);
      expect((await request(base, "POST", "/api/runs", { origin: "null" }, {})).status).toBe(403);
      expect((await request(base, "GET", "/api/status", { host: "localhost:5318", origin: "http://localhost:5318" })).status).toBe(200); // web app / dev proxy
      expect((await request(base, "GET", "/api/editor/ping")).status).toBe(401);
      expect((await request(base, "GET", "/api/editor/ping", { authorization: "Bearer wrong" })).status).toBe(401);
      expect((await request(base, "GET", "/api/editor/ping", { authorization: "Bearer secret-token" })).status).toBe(200);
    } finally {
      server.close();
      db.close();
      rmrf(dataDir);
    }
    // Without the guard (hosted, older callers) the editor routes don't exist.
    const db2 = openDb(":memory:");
    const plain = createApp(db2, appPaths(tmpDir("hlab-noguard-")), new FakeSandbox()).listen(0, "127.0.0.1");
    await new Promise((r) => plain.once("listening", r));
    try {
      expect((await request(`http://127.0.0.1:${(plain.address() as AddressInfo).port}`, "GET", "/api/editor/ping")).status).toBe(404);
    } finally {
      plain.close();
    }
  });
});

describe("editor chats through the app and worker", () => {
  it("snapshot per turn, changes with your file states, carry/drop, discard, tested vs yours, re-run checks", async () => {
    process.env.HANDOFF_LAB_MOCK_DELAY_MS = "20";
    const dataDir = tmpDir("hlab-editor-app-");
    const folder = tmpDir("hlab-editor-folder-");
    gitInit(folder);
    write(folder, ".gitignore", ".env\n");
    write(folder, ".env", "TOKEN=abc\n");
    write(folder, "package.json", JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
    write(folder, "app.js", "export const a = 1;\n");
    write(folder, "util.js", "export const u = 1;\n");
    write(folder, "lib.js", "export const l = 1;\n");
    write(folder, "test/app.test.js", "// test\n");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox(() => ({ exitCode: 0, stdout: "ok" }));
    const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" } }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 25, dataDir });
    const auth = { authorization: "Bearer t" };
    const api = (method: string, url: string, body?: unknown) => request(base, method, url, auth, body);
    const finished = async (runId: string) =>
      waitFor(() => {
        const r = getRun(db, runId);
        return r && ["succeeded", "failed", "checks_failed", "cancelled"].includes(r.status) ? r : undefined;
      }, 20_000, `run ${runId}`);
    try {
      const info = await api("GET", `/api/editor/folder-info?folder=${encodeURIComponent(folder)}`);
      expect(info.json).toMatchObject({ files: 6, git: true, large: false });

      // Turn 1: the agent edits three files and creates one.
      const started = await api("POST", "/api/editor/chats", { folder, message: "edit app.js util.js lib.js and create notes.txt", modelId: "mock-editor-v1" });
      expect(started.status).toBe(201);
      const chat = started.json.runId as string;
      const t1 = await finished(chat);
      expect(t1.status).toBe("succeeded");
      expect(t1.editor_folder).toBe(fs.realpathSync.native(folder));
      expect(listCheckpoints(db, chat)).toEqual([]); // no per-step checkpoints for editor chats

      const progress = await api("GET", `/api/editor/runs/${chat}/progress?afterSeq=0`);
      const types = (progress.json.events as Array<{ type: string }>).map((e) => e.type);
      expect(types).toEqual(expect.arrayContaining(["editor_snapshot_started", "editor_snapshot", "check_result", "tested_recorded"]));
      expect(progress.json).toMatchObject({ terminal: true, staleAfterMs: 10_000 });
      // The secret .env (git-ignored) never reached the copy.
      expect(fs.existsSync(path.join(t1.baseline, ".env"))).toBe(false);

      const ch1 = await api("GET", `/api/editor/chats/${chat}/changes`);
      expect(ch1.json.applyAllowed).toBe(true);
      expect(ch1.json.files.map((f: { path: string; change: string; disk: string }) => [f.path, f.change, f.disk])).toEqual([
        ["app.js", "modified", "base"],
        ["lib.js", "modified", "base"],
        ["notes.txt", "added", "base"], // not in your folder yet = still the turn's starting state
        ["util.js", "modified", "base"],
      ]);
      const agentApp = await api("GET", `/api/editor/runs/${chat}/file?path=app.js&side=agent`);
      expect(agentApp.buf.toString()).toBe("export const a = 1;\n// edited by mock-editor-v1\n");
      expect((await api("GET", `/api/editor/runs/${chat}/file?path=app.js&side=base`)).buf.toString()).toBe("export const a = 1;\n");
      expect((await api("GET", `/api/editor/runs/${chat}/file?path=../x&side=base`)).status).toBe(400);

      // What was tested: the agent's version. Your folder (nothing applied yet) differs.
      let cmp = await api("POST", `/api/editor/chats/${chat}/compare-tested`, {});
      expect(cmp.json.tested).toMatchObject({ kind: "agent", verdict: "verified", label: "after the agent" });
      expect(cmp.json.comparison).toMatchObject({ match: false, differ: ["app.js", "lib.js", "util.js"], onlyTested: ["notes.txt"] });

      // You apply app.js and notes.txt (as the extension would), edit util.js yourself, leave lib.js.
      write(folder, "app.js", agentApp.buf.toString());
      write(folder, "notes.txt", (await api("GET", `/api/editor/runs/${chat}/file?path=notes.txt&side=agent`)).buf.toString());
      write(folder, "util.js", "export const u = 'mine';\n");
      cmp = await api("POST", `/api/editor/chats/${chat}/compare-tested`, {});
      expect(cmp.json.comparison).toMatchObject({ match: false, differ: ["lib.js", "util.js"], onlyYours: [], onlyTested: [] });
      const ch2 = await api("GET", `/api/editor/chats/${chat}/changes`);
      expect(Object.fromEntries(ch2.json.files.map((f: { path: string; disk: string }) => [f.path, f.disk]))).toEqual({ "app.js": "agent", "lib.js": "base", "notes.txt": "agent", "util.js": "other" });

      // Turn 2: lib.js is continued (untouched), util.js is dropped (you changed it), app/notes already applied.
      const sent = await api("POST", `/api/editor/chats/${chat}/messages`, { message: "edit app.js please" });
      expect(sent.status).toBe(201);
      const t2 = await finished(sent.json.runId);
      const snap = JSON.parse(t2.editor_snapshot!);
      expect(snap.carried).toEqual(["lib.js"]);
      expect(snap.dropped).toEqual([{ path: "util.js", reason: "you changed this file after the agent's turn" }]);
      expect(snap.alreadyApplied.sort()).toEqual(["app.js", "notes.txt"]);
      expect(read(t2.baseline, "util.js")).toBe("export const u = 'mine';\n");
      const ch3 = await api("GET", `/api/editor/chats/${chat}/changes`);
      expect(ch3.json.files.map((f: { path: string; carried: boolean }) => [f.path, f.carried])).toEqual([["app.js", false], ["lib.js", true]]);

      // Discard lib.js: hidden now, not continued next turn; the folder is untouched.
      expect((await api("POST", `/api/editor/chats/${chat}/discard`, { paths: ["lib.js"] })).status).toBe(200);
      expect((await api("GET", `/api/editor/chats/${chat}/changes`)).json.files.map((f: { path: string }) => f.path)).toEqual(["app.js"]);
      expect(read(folder, "lib.js")).toBe("export const l = 1;\n");

      // Re-run checks on your saved files: no model, its own fingerprint; your folder now matches it.
      const recheck = await api("POST", `/api/editor/chats/${chat}/recheck`, {});
      expect(recheck.status).toBe(202);
      const t3 = await finished(recheck.json.runId);
      expect(t3).toMatchObject({ status: "succeeded", check_only: 1, model_calls: 0, cost_usd: 0 });
      cmp = await api("POST", `/api/editor/chats/${chat}/compare-tested`, {});
      expect(cmp.json.tested).toMatchObject({ kind: "yours", verdict: "verified", runId: t3.id });
      expect(cmp.json.comparison.match).toBe(true);
      // The changes list still shows the latest AGENT turn's work (re-check turns change nothing).
      expect((await api("GET", `/api/editor/chats/${chat}/changes`)).json.runId).toBe(t2.id);

      // The next agent turn after a re-check still continues from the agent's turn (lib.js was discarded).
      const t4id = (await api("POST", `/api/editor/chats/${chat}/messages`, { message: "edit util.js" })).json.runId;
      const t4 = await finished(t4id);
      // app.js (turn 2's unapplied, untouched change) is continued; the discarded lib.js is not.
      expect(JSON.parse(t4.editor_snapshot!)).toMatchObject({ fromRunId: t2.id, carried: ["app.js"], discarded: ["lib.js"] });

      // Busy chat: discard / re-check refused.
      db.prepare("UPDATE runs SET status='running' WHERE id=?").run(t4id);
      expect((await api("POST", `/api/editor/chats/${chat}/recheck`, {})).status).toBe(409);
      expect((await api("POST", `/api/editor/chats/${chat}/discard`, { paths: ["util.js"] })).status).toBe(409);
      db.prepare("UPDATE runs SET status='succeeded' WHERE id=?").run(t4id);

      // The folder's chats.
      const list = await api("GET", `/api/editor/chats?folder=${encodeURIComponent(folder)}`);
      expect(list.json).toEqual([expect.objectContaining({ id: chat, latestId: t4id, turns: 4 })]);
      const view = await api("GET", `/api/editor/chats/${chat}`);
      expect(view.json.turns.map((t: { checkOnly: boolean }) => t.checkOnly)).toEqual([false, false, true, false]);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    }
  }, 60_000);

  it("a turn without checks is 'not tested', never an older result", async () => {
    process.env.HANDOFF_LAB_MOCK_DELAY_MS = "20";
    const dataDir = tmpDir("hlab-editor-nt-");
    const folder = tmpDir("hlab-editor-nt-folder-");
    write(folder, "notes.md", "hi\n");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox();
    const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" } }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 25, dataDir });
    try {
      const r = await request(base, "POST", "/api/editor/chats", { authorization: "Bearer t" }, { folder, message: "edit notes.md", modelId: "mock-editor-v1" });
      await waitFor(() => getRun(db, r.json.runId)?.status === "succeeded", 20_000);
      const cmp = await request(base, "POST", `/api/editor/chats/${r.json.runId}/compare-tested`, { authorization: "Bearer t" }, {});
      expect(cmp.json).toEqual({ tested: null, comparison: null });
      // Re-run checks on a project without any checks: "not tested", never "passed".
      const rc = await request(base, "POST", `/api/editor/chats/${r.json.runId}/recheck`, { authorization: "Bearer t" }, {});
      const done = await waitFor(() => (getRun(db, rc.json.runId)?.status === "succeeded" ? getRun(db, rc.json.runId) : undefined), 20_000);
      expect(done!.final_text).toMatch(/No checks found/);
      expect(done!.tested).toBeNull();
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    }
  }, 40_000);
});

const docker = await new DockerSandbox().status();

describe.skipIf(!docker.available)("re-run checks in the real Docker sandbox", () => {
  it("runs the project's own tests on a snapshot of your saved files", async () => {
    const dataDir = tmpDir("hlab-editor-docker-");
    const folder = tmpDir("hlab-editor-docker-folder-");
    write(folder, "package.json", JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test" } }));
    write(folder, "sum.js", "export const sum = (a, b) => a + b;\n");
    write(folder, "test/sum.test.js", "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from '../sum.js';\ntest('sum', () => assert.equal(sum(1, 2), 3));\n");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new DockerSandbox();
    const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" } }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 50, dataDir });
    const api = (method: string, url: string, body?: unknown) => request(base, method, url, { authorization: "Bearer t" }, body);
    try {
      const chat = (await api("POST", "/api/editor/chats", { folder, message: "hello", modelId: "mock-editor-v1" })).json.runId;
      await waitFor(() => getRun(db, chat)?.status === "succeeded", 30_000);
      const pass = (await api("POST", `/api/editor/chats/${chat}/recheck`, {})).json.runId;
      const p = await waitFor(() => (["succeeded", "checks_failed"].includes(getRun(db, pass)!.status) ? getRun(db, pass) : undefined), 90_000);
      expect(p!.status).toBe("succeeded");
      // Break the code in your folder: the re-check fails on YOUR files.
      write(folder, "sum.js", "export const sum = (a, b) => a - b;\n");
      const fail = (await api("POST", `/api/editor/chats/${chat}/recheck`, {})).json.runId;
      const f = await waitFor(() => (["succeeded", "checks_failed"].includes(getRun(db, fail)!.status) ? getRun(db, fail) : undefined), 90_000);
      expect(f!.status).toBe("checks_failed");
      const cmp = await api("POST", `/api/editor/chats/${chat}/compare-tested`, {});
      expect(cmp.json.tested).toMatchObject({ kind: "yours", verdict: "checks_failed" });
      expect(cmp.json.comparison.match).toBe(true);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    }
  }, 200_000);
});
