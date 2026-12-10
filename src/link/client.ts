import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppPaths } from "../config";
import { catalogWith, connectionForModel } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import type { Db } from "../store/db";
import { chatHistory } from "../server/chat";
import { codeStatus } from "../server/codeService";
import { knownSecrets } from "../server/contextService";
import { EditorError } from "../server/editorService";
import { chatCopy, digestOf, vsCodeChatIds, type ChatCopy } from "./copy";
import { runLinkCommand, type LinkCommand, type LinkMode } from "./commands";
import { defaultProjectsDir, offeredFolders } from "./folders";
import { UPLOAD_LIMITS, type UploadFile, type UploadSource } from "./uploads";

// Milestone 23: "Link your computer". This computer's Runback (the server process) keeps one
// outgoing connection to the website: it copies its VS Code chats up (secrets removed) and long-polls
// for what the account asks from the browser (a follow-up, an approval, Stop, a new chat). No port is
// opened here. The link token lives only in <data dir>/link.json, readable by this user only.

export interface LinkFile {
  version: 1;
  address: string;
  computerId: string;
  token: string;
  mode: LinkMode;
  account: string;
  name: string;
  linkedAt: string;
}

export interface LinkStatus {
  linked: boolean;
  address: string | null;
  account: string | null;
  mode: LinkMode | null;
  name: string | null;
  computerId: string | null;
  /** The last request to the website worked. */
  connected: boolean;
  lastSyncAt: string | null;
  chatsCopied: number;
  lastError: string | null;
}

/** https://…, or http://localhost / 127.0.0.1 (a local preview). Returns the origin. */
export function checkAddress(raw: unknown): string {
  let u: URL;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    throw new EditorError("Enter the website's address, like https://runback.example.com.", 400);
  }
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new EditorError("The website's address must start with https:// (plain http only for localhost).", 400);
  return u.origin;
}

/** A random id for this Runback data folder (not a secret): the website refuses to link its own. */
export function installId(dataDir: string): string {
  const file = path.join(dataDir, "install-id");
  try {
    const id = fs.readFileSync(file, "utf8").trim();
    if (/^[0-9a-f-]{36}$/.test(id)) return id;
  } catch {
    /* first time */
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const id = randomUUID();
  fs.writeFileSync(file, id + "\n");
  return id;
}

/** Create or replace a file that only this user can read (POSIX 0600; on Windows an ACL with only this user). */
export function writeOwnerOnly(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, "", { mode: 0o600 });
  if (process.platform === "win32") {
    // Before the secret goes in: no inherited permissions, full control for this user only.
    const who = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${os.userInfo().username}` : os.userInfo().username;
    try {
      execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${who}:F`], { windowsHide: true, stdio: "ignore" });
    } catch {
      fs.rmSync(file, { force: true });
      throw new EditorError("Couldn't restrict the link file to your Windows account, so the link wasn't saved.", 500);
    }
  }
  fs.writeFileSync(file, text, { mode: 0o600 });
}

class Unlinked extends Error {}

export interface LinkClientOptions {
  db: Db;
  paths: AppPaths;
  fetch?: typeof fetch;
  /** How long the website may hold a poll open (ms). */
  pollWaitMs?: number;
  /** How often to look for changed chats (ms). */
  syncEveryMs?: number;
  /** Changed files on disk ("ready / applied / changed") are re-read at least this often (ms). */
  fullRefreshMs?: number;
  /** Milestone 24: where new projects from the website are created (default: RUNBACK_PROJECTS_DIR or ~/Runback Projects). */
  projectsDir?: string;
  log?: (line: string) => void;
}

export class LinkClient {
  private readonly file: string;
  private link: LinkFile | null = null;
  private generation = 0;
  private abort: AbortController | null = null;
  private sent = new Map<string, { stamp: string; digest: string }>();
  private sentInfo = "";
  private fullSent = false;
  private lastFull = 0;
  private kickTimer: NodeJS.Timeout | null = null;
  private syncing: Promise<void> | null = null;
  private state = { connected: false, lastSyncAt: null as string | null, lastError: null as string | null };
  private readonly fetcher: typeof fetch;

  constructor(private readonly opts: LinkClientOptions) {
    this.file = path.join(opts.paths.dataDir, "link.json");
    this.fetcher = opts.fetch ?? fetch;
  }

  /** Resume a saved link (called when the server starts). */
  start(): void {
    this.link = this.readFile();
    if (this.link) this.run();
  }

  status(): LinkStatus {
    const l = this.link;
    return {
      linked: Boolean(l),
      address: l?.address ?? null,
      account: l?.account ?? null,
      mode: l?.mode ?? null,
      name: l?.name ?? null,
      computerId: l?.computerId ?? null,
      connected: Boolean(l) && this.state.connected,
      lastSyncAt: this.state.lastSyncAt,
      chatsCopied: this.sent.size,
      lastError: this.state.lastError,
    };
  }

  /** Link with the one-time code the website showed. */
  async connect(body: { address?: unknown; code?: unknown; mode?: unknown; name?: unknown }): Promise<LinkStatus> {
    if (this.link) throw new EditorError(`This computer is already linked to ${this.link.address} (${this.link.account}). Unlink it first.`, 409);
    const address = checkAddress(body.address);
    const code = String(body.code ?? "").trim();
    if (!code) throw new EditorError("Enter the code the website shows.", 400);
    const mode: LinkMode = body.mode === "view" ? "view" : "continue";
    const name = String(body.name ?? "").trim().slice(0, 60) || os.hostname();
    let res: Response;
    try {
      res = await this.fetcher(`${address}/link/api/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, installId: installId(this.opts.paths.dataDir), name, mode }),
      });
    } catch (err) {
      throw new EditorError(`Couldn't reach ${address}: ${(err as Error).message}`, 502);
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string; computerId?: string; token?: string; account?: string };
    if (!res.ok || !json.token || !json.computerId) throw new EditorError(json.error ?? `The website refused the link (HTTP ${res.status}).`, res.status >= 400 && res.status < 500 ? 400 : 502);
    const link: LinkFile = { version: 1, address, computerId: json.computerId, token: json.token, mode, account: String(json.account ?? ""), name, linkedAt: new Date().toISOString() };
    writeOwnerOnly(this.file, JSON.stringify(link, null, 2));
    this.link = link;
    this.opts.log?.(`[link] linked to ${address} as ${link.account} (${mode === "continue" ? "view and continue" : "view only"})`);
    this.run();
    return this.status();
  }

  /** Unlink here (and tell the website, if it can be reached). */
  async disconnect(): Promise<LinkStatus> {
    const link = this.link;
    if (!link) return this.status();
    this.stopLoops();
    try {
      await this.fetcher(`${link.address}/link/api/unlink`, { method: "POST", headers: { authorization: `Bearer ${link.token}` } });
    } catch {
      /* the website forgets this computer when it next sees the token, or the account unlinks it there */
    }
    this.forget(null);
    return this.status();
  }

  async stop(): Promise<void> {
    this.stopLoops();
    await this.syncing?.catch(() => undefined);
  }

  /** Copy soon (after a change made from the website). */
  kick(): void {
    if (!this.link || this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.syncNow();
    }, 50);
  }

  // ------------------------------------------------------------------ loops

  private readFile(): LinkFile | null {
    try {
      const l = JSON.parse(fs.readFileSync(this.file, "utf8")) as LinkFile;
      return l.version === 1 && l.token && l.address && l.computerId ? l : null;
    } catch {
      return null;
    }
  }

  private run(): void {
    this.stopLoops();
    const gen = ++this.generation;
    this.abort = new AbortController();
    this.sent.clear();
    this.sentInfo = "";
    this.fullSent = false;
    void this.syncLoop(gen);
    void this.pollLoop(gen, this.abort.signal);
  }

  private stopLoops(): void {
    this.generation++;
    this.abort?.abort();
    this.abort = null;
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.kickTimer = null;
    this.state.connected = false;
  }

  private forget(reason: string | null): void {
    this.stopLoops();
    this.link = null;
    this.sent.clear();
    fs.rmSync(this.file, { force: true });
    this.state.lastError = reason;
    if (reason) this.opts.log?.(`[link] ${reason}`);
  }

  private async call<T>(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const link = this.link;
    if (!link) throw new Unlinked("not linked");
    const res = await this.fetcher(`${link.address}${route}`, {
      method,
      signal,
      headers: { authorization: `Bearer ${link.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401) throw new Unlinked("This computer was unlinked on the website.");
    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    return json;
  }

  private sleep(ms: number, gen: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      if (gen !== this.generation) {
        clearTimeout(t);
        resolve();
      }
    });
  }

  private async pollLoop(gen: number, signal: AbortSignal): Promise<void> {
    let backoff = 1000;
    while (gen === this.generation && this.link) {
      try {
        const r = await this.call<{ commands: LinkCommand[] }>("GET", `/link/api/poll?wait=${this.opts.pollWaitMs ?? 25_000}`, undefined, signal);
        this.state.connected = true;
        backoff = 1000;
        for (const cmd of r.commands ?? []) await this.execute(cmd);
      } catch (err) {
        if (gen !== this.generation) return;
        if (err instanceof Unlinked) return this.forget(err.message);
        this.state.connected = false;
        this.state.lastError = `Can't reach the website: ${(err as Error).message}`;
        await this.sleep(backoff, gen);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  private async execute(cmd: LinkCommand): Promise<void> {
    let outcome: { ok: true; result: Record<string, unknown> } | { ok: false; error: string };
    try {
      outcome = { ok: true, result: await runLinkCommand(this.opts.db, this.opts.paths, this.link!.mode, cmd, { projectsDir: this.projectsDir, upload: (id) => this.fetchUpload(id) }) };
    } catch (err) {
      outcome = { ok: false, error: (err as Error).message };
    }
    this.opts.log?.(`[link] request #${cmd.id} (${cmd.kind}): ${outcome.ok ? "done" : outcome.error}`);
    await this.call("POST", `/link/api/commands/${cmd.id}/result`, outcome).catch((err) => {
      if (err instanceof Unlinked) throw err;
    });
    this.kick();
  }

  /** Milestone 26: an upload the account sent for this computer, fetched part by part from the website (which deletes it once this request is answered). */
  private async fetchUpload(id: string): Promise<UploadSource> {
    const route = `/link/api/uploads/${encodeURIComponent(id)}`;
    const meta = await this.call<{ parts: number; name: string }>("GET", route);
    return {
      parts: Number(meta.parts) || 0,
      read: async (n) => (await this.call<{ files: UploadFile[] }>("GET", `${route}/parts/${n}`)).files ?? [],
    };
  }

  private async syncLoop(gen: number): Promise<void> {
    while (gen === this.generation && this.link) {
      await this.syncNow();
      await this.sleep(this.opts.syncEveryMs ?? 2000, gen);
    }
  }

  private syncNow(): Promise<void> {
    if (!this.syncing) {
      this.syncing = this.syncOnce().finally(() => {
        this.syncing = null;
      });
    }
    return this.syncing;
  }

  /** A cheap fingerprint of a chat: its messages and statuses, the latest one's progress and approvals. */
  private stamp(chatId: string): string {
    const db = this.opts.db;
    const turns = chatHistory(db, chatId);
    const latest = turns[turns.length - 1];
    const ev = db.prepare(`SELECT MAX(seq) AS s FROM events WHERE run_id=?`).get(latest.id) as { s: number | null };
    const ap = db.prepare(`SELECT GROUP_CONCAT(id || status) AS a FROM approvals WHERE run_id=?`).get(latest.id) as { a: string | null };
    const dis = db.prepare(`SELECT COUNT(*) AS n FROM editor_discards WHERE run_id IN (SELECT id FROM runs WHERE id=? OR id IN (SELECT run_id FROM chat_turns WHERE root_id=?))`).get(chatId, chatId) as { n: number } | undefined;
    return [turns.map((t) => `${t.id}:${t.status}`).join(","), ev.s ?? 0, ap.a ?? "", dis?.n ?? 0].join("|");
  }

  private async syncOnce(): Promise<void> {
    const link = this.link;
    if (!link) return;
    const gen = this.generation;
    const { db, paths } = this.opts;
    try {
      const full = Date.now() - this.lastFull > (this.opts.fullRefreshMs ?? 30_000);
      const ids = vsCodeChatIds(db);
      const secrets = knownSecrets(db, paths);
      const changed: ChatCopy[] = [];
      const stamps = new Map<string, { stamp: string; digest: string }>();
      for (const id of ids) {
        const stamp = this.stamp(id);
        const before = this.sent.get(id);
        if (before && before.stamp === stamp && !full) continue;
        const copy = chatCopy(db, paths, id, secrets);
        const digest = digestOf(copy);
        stamps.set(id, { stamp, digest });
        if (before?.digest !== digest) changed.push(copy);
      }
      const removed = [...this.sent.keys()].filter((id) => !ids.includes(id));
      const info = this.computerInfo();
      const infoDigest = digestOf(info);
      if (!changed.length && !removed.length && infoDigest === this.sentInfo && this.fullSent) {
        for (const [id, s] of stamps) this.sent.set(id, s);
        if (full) this.lastFull = Date.now();
        return;
      }
      // Several requests when there's a lot to copy (the website takes up to 8 MB per request).
      const batches: ChatCopy[][] = [[]];
      let size = 0;
      for (const c of changed) {
        const n = JSON.stringify(c).length;
        if (size + n > 6_000_000 && batches[batches.length - 1].length) {
          batches.push([]);
          size = 0;
        }
        batches[batches.length - 1].push(c);
        size += n;
      }
      for (let i = 0; i < batches.length; i++) {
        const last = i === batches.length - 1;
        await this.call("POST", "/link/api/sync", {
          computer: info,
          chats: batches[i],
          removed: last ? removed : [],
          // The first copy after a start lists every chat, so the website drops ones deleted meanwhile.
          ...(last && !this.fullSent ? { all: ids } : {}),
        });
      }
      if (gen !== this.generation) return;
      for (const [id, s] of stamps) this.sent.set(id, s);
      for (const id of removed) this.sent.delete(id);
      this.sentInfo = infoDigest;
      this.fullSent = true;
      if (full) this.lastFull = Date.now();
      this.state.lastSyncAt = new Date().toISOString();
      this.state.connected = true;
      this.state.lastError = null;
    } catch (err) {
      if (gen !== this.generation) return;
      if (err instanceof Unlinked) return this.forget(err.message);
      this.state.lastError = `Couldn't copy chats: ${(err as Error).message}`;
    }
  }

  /** What the website shows about this computer: its folders, models, and whether its worker runs. */
  private get projectsDir(): string {
    return this.opts.projectsDir ?? defaultProjectsDir();
  }

  private computerInfo() {
    const { db, paths } = this.opts;
    const status = codeStatus(db);
    const store = new ConnectionStore(db, paths.dataDir);
    const models = catalogWith(store)
      .map((m) => ({ id: m.id, label: m.label, available: connectionForModel(store, m).available, scripted: m.scripted }))
      .filter((m) => m.available);
    return {
      name: this.link?.name ?? os.hostname(),
      worker: status.runback.online,
      // Milestone 24: every folder a task from the website may use (folders.ts decides; checked again per request).
      folders: offeredFolders(db, this.projectsDir).map((f) => ({ folder: f.folder, name: f.name, vscodeOpen: f.vscodeOpen, chats: f.chats, from: f.from, inProjects: f.inProjects })),
      projectsDir: this.projectsDir,
      models,
      // Milestone 26: what "Upload folder…" may send to this computer.
      uploads: { bytes: UPLOAD_LIMITS.bytes, files: UPLOAD_LIMITS.files },
    };
  }
}
