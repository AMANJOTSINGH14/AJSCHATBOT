import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { createApp } from "../src/server/app";
import { codeStatus, PRESENCE_OPEN_MS, recordPresence } from "../src/server/codeService";
import { getRun, openDb } from "../src/store/db";
import { registerWorker, workerHeartbeat } from "../src/store/queue";
import { startWorker } from "../src/worker/worker";
import { groupCodeChats, spaceFromPath, spacePath } from "../src/web/codeSpace";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 22: the web app's Code space. VS Code chats listed apart from plain chats, the
// "this computer's Runback" and "VS Code: open" signs, a VS Code chat's changes with diffs on the
// web, a follow-up sent from the web, and the Agent picker (Auto / One agent / Team).

const write = (root: string, rel: string, text: string | Buffer) => {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};

let delay: string | undefined;
beforeAll(() => {
  delay = process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
});
afterAll(() => {
  if (delay === undefined) delete process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  else process.env.HANDOFF_LAB_MOCK_DELAY_MS = delay;
});

describe("Chat | Code addresses", () => {
  it("/code is the Code space; everything else is Chat", () => {
    expect(spaceFromPath("/")).toBe("chat");
    expect(spaceFromPath("/code")).toBe("code");
    expect(spaceFromPath("/code/")).toBe("code");
    expect(spaceFromPath("/codes")).toBe("chat");
    expect(spaceFromPath("/admin")).toBe("chat");
    expect(spacePath("code")).toBe("/code");
    expect(spacePath("chat")).toBe("/");
  });

  it("the Code list: projects first, then VS Code chats by folder (open folders first, an open folder with no chat too)", () => {
    const chats = [
      { id: "1", title: "a", status: "succeeded", editor_folder: "C:\\work\\api" },
      { id: "2", title: "b", status: "succeeded", editor_folder: null },
      { id: "3", title: "c", status: "succeeded", editor_folder: "c:\\WORK\\api" },
      { id: "4", title: "d", status: "succeeded", editor_folder: "/home/me/site" },
    ];
    const status = {
      runback: { online: true, lastSeenMsAgo: 1000 },
      folders: [
        { folder: "/home/me/empty", name: "empty", chats: 0, latestAt: null, vscode: { open: true, lastSeenMsAgo: 2000 } },
        { folder: "/home/me/site", name: "site", chats: 1, latestAt: "x", vscode: { open: true, lastSeenMsAgo: 2000 } },
        { folder: "C:\\work\\api", name: "api", chats: 2, latestAt: "y", vscode: { open: false, lastSeenMsAgo: null } },
      ],
    };
    const groups = groupCodeChats(chats, status);
    expect(groups.map((g) => [g.label, g.chats.map((c) => c.id)])).toEqual([
      ["Projects", ["2"]],
      ["empty", []],
      ["site", ["4"]],
      ["api", ["1", "3"]], // the same folder in another letter case is one group (Windows)
    ]);
    // Without the status (people on the hosted service, or before it loads): grouped by the chats alone.
    expect(groupCodeChats(chats, null).map((g) => g.label)).toEqual(["Projects", "api", "site"]);
  });
});

describe("this computer's Runback and VS Code", () => {
  it("online only with a worker that runs VS Code chats; a folder is open for 30 s after VS Code's last report", () => {
    const dataDir = tmpDir("hlab-m22-status-");
    const folder = tmpDir("hlab-m22-open-");
    const db = openDb(appPaths(dataDir).dbFile);
    try {
      expect(codeStatus(db)).toEqual({ runback: { online: false, lastSeenMsAgo: null }, folders: [] });
      // The hosted service's worker (editorRuns: false) never runs VS Code chats: still offline.
      registerWorker(db, "hosted", 1, { editorRuns: false });
      workerHeartbeat(db, "hosted", []);
      expect(codeStatus(db).runback.online).toBe(false);
      registerWorker(db, "local", 2);
      workerHeartbeat(db, "local", []);
      expect(codeStatus(db).runback.online).toBe(true);

      const t = Date.now();
      recordPresence(db, folder, t);
      const real = fs.realpathSync.native(folder);
      expect(codeStatus(db, t + 1000).folders).toEqual([{ folder: real, name: path.basename(real), chats: 0, latestAt: null, vscode: { open: true, lastSeenMsAgo: 1000 } }]);
      // Reports are written at most every 10 s (the extension sends one every 3 s).
      recordPresence(db, folder, t + 5000);
      expect(codeStatus(db, t + 6000).folders[0].vscode.lastSeenMsAgo).toBe(6000);
      recordPresence(db, folder, t + 10_000);
      expect(codeStatus(db, t + 11_000).folders[0].vscode.lastSeenMsAgo).toBe(1000);
      // Closed: an open folder with no chats is no longer listed.
      expect(codeStatus(db, t + 10_000 + PRESENCE_OPEN_MS).folders).toEqual([]);
      expect(() => recordPresence(db, path.join(folder, "missing"))).toThrow();
    } finally {
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    }
  });
});

describe("VS Code chats on the web", () => {
  it("are listed in Code, show their changes with diffs, continue from the web (a fresh snapshot), and keep the Agent choice", async () => {
    const dataDir = tmpDir("hlab-m22-");
    const folder = tmpDir("hlab-m22-folder-");
    execFileSync("git", ["init", "-q", folder], { windowsHide: true });
    write(folder, "package.json", JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
    write(folder, "app.js", "export const a = 1;\n");
    write(folder, "util.js", "export const u = 1;\n");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox(() => ({ exitCode: 0, stdout: "ok" }));
    const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" } }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 20, dataDir });
    // The extension sends its token; the web page doesn't (it can't read engine.json).
    const call = async (method: string, url: string, body?: unknown, token = true) => {
      const res = await fetch(base + url, { method, headers: { ...(token ? { authorization: "Bearer t" } : {}), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null };
    };
    const finished = (runId: string) =>
      waitFor(() => {
        const r = getRun(db, runId);
        return r && ["succeeded", "failed", "checks_failed", "cancelled"].includes(r.status) ? r : undefined;
      }, 8_000, `run ${runId}`).catch((e) => { throw new Error(`${(e as Error).message}: ${JSON.stringify(getRun(db, runId) && { status: getRun(db, runId)!.status, paused: getRun(db, runId)!.paused_reason })}`); });
    const strategy = (runId: string) =>
      (db.prepare(`SELECT payload FROM events WHERE run_id=? AND type='strategy_decided'`).get(runId) as { payload: string } | undefined)?.payload;
    try {
      // A plain chat and a VS Code chat (Agent: One agent).
      const plain = await call("POST", "/api/runs", { task: "Hello there", source: { kind: "chat" }, modelId: "mock-chat-v1" }, false);
      expect(plain.status).toBe(201);
      const started = await call("POST", "/api/editor/chats", { folder, message: "edit app.js and create notes.txt and binary", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(started.status).toBe(201);
      const chat = started.json.runId as string;
      const t1 = await finished(chat);
      expect(t1.status).toBe("succeeded");
      expect(JSON.parse(t1.settings).orchestration).toBe("direct");
      expect(strategy(chat)).toContain("You chose the direct path (one agent).");
      await finished(plain.json.runId);

      // The list: Chat holds the plain chat, Code the VS Code chat with its folder.
      const list = (await call("GET", "/api/chats", undefined, false)).json as Array<{ id: string; space: string; editor_folder: string | null }>;
      expect(list.find((c) => c.id === plain.json.runId)).toMatchObject({ space: "chat", editor_folder: null });
      expect(list.find((c) => c.id === chat)).toMatchObject({ space: "code", editor_folder: t1.editor_folder });

      // Status: this test's worker runs VS Code chats; the folder isn't open in VS Code until it reports.
      let st = (await call("GET", "/api/code/status", undefined, false)).json;
      expect(st.runback.online).toBe(true);
      expect(st.folders).toEqual([expect.objectContaining({ folder: t1.editor_folder, chats: 1, vscode: { open: false, lastSeenMsAgo: null } })]);
      expect((await call("POST", "/api/editor/presence", { folder }, false)).status).toBe(401); // the extension's token only
      expect((await call("POST", "/api/editor/presence", { folder })).status).toBe(200);
      st = (await call("GET", "/api/code/status", undefined, false)).json;
      expect(st.folders[0].vscode.open).toBe(true);

      // The changes, as the web shows them: a diff per text file, binary files named only.
      const changes = (await call("GET", `/api/code/chats/${chat}/changes`, undefined, false)).json;
      expect(changes).toMatchObject({ chatId: chat, folder: t1.editor_folder, runId: chat });
      const byPath: Record<string, any> = Object.fromEntries((changes.files as Array<{ path: string }>).map((f) => [f.path, f]));
      expect(byPath["app.js"]).toMatchObject({ change: "modified", binary: false, yours: "ready", cut: false });
      expect(byPath["app.js"].patch).toContain("@@ -1,1 +1,2 @@\n export const a = 1;\n+// edited by mock-editor-v1\n");
      expect(byPath["notes.txt"]).toMatchObject({ change: "added", yours: "ready" });
      const bin = Object.values(byPath).find((f: any) => f.binary) as any;
      expect(bin).toMatchObject({ binary: true, patch: null });
      expect(await call("GET", `/api/code/chats/${plain.json.runId}/changes`, undefined, false)).toEqual({ status: 400, json: { error: "That chat was not started from VS Code." } });
      expect((await call("GET", "/api/code/chats/nope/changes", undefined, false)).status).toBe(404);

      // You apply app.js in VS Code and change util.js yourself: the web says so.
      const agentApp = fs.readFileSync(path.join(t1.workspace, "app.js"), "utf8");
      write(folder, "app.js", agentApp);
      write(folder, "notes.txt", "my own notes\n");
      const after = (await call("GET", `/api/code/chats/${chat}/changes`, undefined, false)).json.files as Array<{ path: string; yours: string }>;
      expect(Object.fromEntries(after.map((f) => [f.path, f.yours]))).toMatchObject({ "app.js": "applied", "notes.txt": "changed" });

      // The Agent picker on an open chat: Team from the next message on (a wrong value is refused).
      expect((await call("POST", `/api/editor/chats/${chat}/agent`, { orchestration: "crowd" })).status).toBe(400);
      expect((await call("POST", `/api/editor/chats/${chat}/agent`, { orchestration: "team" }, false)).status).toBe(401);
      expect((await call("POST", `/api/editor/chats/${chat}/agent`, { orchestration: "team" })).json).toEqual({ orchestration: "team" });
      expect((await call("GET", `/api/editor/chats/${chat}`)).json.orchestration).toBe("team");

      // A follow-up sent from the WEB (no token): it runs like a message sent in VS Code, starting from a
      // fresh snapshot of the folder's saved files (util.js as you saved it), and keeps Team.
      write(folder, "util.js", "export const u = 'saved after turn 1';\n");
      const sent = await call("POST", `/api/runs/${chat}/messages`, { message: "edit util.js please" }, false);
      expect(sent.status).toBe(201);
      const t2 = await finished(sent.json.runId);
      expect(t2.editor_folder).toBe(t1.editor_folder);
      expect(t2.editor_snapshot).toBeTruthy();
      expect(fs.readFileSync(path.join(t2.baseline, "util.js"), "utf8")).toBe("export const u = 'saved after turn 1';\n");
      expect(JSON.parse(t2.settings).orchestration).toBe("team");
      // Team was asked for, so the "commands run in your shell → one agent" rule didn't apply; this scripted
      // mock can only play one agent, which is the reason given (a real model would get the team).
      expect(strategy(t2.id)).toMatch(/scripted mock can only play a single agent/);
      // VS Code sees the web's message as the chat's latest turn.
      const view = (await call("GET", `/api/editor/chats/${chat}`)).json;
      expect(view.turns.map((t: { id: string }) => t.id)).toEqual([chat, t2.id]);

      // Agent: Auto on a VS Code chat = one agent (commands run in your shell, so two agents would ask twice).
      const auto = await call("POST", "/api/editor/chats", { folder, message: "edit app.js and util.js so that both of them also export a default object", modelId: "mock-editor-v1" });
      const t3 = await finished(auto.json.runId);
      expect(JSON.parse(t3.settings).orchestration).toBe("auto");
      expect(strategy(t3.id)).toMatch(/Commands run in your shell and you approve each one, so one agent does the work/);

      // A command waiting for approval in a VS Code chat can be approved from the web (no token), like in VS Code.
      const asks = await call("POST", `/api/runs/${t3.id}/messages`, { message: "run the test suite" }, false);
      expect(asks.status).toBe(201);
      const pending = await waitFor(() => db.prepare(`SELECT id FROM approvals WHERE run_id=? AND status='pending'`).get(asks.json.runId) as { id: number } | undefined, 8_000, "an approval request");
      expect(getRun(db, asks.json.runId)!.status).toBe("awaiting_approval");
      expect((await call("POST", `/api/approvals/${pending.id}`, { decision: "approved" }, false)).status).toBe(200);
      expect((await finished(asks.json.runId)).status).toBe("succeeded");
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    }
  });
});
