import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { hostedService } from "../src/hosted/service";
import { checkAddress, installId, LinkClient } from "../src/link/client";
import { runLinkCommand } from "../src/link/commands";
import { createApp } from "../src/server/app";
import { getRun, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 23: link your computer. A hosted service and a separate "laptop" Runback (two data
// folders, scripted models, $0): link with a one-time code, chats copied with secrets removed,
// readable offline, the online sign, follow-up / approval / stop / new chat relayed and run on the
// laptop, View only, unlink from either side, isolation between accounts, the token only hashed on
// the website and in an owner-only file on the laptop, and the website's own Runback linked like any computer.

const origin = "https://chat.example.test";
const SECRET = "sk-ant-api03-LINKTESTSECRET0000000000000000";

let delay: string | undefined;
beforeAll(() => {
  delay = process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
});
afterAll(() => {
  if (delay === undefined) delete process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  else process.env.HANDOFF_LAB_MOCK_DELAY_MS = delay;
});

describe("link addresses", () => {
  it("https anywhere, plain http only on this computer", () => {
    expect(checkAddress("https://runback.example.com/code?x=1")).toBe("https://runback.example.com");
    expect(checkAddress("http://localhost:5319")).toBe("http://localhost:5319");
    expect(checkAddress("http://127.0.0.1:9")).toBe("http://127.0.0.1:9");
    expect(() => checkAddress("http://runback.example.com")).toThrow(/https/);
    expect(() => checkAddress("not a url")).toThrow(/address/);
  });

  it("a View only link refuses every request on the computer too", async () => {
    const dir = tmpDir("hlab-m23-view-");
    const db = openDb(appPaths(dir).dbFile);
    try {
      await expect(runLinkCommand(db, appPaths(dir), "view", { id: 1, kind: "stop", payload: { chatId: "x" } })).rejects.toThrow(/View only/);
    } finally {
      db.close();
      rmrf(dir);
    }
  });
});

describe("link your computer", () => {
  it("links with a code, copies chats without secrets, relays requests, and keeps accounts apart", async () => {
    // ---- the website
    const site = tmpDir("hlab-m23-site-");
    fs.writeFileSync(path.join(site, "index.html"), "<html><head></head><body></body></html>");
    const service = hostedService({ directory: path.join(site, "hosted"), webDir: site, origin, models: ["mock-chat-v1"],
      limits: { userDailyUsd: 10, serviceUsd: 100, parallel: 2, callsPerMinute: 500 }, adminEmail: "owner@example.com",
      link: { onlineMs: 1500, maxWaitMs: 400 } });
    const web = service.app.listen(0, "127.0.0.1");
    await once(web, "listening");
    const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
    type Who = { cookie: string; id: string };
    const request = async (route: string, who?: Who, method = "GET", body?: unknown) => {
      const r = await fetch(base + route, { method, headers: { origin, "content-type": "application/json", ...(who ? { cookie: who.cookie, "X-Runback-Account": who.id } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text();
      return { status: r.status, json: text ? JSON.parse(text) : null };
    };
    const signup = async (email: string): Promise<Who> => {
      const r = await fetch(base + "/account/signup", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ email, password: "a good password" }) });
      const cookie = r.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
      const html = await (await fetch(base + "/", { headers: { cookie } })).text();
      return { cookie, id: JSON.parse(html.match(/window\.runbackAccount=(.*?);<\/script>/)![1]).id };
    };

    // ---- the laptop: its own data folder, server, worker and link
    const dataDir = tmpDir("hlab-m23-laptop-");
    const folder = tmpDir("hlab-m23-folder-");
    execFileSync("git", ["init", "-q", folder], { windowsHide: true });
    fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
    fs.writeFileSync(path.join(folder, "app.js"), "export const a = 1;\n");
    fs.writeFileSync(path.join(folder, "util.js"), "export const u = 1;\n");
    const realFolder = fs.realpathSync.native(folder);
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox(() => ({ exitCode: 0, stdout: "ok" }));
    let link = new LinkClient({ db, paths, pollWaitMs: 300, syncEveryMs: 100, fullRefreshMs: 500 });
    const laptopApp = createApp(db, paths, sandbox, undefined, { guard: { token: "t" }, link });
    const laptop = laptopApp.listen(0, "127.0.0.1");
    await once(laptop, "listening");
    const lbase = `http://127.0.0.1:${(laptop.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 20, dataDir });
    const engine = async (method: string, route: string, body?: unknown) => {
      const r = await fetch(lbase + route, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as any };
    };
    const finished = (runId: string) =>
      waitFor(() => {
        const r = getRun(db, runId);
        return r && ["succeeded", "failed", "checks_failed", "cancelled"].includes(r.status) ? r : undefined;
      }, 15_000, `run ${runId}`);
    const until = async <T>(fn: () => Promise<T | undefined | null | false>, label: string, ms = 10_000): Promise<T> => {
      const start = Date.now();
      for (;;) {
        const v = await fn();
        if (v) return v as T;
        if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const accountsFile = path.join(site, "hosted", "accounts.sqlite");
    const extraDirs: string[] = [];
    try {
      const admin = await signup("owner@example.com");
      const friend = await signup("friend@example.com");
      const stranger = await signup("stranger@example.com");

      // ---- codes: wrong, expired, then a good one
      expect((await engine("POST", "/api/editor/link", { address: base, code: "ZZZZ-ZZZZ" })).json.error).toMatch(/isn't right/);
      const expired = (await request("/api/link/codes", friend, "POST", {})).json;
      expect(expired).toMatchObject({ code: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/), address: origin });
      const adb = new Database(accountsFile);
      adb.prepare("UPDATE link_codes SET expires=0").run();
      adb.close();
      expect((await engine("POST", "/api/editor/link", { address: base, code: expired.code })).json.error).toMatch(/expired/);
      const code = (await request("/api/link/codes", friend, "POST", {})).json.code as string;
      const linked = await engine("POST", "/api/editor/link", { address: base, code: code.toLowerCase().replace("-", " "), mode: "continue", name: "Laptop" });
      expect(linked.status).toBe(200);
      expect(linked.json).toMatchObject({ linked: true, account: "friend@example.com", mode: "continue", name: "Laptop", address: base });
      // Reused: refused (straight to the website, as another computer would).
      const reuse = await fetch(base + "/link/api/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, installId: "00000000-0000-4000-8000-000000000000" }) });
      expect(reuse.status).toBe(400);
      expect(((await reuse.json()) as any).error).toMatch(/already used/);
      // Linked already: the laptop says so instead of asking the website.
      expect((await engine("POST", "/api/editor/link", { address: base, code })).json.error).toMatch(/already linked/);

      // ---- the token: an owner-only file on the laptop, only a hash on the website
      const file = path.join(dataDir, "link.json");
      const token = JSON.parse(fs.readFileSync(file, "utf8")).token as string;
      expect(token).toMatch(/^rbl_/);
      if (process.platform === "win32") {
        const acl = execFileSync("icacls", [file], { encoding: "utf8", windowsHide: true });
        const entries = acl.split(/\r?\n/).map((l) => l.replace(file, "").trim()).filter((l) => /:\(/.test(l));
        expect(entries).toEqual([expect.stringContaining(`${os.userInfo().username}:(F)`)]);
      } else {
        expect(fs.statSync(file).mode & 0o077).toBe(0);
      }
      const stored = Buffer.concat([accountsFile, `${accountsFile}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f)));
      expect(stored.includes(Buffer.from(token))).toBe(false);
      expect((await engine("GET", "/api/editor/link")).json).not.toHaveProperty("token");

      // ---- a VS Code chat on the laptop, with a key in the message: copied without it
      const started = await engine("POST", "/api/editor/chats", { folder, message: `edit app.js (my key is ${SECRET})`, modelId: "mock-editor-v1" });
      const chat = started.json.runId as string;
      await finished(chat);
      const computers = await until(async () => {
        const r = (await request("/api/link/computers", friend)).json;
        return r.computers[0]?.chats[0]?.status === "succeeded" ? r.computers : null;
      }, "the chat copied to the website");
      const pc = computers[0];
      expect(pc).toMatchObject({ name: "Laptop", mode: "continue", online: true, info: { worker: true, folders: [expect.objectContaining({ folder: realFolder })] } });
      expect(pc.chats).toEqual([expect.objectContaining({ chatId: chat, folder: realFolder, status: "succeeded" })]);
      const copy = (await request(`/api/link/computers/${pc.id}/chats/${chat}`, friend)).json.chat;
      expect(JSON.stringify(copy)).not.toContain(SECRET);
      expect(copy.turns[0].message).toContain("[redacted]");
      expect(copy.title).toContain("[redacted]");
      expect(copy.redactions).toBeGreaterThan(0);
      expect(copy.changes.files.find((f: any) => f.path === "app.js").patch).toContain("+// edited by mock-editor-v1");
      expect(copy.progress.length).toBeGreaterThan(0);
      const db2 = new Database(accountsFile, { readonly: true });
      expect(JSON.stringify(db2.prepare("SELECT data FROM computer_chats").all())).not.toContain(SECRET);
      db2.close();

      // ---- isolation: nobody else sees it or acts on it (the admin neither)
      for (const who of [stranger, admin]) {
        expect((await request("/api/link/computers", who)).json.computers).toEqual([]);
        expect((await request(`/api/link/computers/${pc.id}/chats/${chat}`, who)).status).toBe(404);
        expect((await request(`/api/link/computers/${pc.id}/commands`, who, "POST", { kind: "stop", chatId: chat })).status).toBe(404);
        expect((await request(`/api/link/computers/${pc.id}`, who, "DELETE")).status).toBe(404);
      }
      // Another account can't take this computer over with its own code.
      const strangerCode = (await request("/api/link/codes", stranger, "POST", {})).json.code;
      const takeover = await fetch(base + "/link/api/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: strangerCode, installId: installId(dataDir) }) });
      expect(takeover.status).toBe(409);

      // ---- relayed: a follow-up (with Team), run on the laptop
      const relay = async (body: Record<string, unknown>) => {
        const sent = await request(`/api/link/computers/${pc.id}/commands`, friend, "POST", body);
        expect(sent.status).toBe(202);
        return until(async () => {
          const r = (await request(`/api/link/commands/${sent.json.id}`, friend)).json;
          return r.status === "done" || r.status === "failed" ? r : null;
        }, `request ${JSON.stringify(body)}`);
      };
      const msg = await relay({ kind: "message", chatId: chat, message: "edit util.js please", orchestration: "team" });
      expect(msg).toMatchObject({ status: "done", result: { queued: false, runId: expect.any(String) } });
      const t2 = await finished(msg.result.runId);
      expect(t2.editor_folder).toBe(realFolder);
      expect(JSON.parse(t2.settings).orchestration).toBe("team");
      await until(async () => (await request(`/api/link/computers/${pc.id}/chats/${chat}`, friend)).json.chat.turns.length === 2, "the follow-up in the copy");

      // ---- an approval: shown on the website, approved there, run on the laptop
      const asks = await relay({ kind: "message", chatId: chat, message: "run the test suite" });
      const pending = await until(async () => (await request(`/api/link/computers/${pc.id}/chats/${chat}`, friend)).json.chat.approvals[0], "the approval in the copy");
      expect(pending).toMatchObject({ tool: "run_command", runId: asks.result.runId });
      const wrong = await relay({ kind: "approval", chatId: chat, approvalId: pending.id + 999, decision: "approved" });
      expect(wrong).toMatchObject({ status: "failed", error: expect.stringMatching(/isn't part of this chat/) });
      expect(await relay({ kind: "approval", chatId: chat, approvalId: pending.id, decision: "approved" })).toMatchObject({ status: "done" });
      expect((await finished(asks.result.runId)).status).toBe("succeeded");

      // ---- Stop: a slow reply cancelled from the website
      process.env.HANDOFF_LAB_MOCK_DELAY_MS = "1500"; // slow enough to stop (the other turns run with no delay)
      const slow = await relay({ kind: "message", chatId: chat, message: "edit app.js slowly", modelId: "mock-editor-slow-v1" });
      await waitFor(() => getRun(db, slow.result.runId)?.status === "running", 10_000, "the slow reply running");
      expect(await relay({ kind: "stop", chatId: chat })).toMatchObject({ status: "done" });
      expect((await finished(slow.result.runId)).status).toBe("cancelled");
      process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";

      // ---- a new chat, only in a folder the laptop already has VS Code chats for
      expect((await request(`/api/link/computers/${pc.id}/commands`, friend, "POST", { kind: "newChat", folder: "C:\\elsewhere", message: "hi" })).status).toBe(400);
      // (On Windows the folder's letter case doesn't matter.)
      const fresh = await relay({ kind: "newChat", folder: process.platform === "win32" ? realFolder.toUpperCase() : realFolder, message: "edit util.js and create notes.txt", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(fresh).toMatchObject({ status: "done", result: { chatId: expect.any(String) } });
      const t4 = await finished(fresh.result.chatId);
      expect(t4.editor_folder).toBe(realFolder);
      expect(JSON.parse(t4.settings)).toMatchObject({ orchestration: "direct" });
      expect(JSON.parse(t4.settings).autoApprove).not.toBe(true);
      await until(async () => (await request("/api/link/computers", friend)).json.computers[0].chats.length === 2, "the new chat in the copy");

      // ---- offline: readable, but nothing can be sent
      await link.stop();
      await until(async () => (await request("/api/link/computers", friend)).json.computers[0].online === false, "offline", 6000);
      const off = (await request("/api/link/computers", friend)).json.computers[0];
      expect(off.lastSeenAt).toEqual(expect.any(String));
      expect((await request(`/api/link/computers/${pc.id}/chats/${chat}`, friend)).json.chat.turns.length).toBe(4);
      expect((await request(`/api/link/computers/${pc.id}/commands`, friend, "POST", { kind: "stop", chatId: chat })).status).toBe(409);

      // ---- back online (a restart resumes from link.json), then unlinked on the WEBSITE: the laptop forgets it
      link = new LinkClient({ db, paths, pollWaitMs: 300, syncEveryMs: 100 });
      link.start();
      await until(async () => (await request("/api/link/computers", friend)).json.computers[0].online, "online again");
      expect((await request(`/api/link/computers/${pc.id}`, friend, "DELETE")).json).toEqual({ ok: true });
      await until(async () => !link.status().linked, "the laptop sees the unlink");
      expect(link.status().lastError).toMatch(/unlinked on the website/);
      expect(fs.existsSync(file)).toBe(false);
      expect((await request("/api/link/computers", friend)).json.computers).toEqual([]);

      // ---- View only: linked again that way; every request refused
      const code3 = (await request("/api/link/codes", friend, "POST", {})).json.code;
      const viewLink = new LinkClient({ db, paths, pollWaitMs: 300, syncEveryMs: 100 });
      expect((await viewLink.connect({ address: base, code: code3, mode: "view" })).mode).toBe("view");
      const pc2 = await until(async () => (await request("/api/link/computers", friend)).json.computers.find((c: any) => c.chats.length === 2), "the View only copy");
      expect(pc2.mode).toBe("view");
      const refused = await request(`/api/link/computers/${pc2.id}/commands`, friend, "POST", { kind: "message", chatId: chat, message: "hi" });
      expect(refused.status).toBe(403);
      expect(refused.json.error).toMatch(/View only/);

      // ---- unlinked from the LAPTOP (VS Code's Unlink): the website drops it and its copies
      expect((await viewLink.disconnect()).linked).toBe(false);
      expect((await request("/api/link/computers", friend)).json.computers).toEqual([]);
      expect((await request(`/api/link/computers/${pc2.id}/chats/${chat}`, friend)).status).toBe(404);
      await viewLink.stop();

      // ---- the website's own Runback (its operator data) links like any other computer
      const ownDir = tmpDir("hlab-m23-own-");
      extraDirs.push(ownDir);
      installId(path.join(site, "hosted", "operator"));
      fs.copyFileSync(path.join(site, "hosted", "operator", "install-id"), path.join(ownDir, "install-id"));
      const ownDb = openDb(appPaths(ownDir).dbFile);
      const own = new LinkClient({ db: ownDb, paths: appPaths(ownDir) });
      const friendCode = (await request("/api/link/codes", friend, "POST", {})).json.code;
      expect((await own.connect({ address: base, code: friendCode })).linked).toBe(true);
      expect((await request("/api/link/computers", friend)).json.computers).toHaveLength(1);
      expect((await own.disconnect()).linked).toBe(false);
      await own.stop();
      ownDb.close();
    } finally {
      await link.stop();
      await worker.stop();
      laptop.close();
      web.close();
      web.closeAllConnections();
      await service.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
      rmrf(site);
      for (const d of extraDirs) rmrf(d);
    }
  }, 120_000);
});
