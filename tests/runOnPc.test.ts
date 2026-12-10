import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { hostedService } from "../src/hosted/service";
import { LinkClient } from "../src/link/client";
import { runLinkCommand } from "../src/link/commands";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 24: every Code task runs on the person's own linked computer, also when it starts in the
// browser. Two accounts, each with its own "PC" (own data folder, worker, projects folder and a
// sandbox that records every check it runs). From each account's browser API: a task in an existing
// folder (a command approved from the browser, the automatic checks) and a new project saved on
// that PC. Then: where everything ran, what each account can see, what the PC refuses, and offline.

const origin = "https://chat.example.test";

let delay: string | undefined;
beforeAll(() => {
  delay = process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
});
afterAll(() => {
  if (delay === undefined) delete process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  else process.env.HANDOFF_LAB_MOCK_DELAY_MS = delay;
});

type Call = { argv: string[]; workspace: string };

describe("Code runs on your own computer", () => {
  it("two accounts, two linked PCs: tasks from the browser run only on the selected PC; each account sees only its own", async () => {
    const cleanup: Array<() => Promise<void> | void> = [];
    try {
      // ---- the website (its own sandbox records anything it would run: nothing, for Code)
      const site = tmpDir("hlab-m24-site-");
      cleanup.push(() => rmrf(site));
      fs.writeFileSync(path.join(site, "index.html"), "<html><head></head><body></body></html>");
      const siteCalls: Call[] = [];
      const siteSandbox = new FakeSandbox((argv, o) => (siteCalls.push({ argv, workspace: o.workspace }), { exitCode: 0 }));
      const service = hostedService({ directory: path.join(site, "hosted"), webDir: site, origin, models: ["mock-chat-v1"], sandbox: siteSandbox,
        limits: { userDailyUsd: 10, serviceUsd: 100, parallel: 2, callsPerMinute: 500 }, adminEmail: "owner@example.com",
        link: { onlineMs: 1500, maxWaitMs: 400 } });
      const web = service.app.listen(0, "127.0.0.1");
      await once(web, "listening");
      cleanup.unshift(async () => { web.close(); web.closeAllConnections(); await service.close(); });
      const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
      type Who = { cookie: string; id: string };
      const request = async (route: string, who: Who, method = "GET", body?: unknown) => {
        const r = await fetch(base + route, { method, headers: { origin, "content-type": "application/json", cookie: who.cookie, "X-Runback-Account": who.id }, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await r.text();
        return { status: r.status, json: text ? JSON.parse(text) : null };
      };
      const signup = async (email: string): Promise<Who> => {
        const r = await fetch(base + "/account/signup", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ email, password: "a good password" }) });
        const cookie = r.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
        const html = await (await fetch(base + "/", { headers: { cookie } })).text();
        return { cookie, id: JSON.parse(html.match(/window\.runbackAccount=(.*?);<\/script>/)![1]).id };
      };
      /** What the browser does: send a request to the computer, wait for its answer. */
      const relay = async (who: Who, computerId: string, body: Record<string, unknown>) => {
        const sent = await request(`/api/link/computers/${computerId}/commands`, who, "POST", body);
        if (sent.status !== 202) return { status: sent.status, error: sent.json?.error as string, result: null as Record<string, unknown> | null };
        for (let i = 0; i < 200; i++) {
          const r = await request(`/api/link/commands/${sent.json.id}`, who);
          if (r.json.status === "done") return { status: 200, error: null, result: r.json.result as Record<string, unknown> };
          if (r.json.status === "failed") return { status: 400, error: r.json.error as string, result: null };
          await new Promise((res) => setTimeout(res, 50));
        }
        throw new Error("no answer from the computer");
      };
      const until = async <T>(fn: () => Promise<T | undefined | null | false>, label: string, ms = 15_000): Promise<T> => {
        const start = Date.now();
        for (;;) {
          const v = await fn();
          if (v) return v as T;
          if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
          await new Promise((r) => setTimeout(r, 50));
        }
      };

      // ---- two PCs
      const makePc = async (label: string) => {
        const dataDir = tmpDir(`hlab-m24-${label}-data-`);
        const projectsDir = tmpDir(`hlab-m24-${label}-projects-`);
        const folder = fs.realpathSync.native(tmpDir(`hlab-m24-${label}-api-`));
        cleanup.push(() => { rmrf(dataDir); rmrf(projectsDir); rmrf(folder); });
        execFileSync("git", ["init", "-q", folder], { windowsHide: true });
        fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: `api-${label}`, scripts: { test: "node --test" } }));
        // Running app.js leaves a marker in the folder it runs in: that shows where a command ran.
        fs.writeFileSync(path.join(folder, "app.js"), `require("fs").writeFileSync("ran-here.txt", "${label}\\n");\n`);
        fs.writeFileSync(path.join(folder, "util.js"), "exports.u = 1;\n");
        fs.writeFileSync(path.join(folder, "util.test.js"), 'const test = require("node:test");\ntest("u", () => {});\n');
        fs.mkdirSync(path.join(projectsDir, "old-site")); // a project that's already in its projects folder
        const paths = appPaths(dataDir);
        const db = openDb(paths.dbFile);
        const calls: Call[] = [];
        const sandbox = new FakeSandbox((argv, o) => (calls.push({ argv, workspace: o.workspace }), { exitCode: 0, stdout: "ok" }));
        const link = new LinkClient({ db, paths, pollWaitMs: 300, syncEveryMs: 100, fullRefreshMs: 500, projectsDir });
        const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" }, link }).listen(0, "127.0.0.1");
        await once(server, "listening");
        const worker = startWorker({ db, sandbox, pollMs: 20, dataDir });
        cleanup.unshift(async () => { await link.stop(); await worker.stop(); server.close(); db.close(); });
        const lbase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const engine = async (method: string, route: string, body?: unknown) => {
          const r = await fetch(lbase + route, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
          return { status: r.status, json: (await r.json()) as any };
        };
        // VS Code has the folder open (its heartbeat): the PC offers it although it has no chats yet.
        expect((await engine("POST", "/api/editor/presence", { folder })).status).toBe(200);
        const finished = (runId: string) =>
          waitFor(() => {
            const r = getRun(db, runId);
            return r && ["succeeded", "failed", "checks_failed", "cancelled"].includes(r.status) ? r : undefined;
          }, 20_000, `run ${runId} on ${label}`);
        return { label, dataDir, projectsDir, folder, paths, db, calls, link, engine, finished };
      };
      const a = await makePc("A");
      const b = await makePc("B");

      // ---- two accounts, each links its own PC
      await signup("owner@example.com"); // the admin (first account)
      const ana = await signup("ana@example.com");
      const ben = await signup("ben@example.com");
      const linkPc = async (who: Who, pc: typeof a, name: string) => {
        const code = (await request("/api/link/codes", who, "POST", {})).json.code as string;
        const linked = await pc.engine("POST", "/api/editor/link", { address: base, code, mode: "continue", name });
        expect(linked.json.linked).toBe(true);
        return until(async () => (await request("/api/link/computers", who)).json.computers.find((c: any) => c.online && c.info.folders?.length) as any, `${name} online`);
      };
      const pcA = await linkPc(ana, a, "Ana's laptop");
      const pcB = await linkPc(ben, b, "Ben's desktop");

      // What each account's browser sees: only its own computer, and the folders THAT computer offers.
      const anaList = (await request("/api/link/computers", ana)).json.computers as any[];
      expect(anaList.map((c) => c.name)).toEqual(["Ana's laptop"]);
      expect(pcA.info.projectsDir).toBe(path.resolve(a.projectsDir));
      const offered = pcA.info.folders as Array<{ folder: string; from: string; vscodeOpen: boolean }>;
      expect(offered).toEqual(expect.arrayContaining([
        expect.objectContaining({ folder: a.folder, from: "vscode", vscodeOpen: true }),
        expect.objectContaining({ folder: path.join(path.resolve(a.projectsDir), "old-site"), from: "projects" }),
      ]));
      expect(offered.some((f) => f.folder.toLowerCase() === b.folder.toLowerCase())).toBe(false);
      expect((await request(`/api/link/computers/${pcB.id}/chats/x`, ana)).status).toBe(404);
      expect((await relay(ana, pcB.id, { kind: "newChat", folder: b.folder, message: "edit util.js" })).status).toBe(404);
      expect((await relay(ben, pcA.id, { kind: "newProject", name: "x", message: "create a.txt" })).status).toBe(404);
      // A folder the PC doesn't offer: refused by the website, and by the PC itself if it got that far.
      expect((await relay(ana, pcA.id, { kind: "newChat", folder: b.folder, message: "edit util.js" })).status).toBe(400);
      await expect(runLinkCommand(a.db, a.paths, "continue", { id: 1, kind: "newChat", payload: { folder: b.folder, message: "hi" } }, { projectsDir: a.projectsDir })).rejects.toThrow(/doesn't offer that folder/);
      for (const name of ["../escape", "a/b", "a\\b", "C:\\Windows", ".hidden", "con", ""]) {
        await expect(runLinkCommand(a.db, a.paths, "continue", { id: 1, kind: "newProject", payload: { name, message: "hi" } }, { projectsDir: a.projectsDir }), name).rejects.toThrow();
      }
      expect(fs.readdirSync(a.projectsDir)).toEqual(["old-site"]);
      // People's Code tasks never run on the website itself.
      expect((await request("/api/runs", ana, "POST", { task: "Fix it", source: { kind: "fixture", name: "hello-service" }, modelId: "mock-chat-v1" })).status).toBe(400);

      // ---- each account: a task in its PC's existing folder, from the browser (Team asked for; commands on that PC)
      const existingFolderTask = async (who: Who, pc: typeof a, computer: any) => {
        const started = await relay(who, computer.id, { kind: "newChat", folder: pc.folder, message: "edit util.js and run app.js", modelId: "mock-editor-v1", orchestration: "team", commands: "computer" });
        expect(started.status, String(started.error)).toBe(200);
        const chatId = String(started.result!.chatId);
        expect(started.result!.folder).toBe(pc.folder);
        // `node app.js` waits for approval (commands on the computer): approve it from the browser.
        const approval = await until(async () => {
          const r = await request(`/api/link/computers/${computer.id}/chats/${chatId}`, who);
          return r.status === 200 && r.json.chat.approvals[0];
        }, `approval on ${pc.label}`);
        expect(approval.summary).toContain("node app.js");
        expect((await relay(who, computer.id, { kind: "approval", chatId, approvalId: approval.id, decision: "approved" })).status).toBe(200);
        const run = await pc.finished(chatId);
        expect(run.status).toBe("succeeded");
        // Team reached that PC's run (the scripted mock then plays one agent and says so).
        expect(JSON.parse(run.settings).orchestration).toBe("team");
        const strategy = listEvents(pc.db, chatId).find((e) => e.type === "strategy_decided");
        expect(String((strategy?.payload as { reason?: string })?.reason)).toMatch(/single agent/);
        return { chatId, run };
      };
      const anaTask = await existingFolderTask(ana, a, pcA);
      const benTask = await existingFolderTask(ben, b, pcB);

      // Where it ran: the approved command ran in each PC's own copy of its folder ...
      expect(fs.readFileSync(path.join(anaTask.run.workspace, "ran-here.txt"), "utf8")).toBe("A\n");
      expect(fs.readFileSync(path.join(benTask.run.workspace, "ran-here.txt"), "utf8")).toBe("B\n");
      expect(anaTask.run.workspace.startsWith(a.dataDir)).toBe(true);
      expect(benTask.run.workspace.startsWith(b.dataDir)).toBe(true);
      // ... the automatic checks ran in that PC's sandbox, on that PC's copy, and nowhere else ...
      expect(a.calls.length).toBeGreaterThan(0);
      expect(b.calls.length).toBeGreaterThan(0);
      expect(a.calls.every((c) => c.workspace.startsWith(a.dataDir))).toBe(true);
      expect(b.calls.every((c) => c.workspace.startsWith(b.dataDir))).toBe(true);
      expect(siteCalls).toEqual([]);
      // ... and the folder itself is unchanged until you apply in VS Code there (the changes wait for review).
      expect(fs.existsSync(path.join(a.folder, "ran-here.txt"))).toBe(false);
      expect(fs.readFileSync(path.join(a.folder, "util.js"), "utf8")).toBe("exports.u = 1;\n");
      const copyA = await until(async () => {
        const r = await request(`/api/link/computers/${pcA.id}/chats/${anaTask.chatId}`, ana);
        return r.json?.chat?.status === "succeeded" && r.json.chat.changes.files.length ? r.json.chat : null;
      }, "Ana's copy with its changes");
      expect(copyA.changes.files.map((f: any) => [f.path, f.yours])).toEqual(expect.arrayContaining([["util.js", "ready"]]));

      // ---- a new project on Ana's PC, from the browser: created in ITS projects folder, each reply saved there
      const created = await relay(ana, pcA.id, { kind: "newProject", name: "Shop Site", message: "create index.html and create notes.txt", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(created.status, String(created.error)).toBe(200);
      const projectDir = path.join(fs.realpathSync.native(a.projectsDir), "Shop Site");
      expect(created.result!.folder).toBe(projectDir);
      const firstRun = await a.finished(String(created.result!.chatId));
      expect(firstRun.status).toBe("succeeded");
      expect(fs.readFileSync(path.join(projectDir, "notes.txt"), "utf8")).toMatch(/^created by mock-editor-v1/);
      expect(fs.existsSync(path.join(projectDir, "index.html"))).toBe(true);
      expect(listEvents(a.db, firstRun.id).find((e) => e.type === "saved_to_folder")?.payload).toMatchObject({ written: ["index.html", "notes.txt"], conflicts: [] });
      expect(fs.readdirSync(b.projectsDir)).toEqual(["old-site"]); // nothing on Ben's PC
      expect(JSON.stringify(fs.readdirSync(site, { recursive: true }))).not.toContain("notes.txt"); // nothing on the website
      // A follow-up from the browser; you edit notes.txt on the PC while it runs: your version is kept.
      process.env.HANDOFF_LAB_MOCK_DELAY_MS = "700";
      const next = await relay(ana, pcA.id, { kind: "message", chatId: firstRun.id, message: "edit notes.txt and index.html" });
      expect(next.status, String(next.error)).toBe(200);
      const followId = String(next.result!.runId);
      await waitFor(() => getRun(a.db, followId)?.editor_snapshot, 15_000, "the follow-up's snapshot");
      fs.writeFileSync(path.join(projectDir, "notes.txt"), "my own notes\n");
      const follow = await a.finished(followId);
      process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
      expect(follow.status).toBe("succeeded");
      expect(JSON.parse(follow.settings).saveToFolder).toBe(true); // kept from turn to turn
      expect(fs.readFileSync(path.join(projectDir, "notes.txt"), "utf8")).toBe("my own notes\n");
      expect(fs.readFileSync(path.join(projectDir, "index.html"), "utf8")).toContain("// edited by mock-editor-v1");
      expect(listEvents(a.db, followId).find((e) => e.type === "saved_to_folder")?.payload).toMatchObject({ written: ["index.html"], conflicts: ["notes.txt"] });
      // The website's copy says what was saved (the copy is that PC's own progress lines).
      await until(async () => {
        const r = await request(`/api/link/computers/${pcA.id}/chats/${firstRun.id}`, ana);
        return (r.json?.chat?.progress as string[] | undefined)?.some((l) => /Saved to the folder: 1 file written; kept your version of notes\.txt/.test(l));
      }, "the save line in the copy");

      // Milestone 26: the same name again makes no second folder: the task runs in the one that's there.
      const again = await relay(ana, pcA.id, { kind: "newProject", name: "shop site", message: "create a.txt", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(again.status, String(again.error)).toBe(200);
      expect(again.result).toMatchObject({ folder: projectDir, reused: true, created: false, savesToFolder: true });
      expect((await a.finished(String(again.result!.chatId))).status).toBe("succeeded");
      expect(fs.readdirSync(a.projectsDir).sort()).toEqual(["Shop Site", "old-site"]);
      expect(fs.readFileSync(path.join(projectDir, "notes.txt"), "utf8")).toBe("my own notes\n"); // nothing overwritten
      expect(fs.existsSync(path.join(projectDir, "a.txt"))).toBe(true); // that task's reply, saved into the folder

      // ---- offline: Ana's PC stops; sending is refused, the copies stay readable
      await a.link.stop();
      await until(async () => !(await request("/api/link/computers", ana)).json.computers[0].online, "Ana's laptop offline", 10_000);
      const refused = await relay(ana, pcA.id, { kind: "newChat", folder: a.folder, message: "edit util.js" });
      expect(refused.status).toBe(409);
      expect(refused.error).toMatch(/offline/);
      expect((await request(`/api/link/computers/${pcA.id}/chats/${anaTask.chatId}`, ana)).status).toBe(200);
      // Ben's PC is unaffected.
      expect((await request("/api/link/computers", ben)).json.computers[0].online).toBe(true);
    } finally {
      for (const fn of cleanup) {
        try {
          await fn();
        } catch {
          /* keep cleaning */
        }
      }
    }
  }, 120_000);
});
