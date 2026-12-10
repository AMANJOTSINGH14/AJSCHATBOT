import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { hostedService } from "../src/hosted/service";
import { LinkClient } from "../src/link/client";
import { folderNamed } from "../src/link/folders";
import { skippedUpload, UPLOAD_LIMITS, uploadPath, UploadStore, writeUploadedFolder } from "../src/link/uploads";
import { createApp } from "../src/server/app";
import { recordPresence } from "../src/server/codeService";
import { listEditorChats } from "../src/server/editorService";
import { getRun, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 26: Code from anywhere. One way to start a task on any computer: a folder it offers, a new
// folder, or an uploaded one. An upload is written into that computer's projects folder; the same name
// again uses the folder that's there (nothing uploaded, made or overwritten); too big is refused. The
// local app ("This computer") and the website (a linked PC) use the same rules.

const b64 = (s: string) => Buffer.from(s).toString("base64");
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

const done = (r: { status: string } | undefined) => r && ["succeeded", "failed", "checks_failed", "cancelled"].includes(r.status) ? r : undefined;

describe("uploads and folder names (unit)", () => {
  it("plain paths only; node_modules, .git and .env left out; limits; a failed write leaves nothing; the folder a name means", async () => {
    expect(uploadPath("src/app.js")).toBe("src/app.js");
    expect(uploadPath("src\\lib\\a.ts")).toBe("src/lib/a.ts");
    expect(uploadPath("./a.txt")).toBe("a.txt");
    for (const bad of ["../x.js", "a/../../b", "/etc/passwd", "C:/Windows/x", "c:x", "con.txt", "a/nul", "", "a:b", "x/y.", 42])
      expect(() => uploadPath(bad), String(bad)).toThrow(/plain file path/);
    for (const p of ["node_modules/x/index.js", "web/node_modules/a.js", ".git/HEAD", "sub/.git/config", ".env", "config/.env.local"]) expect(skippedUpload(p), p).toBe(true);
    for (const p of ["src/app.js", ".gitignore", ".envrc", "env/x.txt", "README.md"]) expect(skippedUpload(p), p).toBe(false);

    const dir = tmpDir("hlab-m26-unit-");
    try {
      const store = new UploadStore(path.join(dir, "uploads"));
      const up = store.create("ana:pc1", "site");
      expect(store.add(up.id, "ana:pc1", [{ path: "a.txt", data: b64("A") }, { path: "node_modules/z.js", data: b64("Z") }, { path: ".env", data: b64("SECRET=1") }])).toMatchObject({ files: 1, bytes: 1, parts: 1 });
      expect(store.get(up.id, "ben:pc2")).toBeNull();
      expect(() => store.add(up.id, "ben:pc2", [{ path: "b.txt", data: b64("B") }])).toThrow(/isn't here/);
      expect(store.part(up.id, 0)).toEqual([{ path: "a.txt", data: b64("A") }]);
      expect(() => store.create("x", "../up")).toThrow();
      expect(store.count("ana:")).toBe(1);
      // Over the limits: refused (413) and the whole upload is deleted.
      const many = store.create("ana:pc1", "many");
      const err = (() => { try { store.add(many.id, "ana:pc1", Array.from({ length: UPLOAD_LIMITS.files + 1 }, (_, i) => ({ path: `f${i}.txt`, data: "" }))); } catch (e) { return e as Error & { status: number }; } })();
      expect(err?.status).toBe(413);
      expect(err?.message).toMatch(/too big.*Open it in VS Code on your PC/);
      expect(store.get(many.id)).toBeNull();
      const huge = store.create("ana:pc1", "huge");
      expect(() => store.add(huge.id, "ana:pc1", [{ path: "big.bin", data: Buffer.alloc(UPLOAD_LIMITS.bytes + 1).toString("base64") }])).toThrow(/too big/);
      expect(store.get(huge.id)).toBeNull();
      // Expired uploads go.
      const old = new UploadStore(path.join(dir, "uploads"), 1);
      await new Promise((r) => setTimeout(r, 5));
      old.sweep();
      expect(store.get(up.id)).toBeNull();

      // Written as a whole folder or not at all.
      const projects = path.join(dir, "projects");
      const ok = await writeUploadedFolder(projects, "site", { parts: 2, read: (n) => (n === 0 ? [{ path: "a.txt", data: b64("A") }] : [{ path: "src/b.txt", data: b64("BB") }, { path: ".git/HEAD", data: b64("x") }]) });
      expect(ok).toMatchObject({ files: 2, bytes: 3 });
      expect(fs.readFileSync(path.join(projects, "site", "src", "b.txt"), "utf8")).toBe("BB");
      expect(fs.existsSync(path.join(projects, "site", ".git"))).toBe(false);
      await expect(writeUploadedFolder(projects, "site", { parts: 0, read: () => [] })).rejects.toThrow(/already exists/);
      await expect(writeUploadedFolder(projects, "broken", { parts: 2, read: (n) => { if (n === 1) throw new Error("connection lost"); return [{ path: "a.txt", data: b64("A") }]; } })).rejects.toThrow(/connection lost/);
      expect(fs.readdirSync(projects)).toEqual(["site"]); // no half folder, no leftovers

      // The folder a name means: the projects folder's first, else the one offered folder with that name.
      const db = openDb(appPaths(path.join(dir, "data")).dbFile);
      try {
        const elsewhere = path.join(dir, "code", "api");
        fs.mkdirSync(elsewhere, { recursive: true });
        recordPresence(db, elsewhere);
        expect(folderNamed(db, projects, "SITE")?.toLowerCase()).toBe(fs.realpathSync.native(path.join(projects, "site")).toLowerCase());
        expect(folderNamed(db, projects, "api")).toBe(fs.realpathSync.native(elsewhere));
        expect(folderNamed(db, projects, "new-one")).toBeNull();
        const twin = path.join(dir, "other", "api");
        fs.mkdirSync(twin, { recursive: true });
        recordPresence(db, twin, Date.now() + 20_000); // a second open folder called "api"
        expect(() => folderNamed(db, projects, "api")).toThrow(/2 folders called “api”/);
      } finally {
        db.close();
      }
    } finally {
      rmrf(dir);
    }
  });
});

describe("This computer (the local app)", () => {
  it("Folder list, a folder, New folder, Upload folder, the same name again, too big", async () => {
    const dataDir = tmpDir("hlab-m26-local-data-");
    const projectsDir = tmpDir("hlab-m26-local-projects-");
    const api = fs.realpathSync.native(tmpDir("hlab-m26-local-api-"));
    fs.writeFileSync(path.join(api, "util.js"), "exports.u = 1;\n");
    fs.mkdirSync(path.join(projectsDir, "old-site"));
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox();
    const server = createApp(db, paths, sandbox, undefined, { projectsDir }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const worker = startWorker({ db, sandbox, pollMs: 20, dataDir });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, route: string, body?: unknown) => {
      const r = await fetch(base + route, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as any };
    };
    const finished = (id: string) => waitFor(() => done(getRun(db, id)), 20_000, `run ${id}`);
    const uploadsLeft = () => (fs.existsSync(path.join(dataDir, "uploads")) ? fs.readdirSync(path.join(dataDir, "uploads")) : []);
    try {
      recordPresence(db, api); // VS Code has it open
      const list = (await call("GET", "/api/code/folders")).json;
      expect(list.projectsDir).toBe(path.resolve(projectsDir));
      expect(list.limits).toMatchObject({ bytes: UPLOAD_LIMITS.bytes, files: UPLOAD_LIMITS.files });
      expect(list.folders).toEqual(expect.arrayContaining([
        expect.objectContaining({ folder: api, from: "vscode", vscodeOpen: true }),
        expect.objectContaining({ name: "old-site", from: "projects" }),
      ]));

      // A folder from the list (your own, outside the projects folder): a VS Code chat; you apply in VS Code.
      const inApi = await call("POST", "/api/code/tasks", { folder: api, message: "edit util.js", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(inApi.status, JSON.stringify(inApi.json)).toBe(201);
      expect(inApi.json).toMatchObject({ folder: api, reused: false, created: false, savesToFolder: false });
      expect((await finished(inApi.json.chatId)).status).toBe("succeeded");
      expect(fs.readFileSync(path.join(api, "util.js"), "utf8")).toBe("exports.u = 1;\n"); // until Apply in VS Code
      expect(listEditorChats(db, api).map((c) => c.id)).toContain(inApi.json.chatId); // VS Code's panel lists it
      expect((await call("POST", "/api/code/tasks", { folder: path.join(projectsDir, "..", "nope"), message: "hi" })).status).toBe(400);

      // New folder: made in the projects folder; each reply saved into it.
      const fresh = await call("POST", "/api/code/tasks", { name: "fresh", message: "create index.html", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(fresh.status, JSON.stringify(fresh.json)).toBe(201);
      expect(fresh.json).toMatchObject({ created: true, reused: false, savesToFolder: true });
      await finished(fresh.json.chatId);
      expect(fs.readFileSync(path.join(projectsDir, "fresh", "index.html"), "utf8")).toMatch(/^created by mock-editor-v1/);

      // Upload folder: the files go into <projects>/site (node_modules, .git and .env left out), then the task runs there.
      const up = await call("POST", "/api/code/uploads", { name: "site" });
      expect(up.status).toBe(201);
      const added = await call("POST", `/api/code/uploads/${up.json.id}/files`, { files: [
        { path: "app.js", data: b64("console.log(1);\n") }, { path: "src/util.js", data: b64("exports.x = 2;\n") },
        { path: "node_modules/left/index.js", data: b64("x") }, { path: ".git/HEAD", data: b64("ref") }, { path: ".env", data: b64("KEY=secret") },
      ] });
      expect(added.json).toEqual({ files: 2, bytes: 31 });
      const site = await call("POST", "/api/code/tasks", { name: "site", uploadId: up.json.id, message: "edit app.js", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(site.status, JSON.stringify(site.json)).toBe(201);
      const siteDir = fs.realpathSync.native(path.join(projectsDir, "site"));
      expect(site.json).toMatchObject({ folder: siteDir, created: true, reused: false, savesToFolder: true, uploaded: { files: 2, bytes: 31 } });
      expect(fs.readdirSync(siteDir).sort()).toEqual(["app.js", "src"]);
      expect(uploadsLeft()).toEqual([]); // the upload is gone once it's in the folder
      await finished(site.json.chatId);
      expect(fs.readFileSync(path.join(siteDir, "app.js"), "utf8")).toContain("// edited by mock-editor-v1");

      // The same folder again (a new upload of "site"): nothing is uploaded into it or overwritten; the task runs there.
      fs.writeFileSync(path.join(siteDir, "app.js"), "mine\n");
      const up2 = await call("POST", "/api/code/uploads", { name: "site" });
      await call("POST", `/api/code/uploads/${up2.json.id}/files`, { files: [{ path: "app.js", data: b64("theirs\n") }, { path: "extra.js", data: b64("x") }] });
      const again = await call("POST", "/api/code/tasks", { name: "site", uploadId: up2.json.id, message: "create b.txt", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(again.status, JSON.stringify(again.json)).toBe(201);
      expect(again.json).toMatchObject({ folder: siteDir, reused: true, created: false });
      expect(again.json.uploaded).toBeUndefined();
      await finished(again.json.chatId);
      expect(fs.readFileSync(path.join(siteDir, "app.js"), "utf8")).toBe("mine\n");
      expect(fs.existsSync(path.join(siteDir, "extra.js"))).toBe(false);
      expect(fs.existsSync(path.join(siteDir, "b.txt"))).toBe(true);
      expect(uploadsLeft()).toEqual([]);
      // The browser saw the name in the list and sent nothing: same folder.
      const named = await call("POST", "/api/code/tasks", { name: "SITE", upload: true, message: "create c.txt", modelId: "mock-editor-v1" });
      expect(named.json.reused).toBe(true);
      expect(String(named.json.folder).toLowerCase()).toBe(siteDir.toLowerCase());
      await finished(named.json.chatId);
      expect(fs.readdirSync(projectsDir).sort()).toEqual(["fresh", "old-site", "site"]); // never a second "site"
      // ... and if it's gone meanwhile, nothing starts.
      const gone = await call("POST", "/api/code/tasks", { name: "vanished", upload: true, message: "hi" });
      expect(gone.status).toBe(409);
      expect(gone.json.error).toMatch(/isn't on this computer any more/);

      // Too big: refused, with what to do instead; the upload is deleted.
      const big = await call("POST", "/api/code/uploads", { name: "big" });
      const tooMany = await call("POST", `/api/code/uploads/${big.json.id}/files`, { files: Array.from({ length: UPLOAD_LIMITS.files + 1 }, (_, i) => ({ path: `f${i}.txt`, data: "" })) });
      expect(tooMany.status).toBe(413);
      expect(tooMany.json.error).toMatch(/Open it in VS Code on your PC, then pick it in the folder list/);
      expect((await call("POST", `/api/code/uploads/${big.json.id}/files`, { files: [] })).status).toBe(404);
      expect(fs.existsSync(path.join(projectsDir, "big"))).toBe(false);
      // Paths and names that aren't plain are refused.
      expect((await call("POST", "/api/code/uploads", { name: "../x" })).status).toBe(400);
      const evil = await call("POST", "/api/code/uploads", { name: "evil" });
      expect((await call("POST", `/api/code/uploads/${evil.json.id}/files`, { files: [{ path: "../evil.js", data: b64("x") }] })).status).toBe(400);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(projectsDir);
      rmrf(api);
    }
  }, 120_000);
});

describe("Through the website (a linked PC)", () => {
  it("an upload from the browser lands only on that PC; the same name again uses it; too big is refused; VS Code chats and browser chats show on both sides", async () => {
    const cleanup: Array<() => Promise<void> | void> = [];
    try {
      const site = tmpDir("hlab-m26-site-");
      cleanup.push(() => rmrf(site));
      fs.writeFileSync(path.join(site, "index.html"), "<html><head></head><body></body></html>");
      const service = hostedService({ directory: path.join(site, "hosted"), webDir: site, origin, models: ["mock-chat-v1"], sandbox: new FakeSandbox(),
        limits: { userDailyUsd: 10, serviceUsd: 100, parallel: 2, callsPerMinute: 500 }, adminEmail: "owner@example.com", link: { onlineMs: 1500, maxWaitMs: 400 } });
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
      const relay = async (who: Who, computerId: string, body: Record<string, unknown>) => {
        const sent = await request(`/api/link/computers/${computerId}/commands`, who, "POST", body);
        if (sent.status !== 202) return { status: sent.status, error: sent.json?.error as string, result: null as any };
        for (let i = 0; i < 300; i++) {
          const r = await request(`/api/link/commands/${sent.json.id}`, who);
          if (r.json.status === "done") return { status: 200, error: null, result: r.json.result as any };
          if (r.json.status === "failed") return { status: 400, error: r.json.error as string, result: null as any };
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
      const makePc = async (label: string) => {
        const dataDir = tmpDir(`hlab-m26-${label}-data-`);
        const projectsDir = tmpDir(`hlab-m26-${label}-projects-`);
        const folder = fs.realpathSync.native(tmpDir(`hlab-m26-${label}-api-`));
        cleanup.push(() => { rmrf(dataDir); rmrf(projectsDir); rmrf(folder); });
        fs.writeFileSync(path.join(folder, "util.js"), "exports.u = 1;\n");
        const paths = appPaths(dataDir);
        const db = openDb(paths.dbFile);
        const sandbox = new FakeSandbox();
        const link = new LinkClient({ db, paths, pollWaitMs: 300, syncEveryMs: 100, fullRefreshMs: 500, projectsDir });
        const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" }, link, projectsDir }).listen(0, "127.0.0.1");
        await once(server, "listening");
        const worker = startWorker({ db, sandbox, pollMs: 20, dataDir });
        cleanup.unshift(async () => { await link.stop(); await worker.stop(); server.close(); db.close(); });
        const lbase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const engine = async (method: string, route: string, body?: unknown) => {
          const r = await fetch(lbase + route, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
          return { status: r.status, json: (await r.json()) as any };
        };
        expect((await engine("POST", "/api/editor/presence", { folder })).status).toBe(200);
        const finished = (id: string) => waitFor(() => done(getRun(db, id)), 20_000, `run ${id} on ${label}`);
        return { label, dataDir, projectsDir, folder, db, engine, finished };
      };
      const a = await makePc("A");
      const b = await makePc("B");
      await signup("owner@example.com");
      const ana = await signup("ana@example.com");
      const ben = await signup("ben@example.com");
      const linkPc = async (who: Who, pc: typeof a, name: string) => {
        const code = (await request("/api/link/codes", who, "POST", {})).json.code as string;
        expect((await pc.engine("POST", "/api/editor/link", { address: base, code, mode: "continue", name })).json.linked).toBe(true);
        return until(async () => (await request("/api/link/computers", who)).json.computers.find((c: any) => c.online && c.info.folders) as any, `${name} online`);
      };
      const pcA = await linkPc(ana, a, "Ana's laptop");
      const pcB = await linkPc(ben, b, "Ben's desktop");
      expect(pcA.info.uploads).toEqual({ bytes: UPLOAD_LIMITS.bytes, files: UPLOAD_LIMITS.files });
      const waiting = () => (fs.existsSync(path.join(site, "hosted", "link-uploads")) ? fs.readdirSync(path.join(site, "hosted", "link-uploads")) : []);

      // Ana uploads "shop" from her browser (a phone's .zip arrives as the same files, unpacked in the browser).
      const up = await request(`/api/link/computers/${pcA.id}/uploads`, ana, "POST", { name: "shop" });
      expect(up.status).toBe(201);
      const added = await request(`/api/link/computers/${pcA.id}/uploads/${up.json.id}/files`, ana, "POST", { files: [{ path: "app.js", data: b64("console.log('shop');\n") }, { path: "node_modules/x.js", data: b64("x") }] });
      expect(added.json).toEqual({ files: 1, bytes: 21 });
      // Nobody else can add to it, use it, or fetch it.
      expect((await request(`/api/link/computers/${pcA.id}/uploads/${up.json.id}/files`, ben, "POST", { files: [] })).status).toBe(404);
      expect((await request(`/api/link/computers/${pcB.id}/uploads/${up.json.id}/files`, ben, "POST", { files: [] })).status).toBe(404);
      expect((await relay(ben, pcB.id, { kind: "upload", name: "shop", uploadId: up.json.id, message: "edit app.js" })).status).toBe(404);
      const benToken = JSON.parse(fs.readFileSync(path.join(b.dataDir, "link.json"), "utf8")).token as string;
      expect((await fetch(`${base}/link/api/uploads/${up.json.id}`, { headers: { authorization: `Bearer ${benToken}` } })).status).toBe(404);
      expect((await fetch(`${base}/link/api/uploads/${up.json.id}/parts/0`, { headers: { authorization: `Bearer ${benToken}` } })).status).toBe(404);
      expect((await fetch(`${base}/link/api/uploads/${up.json.id}`)).status).toBe(401);

      const shop = await relay(ana, pcA.id, { kind: "upload", name: "shop", uploadId: up.json.id, message: "edit app.js", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(shop.status, String(shop.error)).toBe(200);
      const shopDir = fs.realpathSync.native(path.join(a.projectsDir, "shop"));
      expect(shop.result).toMatchObject({ folder: shopDir, created: true, reused: false, savesToFolder: true, uploaded: { files: 1, bytes: 21 } });
      expect(fs.readdirSync(shopDir)).toEqual(["app.js"]);
      expect(fs.readdirSync(b.projectsDir)).toEqual([]); // nothing on Ben's PC
      await until(async () => !waiting().length, "the website deleted its copy of the upload");
      expect((await a.finished(String(shop.result.chatId))).status).toBe("succeeded");
      expect(fs.readFileSync(path.join(shopDir, "app.js"), "utf8")).toContain("// edited by mock-editor-v1");

      // The same folder again: the browser saw "shop" in the PC's list and sends nothing. No new folder, nothing overwritten.
      const listed = await until(async () => (await request("/api/link/computers", ana)).json.computers[0].info.folders.find((f: any) => f.name === "shop" && f.inProjects === true && f.chats >= 1), "shop in the PC's folder list");
      expect(listed.folder).toBe(shopDir);
      fs.writeFileSync(path.join(shopDir, "app.js"), "mine\n");
      const again = await relay(ana, pcA.id, { kind: "upload", name: "shop", message: "create notes.txt", modelId: "mock-editor-v1", orchestration: "direct" });
      expect(again.status, String(again.error)).toBe(200);
      expect(again.result).toMatchObject({ folder: shopDir, reused: true, created: false });
      await a.finished(String(again.result.chatId));
      expect(fs.readFileSync(path.join(shopDir, "app.js"), "utf8")).toBe("mine\n");
      expect(fs.readdirSync(a.projectsDir)).toEqual(["shop"]);
      // Even if the browser didn't know and uploaded it again: the PC uses its folder and writes nothing.
      const up2 = await request(`/api/link/computers/${pcA.id}/uploads`, ana, "POST", { name: "shop" });
      await request(`/api/link/computers/${pcA.id}/uploads/${up2.json.id}/files`, ana, "POST", { files: [{ path: "app.js", data: b64("theirs\n") }] });
      const again2 = await relay(ana, pcA.id, { kind: "upload", name: "shop", uploadId: up2.json.id, message: "create more.txt", modelId: "mock-editor-v1" });
      expect(again2.result).toMatchObject({ folder: shopDir, reused: true });
      expect(again2.result.uploaded).toBeUndefined();
      await a.finished(String(again2.result.chatId));
      expect(fs.readFileSync(path.join(shopDir, "app.js"), "utf8")).toBe("mine\n");
      await until(async () => !waiting().length, "the second upload deleted too");

      // Too big: refused at the website, with what to do instead.
      const big = await request(`/api/link/computers/${pcA.id}/uploads`, ana, "POST", { name: "monorepo" });
      const tooMany = await request(`/api/link/computers/${pcA.id}/uploads/${big.json.id}/files`, ana, "POST", { files: Array.from({ length: UPLOAD_LIMITS.files + 1 }, (_, i) => ({ path: `f${i}.txt`, data: "" })) });
      expect(tooMany.status).toBe(413);
      expect(tooMany.json.error).toMatch(/Open it in VS Code on your PC/);
      expect(waiting()).toEqual([]);

      // Both ways: the browser's chats are VS Code chats on that PC, and a chat started in VS Code shows in the browser.
      expect(listEditorChats(a.db, shopDir).map((c) => c.id)).toEqual(expect.arrayContaining([String(shop.result.chatId), String(again.result.chatId)]));
      const fromVsCode = await a.engine("POST", "/api/editor/chats", { folder: a.folder, message: "edit util.js", modelId: "mock-editor-v1" });
      expect(fromVsCode.status, JSON.stringify(fromVsCode.json)).toBe(201);
      const vsId = String(fromVsCode.json.runId);
      await a.finished(vsId);
      await until(async () => (await request("/api/link/computers", ana)).json.computers[0].chats.some((c: any) => c.chatId === vsId), "the VS Code chat in Ana's browser");
      expect((await request("/api/link/computers", ben)).json.computers[0].chats.some((c: any) => c.chatId === vsId)).toBe(false);

      // Unlinked: no uploads to it.
      await a.engine("DELETE", "/api/editor/link");
      expect((await request(`/api/link/computers/${pcA.id}/uploads`, ana, "POST", { name: "late" })).status).toBe(404);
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
