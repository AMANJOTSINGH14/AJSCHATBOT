import type Database from "better-sqlite3";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import express from "express";
import os from "node:os";
import path from "node:path";
import { EditorError } from "../server/editorService";
import { UPLOAD_LIMITS, UploadStore } from "../link/uploads";
import type { Account } from "./accounts";

// Milestone 23: "Link your computer". Each account can link its own computers. A linked computer's
// Runback copies its VS Code chats here (secrets already removed there) and keeps one long-polling
// request open, through which it receives what the account asks from the browser. This service never
// runs those chats: the computer does, with its own models and keys. Everything is per account: every
// request checks that the computer belongs to the signed-in account.

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
export const CODE_TTL_MS = 10 * 60_000;
/** A relayed request that got no answer for this long is reported as failed. */
const ANSWER_TIMEOUT_MS = 120_000;
const MAX_CHAT_BYTES = 2_000_000;
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
const normalizeCode = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

export interface LinkServiceOptions {
  accounts: Database.Database;
  /** The website's public address (shown with the code). */
  origin: string;
  /** A computer counts as online this long after it last called in (default 40 s; a poll lasts ≤ 25 s). */
  onlineMs?: number;
  /** The longest a poll is held open (default 25 s). */
  maxWaitMs?: number;
  /** Milestone 26: where uploaded folders wait until their PC fetches them (default: the system's temp folder). */
  uploadsDir?: string;
}

/** Milestone 26: uploads one account may have waiting at once (each up to 50 MB). */
const OPEN_UPLOADS = 3;
const validName = (name: string) => Boolean(name) && name.length <= 60 && !/[\\/:*?"<>|\u0000-\u001f]/.test(name) && !name.startsWith(".") && !/[. ]$/.test(name);

interface ComputerRow {
  id: string;
  user_id: string;
  name: string;
  mode: "continue" | "view";
  install_id: string;
  linked: number;
  last_seen: number | null;
  unlinked: number | null;
  info: string;
}

export function linkTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS link_codes (
      digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL, used INTEGER
    );
    CREATE TABLE IF NOT EXISTS computers (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, mode TEXT NOT NULL,
      token_digest TEXT UNIQUE, install_id TEXT NOT NULL, linked INTEGER NOT NULL, last_seen INTEGER, unlinked INTEGER,
      info TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS computers_by_user ON computers(user_id);
    CREATE TABLE IF NOT EXISTS computer_chats (
      computer_id TEXT NOT NULL REFERENCES computers(id), chat_id TEXT NOT NULL, folder TEXT NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (computer_id, chat_id)
    );
    CREATE TABLE IF NOT EXISTS computer_commands (
      id INTEGER PRIMARY KEY, computer_id TEXT NOT NULL REFERENCES computers(id), kind TEXT NOT NULL, payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting', created INTEGER NOT NULL, sent INTEGER, result TEXT, error TEXT
    );
  `);
}

export function linkService(o: LinkServiceOptions) {
  const db = o.accounts;
  linkTables(db);
  const onlineMs = o.onlineMs ?? 40_000;
  const maxWaitMs = o.maxWaitMs ?? 25_000;
  /** Polls held open right now, per computer. */
  const waiters = new Map<string, Set<{ wake: () => void; refuse: () => void; end: () => void }>>();
  const claimFailures = new Map<string, number[]>();
  const uploads = new UploadStore(o.uploadsDir ?? path.join(os.tmpdir(), "runback-link-uploads"));
  const uploadOwner = (userId: string, computerId: string) => `${userId}:${computerId}`;

  const computer = (id: string) => db.prepare(`SELECT * FROM computers WHERE id=? AND unlinked IS NULL`).get(id) as ComputerRow | undefined;
  const mine = (user: Account, id: string) => {
    const c = computer(id);
    return c && c.user_id === user.id ? c : undefined;
  };
  const touch = (id: string) => db.prepare(`UPDATE computers SET last_seen=? WHERE id=?`).run(Date.now(), id);
  const online = (c: Pick<ComputerRow, "last_seen">) => c.last_seen !== null && Date.now() - c.last_seen < onlineMs;
  const wake = (id: string) => {
    for (const w of [...(waiters.get(id) ?? [])]) w.wake();
  };

  function unlink(c: ComputerRow): void {
    db.transaction(() => {
      db.prepare(`UPDATE computers SET unlinked=?, token_digest=NULL WHERE id=?`).run(Date.now(), c.id);
      db.prepare(`DELETE FROM computer_chats WHERE computer_id=?`).run(c.id);
      db.prepare(`UPDATE computer_commands SET status='failed', error='The computer was unlinked.' WHERE computer_id=? AND status IN ('waiting','sent')`).run(c.id);
    })();
    for (const w of [...(waiters.get(c.id) ?? [])]) w.refuse();
  }

  /** Commands that wait for this computer, marked as sent. */
  const take = (id: string) =>
    db.transaction(() => {
      const rows = db.prepare(`SELECT id, kind, payload FROM computer_commands WHERE computer_id=? AND status='waiting' ORDER BY id`).all(id) as { id: number; kind: string; payload: string }[];
      const now = Date.now();
      for (const r of rows) db.prepare(`UPDATE computer_commands SET status='sent', sent=? WHERE id=?`).run(now, r.id);
      return rows.map((r) => ({ id: r.id, kind: r.kind, payload: JSON.parse(r.payload) }));
    })();

  // ------------------------------------------------------------ the computer's side (link token)

  const computerApi = express.Router();
  computerApi.use(express.json({ limit: "8mb" }));

  computerApi.post("/claim", (req, res) => {
    const ip = req.socket.remoteAddress ?? "?";
    const now = Date.now();
    const recent = (claimFailures.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
    if (recent.length >= 20) return res.status(429).json({ error: "Too many wrong codes. Wait 15 minutes and try again." });
    const fail = (status: number, error: string) => {
      claimFailures.set(ip, [...recent, now]);
      res.status(status).json({ error });
    };
    const code = normalizeCode(req.body?.code);
    const installId = String(req.body?.installId ?? "");
    if (!/^[0-9a-f-]{36}$/.test(installId)) return fail(400, "This Runback is too old to link. Update it and try again.");
    const row = code ? (db.prepare(`SELECT * FROM link_codes WHERE digest=?`).get(digest(code)) as { digest: string; user_id: string; expires: number; used: number | null } | undefined) : undefined;
    if (!row) return fail(400, "That code isn't right. Check it, or make a new one on the website (Code → Link a computer).");
    if (row.used) return fail(400, "That code was already used. Make a new one on the website.");
    if (row.expires < now) return fail(400, "That code has expired (codes last 10 minutes). Make a new one on the website.");
    const other = db.prepare(`SELECT * FROM computers WHERE install_id=? AND unlinked IS NULL`).get(installId) as ComputerRow | undefined;
    if (other && other.user_id !== row.user_id)
      return fail(409, "This computer is linked to another account. Unlink it there (or in VS Code) first.");
    const user = db.prepare(`SELECT id, email FROM users WHERE id=? AND disabled=0`).get(row.user_id) as { id: string; email: string } | undefined;
    if (!user) return fail(400, "That account can't link computers.");
    const token = `rbl_${randomBytes(32).toString("base64url")}`;
    const id = randomUUID();
    const name = String(req.body?.name ?? "").trim().slice(0, 60) || "My computer";
    const mode = req.body?.mode === "view" ? "view" : "continue";
    db.transaction(() => {
      db.prepare(`UPDATE link_codes SET used=? WHERE digest=?`).run(now, row.digest);
      if (other) unlink(other); // the same account linking the same computer again: the new link replaces it
      db.prepare(`INSERT INTO computers (id, user_id, name, mode, token_digest, install_id, linked, last_seen) VALUES (?,?,?,?,?,?,?,?)`)
        .run(id, user.id, name, mode, digest(token), installId, now, now);
    })();
    res.json({ computerId: id, token, account: user.email, mode });
  });

  /** Every other computer route: the link token (only its digest is stored here). */
  computerApi.use((req, res, next) => {
    const m = /^Bearer (rbl_[A-Za-z0-9_-]{20,})$/.exec(req.get("authorization") ?? "");
    const c = m ? (db.prepare(`SELECT * FROM computers WHERE token_digest=? AND unlinked IS NULL`).get(digest(m[1])) as ComputerRow | undefined) : undefined;
    if (!c) return res.status(401).json({ error: "This computer isn't linked (it was unlinked, or the link is unknown)." });
    res.locals.computer = c;
    next();
  });

  computerApi.get("/poll", (req, res) => {
    const c = res.locals.computer as ComputerRow;
    touch(c.id);
    const first = take(c.id);
    if (first.length) return res.json({ commands: first });
    const wait = Math.max(0, Math.min(maxWaitMs, Number(req.query.wait) || maxWaitMs));
    let done = false;
    const set = waiters.get(c.id) ?? new Set();
    waiters.set(c.id, set);
    const finish = () => {
      done = true;
      clearTimeout(timer);
      set.delete(entry);
      if (!set.size) waiters.delete(c.id);
    };
    const entry = {
      wake: () => {
        if (done) return;
        const cmds = take(c.id);
        if (!cmds.length) return;
        finish();
        touch(c.id);
        res.json({ commands: cmds });
      },
      refuse: () => {
        if (done) return;
        finish();
        res.status(401).json({ error: "This computer was unlinked." });
      },
      // The service is stopping: an ordinary empty answer (the computer polls again later).
      end: () => {
        if (done) return;
        finish();
        res.json({ commands: [] });
      },
    };
    const timer = setTimeout(() => {
      if (done) return;
      finish();
      if (!req.socket.destroyed) touch(c.id);
      res.json({ commands: [] });
    }, wait);
    set.add(entry);
    req.on("close", () => {
      if (!done && !res.headersSent) finish();
    });
  });

  computerApi.post("/sync", (req, res) => {
    const c = res.locals.computer as ComputerRow;
    const body = req.body ?? {};
    const chats = Array.isArray(body.chats) ? body.chats : [];
    const now = Date.now();
    db.transaction(() => {
      if (body.computer && typeof body.computer === "object") db.prepare(`UPDATE computers SET info=? WHERE id=?`).run(JSON.stringify(body.computer).slice(0, 200_000), c.id);
      for (const chat of chats) {
        const data = JSON.stringify(chat);
        if (typeof chat?.chatId !== "string" || data.length > MAX_CHAT_BYTES) continue;
        db.prepare(`INSERT INTO computer_chats (computer_id, chat_id, folder, title, status, updated, data) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(computer_id, chat_id) DO UPDATE SET folder=excluded.folder, title=excluded.title, status=excluded.status, updated=excluded.updated, data=excluded.data`)
          .run(c.id, chat.chatId, String(chat.folder ?? ""), String(chat.title ?? "").slice(0, 200), String(chat.status ?? ""), now, data);
      }
      for (const id of Array.isArray(body.removed) ? body.removed : []) db.prepare(`DELETE FROM computer_chats WHERE computer_id=? AND chat_id=?`).run(c.id, String(id));
      if (Array.isArray(body.all)) {
        const keep = new Set(body.all.map(String));
        for (const r of db.prepare(`SELECT chat_id FROM computer_chats WHERE computer_id=?`).all(c.id) as { chat_id: string }[])
          if (!keep.has(r.chat_id)) db.prepare(`DELETE FROM computer_chats WHERE computer_id=? AND chat_id=?`).run(c.id, r.chat_id);
      }
    })();
    touch(c.id);
    res.json({ ok: true, chats: chats.length });
  });

  computerApi.post("/commands/:id/result", (req, res) => {
    const c = res.locals.computer as ComputerRow;
    const ok = req.body?.ok === true;
    const r = db.prepare(`UPDATE computer_commands SET status=?, result=?, error=? WHERE id=? AND computer_id=? AND status='sent'`)
      .run(ok ? "done" : "failed", ok ? JSON.stringify(req.body?.result ?? {}) : null, ok ? null : String(req.body?.error ?? "Failed.").slice(0, 2000), Number(req.params.id), c.id);
    touch(c.id);
    // Milestone 26: the PC has the uploaded folder now (or refused it): this website's copy goes.
    const cmd = db.prepare(`SELECT kind, payload FROM computer_commands WHERE id=? AND computer_id=?`).get(Number(req.params.id), c.id) as { kind: string; payload: string } | undefined;
    if (r.changes && cmd?.kind === "upload") uploads.remove((JSON.parse(cmd.payload) as { uploadId?: string }).uploadId);
    res.status(r.changes ? 200 : 404).json(r.changes ? { ok: true } : { error: "No such request." });
  });

  // Milestone 26: an upload the account sent for THIS computer, part by part (deleted once the request is answered).
  computerApi.get("/uploads/:id", (req, res) => {
    const c = res.locals.computer as ComputerRow;
    const meta = uploads.get(req.params.id, uploadOwner(c.user_id, c.id));
    if (!meta) return res.status(404).json({ error: "That upload isn't here (it expired or was used)." });
    res.json({ name: meta.name, parts: meta.parts, files: meta.files, bytes: meta.bytes });
  });
  computerApi.get("/uploads/:id/parts/:n", (req, res) => {
    const c = res.locals.computer as ComputerRow;
    if (!uploads.get(req.params.id, uploadOwner(c.user_id, c.id))) return res.status(404).json({ error: "That upload isn't here (it expired or was used)." });
    try {
      res.json({ files: uploads.part(req.params.id, Number(req.params.n)) });
    } catch (err) {
      res.status(err instanceof EditorError ? err.status : 400).json({ error: (err as Error).message });
    }
  });

  computerApi.post("/unlink", (_req, res) => {
    unlink(res.locals.computer as ComputerRow);
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ the account's side (the browser)

  const view = (c: ComputerRow) => {
    const chats = db.prepare(`SELECT chat_id AS chatId, title, folder, status, updated FROM computer_chats WHERE computer_id=? ORDER BY updated DESC`).all(c.id);
    return {
      id: c.id,
      name: c.name,
      mode: c.mode,
      online: online(c),
      lastSeenAt: c.last_seen ? new Date(c.last_seen).toISOString() : null,
      linkedAt: new Date(c.linked).toISOString(),
      info: JSON.parse(c.info || "{}"),
      chats,
    };
  };

  function browser(req: express.Request, res: express.Response, user: Account) {
    const path = req.path;
    if (req.method === "GET" && path === "/api/link/computers") {
      const rows = db.prepare(`SELECT * FROM computers WHERE user_id=? AND unlinked IS NULL ORDER BY linked`).all(user.id) as ComputerRow[];
      return res.json({ computers: rows.map(view), address: o.origin });
    }
    if (req.method === "POST" && path === "/api/link/codes") {
      let code = "";
      for (let i = 0; i < 8; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      const expires = Date.now() + CODE_TTL_MS;
      db.transaction(() => {
        db.prepare(`DELETE FROM link_codes WHERE user_id=? AND used IS NULL`).run(user.id); // one open code per account
        db.prepare(`DELETE FROM link_codes WHERE expires < ?`).run(Date.now() - 24 * 3600_000);
        db.prepare(`INSERT INTO link_codes (digest, user_id, expires) VALUES (?,?,?)`).run(digest(code), user.id, expires);
      })();
      return res.status(201).json({ code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: new Date(expires).toISOString(), address: o.origin });
    }
    let m = /^\/api\/link\/computers\/([^/]+)$/.exec(path);
    if (req.method === "DELETE" && m) {
      const c = mine(user, m[1]);
      if (!c) return res.status(404).json({ error: "Computer not found." });
      unlink(c);
      return res.json({ ok: true });
    }
    m = /^\/api\/link\/computers\/([^/]+)\/chats\/([^/]+)$/.exec(path);
    if (req.method === "GET" && m) {
      const c = mine(user, m[1]);
      const row = c && (db.prepare(`SELECT data FROM computer_chats WHERE computer_id=? AND chat_id=?`).get(c.id, m[2]) as { data: string } | undefined);
      if (!c || !row) return res.status(404).json({ error: "Chat not found." });
      return res.json({ computer: view(c), chat: JSON.parse(row.data) });
    }
    // Milestone 26: "Upload folder…": the browser sends the folder in parts; it waits here until the PC fetches it.
    m = /^\/api\/link\/computers\/([^/]+)\/uploads(?:\/([0-9a-f]{24})(\/files)?)?$/.exec(path);
    if (m) {
      const c = mine(user, m[1]);
      if (!c) return res.status(404).json({ error: "Computer not found." });
      const owner = uploadOwner(user.id, c.id);
      try {
        if (req.method === "POST" && !m[2]) {
          if (c.mode !== "continue") return res.status(403).json({ error: "This computer is linked as View only." });
          if (!online(c)) return res.status(409).json({ error: "That computer is offline. Turn it on and start Runback (open VS Code) to send it a folder." });
          uploads.sweep();
          if (uploads.count(`${user.id}:`) >= OPEN_UPLOADS) return res.status(429).json({ error: "Several uploads are still waiting. Wait for them to finish, then try again." });
          const meta = uploads.create(owner, String(req.body?.name ?? "").trim());
          return res.status(201).json({ id: meta.id, limits: UPLOAD_LIMITS });
        }
        if (req.method === "POST" && m[2] && m[3]) {
          const meta = uploads.add(m[2], owner, req.body?.files);
          return res.json({ files: meta.files, bytes: meta.bytes });
        }
        if (req.method === "DELETE" && m[2] && !m[3]) {
          if (uploads.get(m[2], owner)) uploads.remove(m[2]);
          return res.json({ ok: true });
        }
      } catch (err) {
        return res.status(err instanceof EditorError ? err.status : 400).json({ error: (err as Error).message });
      }
      return res.status(404).json({ error: "Resource unavailable." });
    }
    m = /^\/api\/link\/computers\/([^/]+)\/commands$/.exec(path);
    if (req.method === "POST" && m) {
      const c = mine(user, m[1]);
      if (!c) return res.status(404).json({ error: "Computer not found." });
      if (c.mode !== "continue") return res.status(403).json({ error: "This computer is linked as View only. Link it again with “View and continue from the browser” to send from here." });
      if (!online(c)) return res.status(409).json({ error: "That computer is offline. Turn it on and start Runback (open VS Code) to continue from here." });
      const b = req.body ?? {};
      const kind = String(b.kind ?? "");
      const chatId = typeof b.chatId === "string" ? b.chatId : "";
      const known = chatId && db.prepare(`SELECT 1 FROM computer_chats WHERE computer_id=? AND chat_id=?`).get(c.id, chatId);
      let payload: Record<string, unknown>;
      if (kind === "message") {
        if (!known) return res.status(404).json({ error: "Chat not found." });
        const message = String(b.message ?? "").trim();
        if (!message || message.length > 100_000) return res.status(400).json({ error: "Enter a message first." });
        payload = { chatId, message, modelId: typeof b.modelId === "string" ? b.modelId : undefined, orchestration: b.orchestration };
      } else if (kind === "approval") {
        if (!known) return res.status(404).json({ error: "Chat not found." });
        if (b.decision !== "approved" && b.decision !== "denied") return res.status(400).json({ error: "decision must be approved or denied" });
        payload = { chatId, approvalId: Number(b.approvalId), decision: b.decision };
      } else if (kind === "stop") {
        if (!known) return res.status(404).json({ error: "Chat not found." });
        payload = { chatId };
      } else if (kind === "upload") {
        // Milestone 26: an uploaded folder, or (nothing uploaded) the folder of that name the PC already has.
        const message = String(b.message ?? "").trim();
        if (!message || message.length > 100_000) return res.status(400).json({ error: "Enter a message first." });
        const name = String(b.name ?? "").trim();
        if (!validName(name)) return res.status(400).json({ error: "Give the folder a plain name (no slashes or other path characters)." });
        const uploadId = typeof b.uploadId === "string" && b.uploadId ? b.uploadId : undefined;
        if (uploadId && !uploads.get(uploadId, uploadOwner(user.id, c.id))) return res.status(404).json({ error: "That upload isn't here (it expired or was used). Choose the folder again." });
        payload = { name, uploadId, message, modelId: typeof b.modelId === "string" ? b.modelId : undefined, orchestration: b.orchestration, commands: b.commands === "docker" || b.commands === "computer" ? b.commands : undefined };
      } else if (kind === "newChat" || kind === "newProject") {
        // Milestone 24: a new Code task on that computer, in a folder it offers or as a new project in its
        // projects folder. The computer checks the folder (or the name) again: it never takes a path from here.
        const message = String(b.message ?? "").trim();
        if (!message || message.length > 100_000) return res.status(400).json({ error: "Enter a message first." });
        const common = { message, modelId: typeof b.modelId === "string" ? b.modelId : undefined, orchestration: b.orchestration, commands: b.commands === "docker" || b.commands === "computer" ? b.commands : undefined };
        if (kind === "newChat") {
          const folder = String(b.folder ?? "");
          const folders = (JSON.parse(c.info || "{}").folders ?? []) as Array<{ folder: string }>;
          if (!folders.some((f) => f.folder.toLowerCase() === folder.toLowerCase())) return res.status(400).json({ error: `${c.name} doesn't offer that folder. Choose one from its list, or start a new project.` });
          payload = { folder, ...common };
        } else {
          const name = String(b.name ?? "").trim();
          if (!name || name.length > 60 || /[\\/:*?"<>|]/.test(name) || name.startsWith(".")) return res.status(400).json({ error: "Give the new project a plain folder name (no slashes or other path characters)." });
          payload = { name, ...common };
        }
      } else return res.status(400).json({ error: "Unknown request." });
      const r = db.prepare(`INSERT INTO computer_commands (computer_id, kind, payload, created) VALUES (?,?,?,?)`).run(c.id, kind, JSON.stringify(payload), Date.now());
      wake(c.id);
      return res.status(202).json({ id: Number(r.lastInsertRowid) });
    }
    m = /^\/api\/link\/commands\/(\d+)$/.exec(path);
    if (req.method === "GET" && m) {
      const row = db.prepare(`SELECT k.* FROM computer_commands k JOIN computers c ON c.id = k.computer_id WHERE k.id=? AND c.user_id=?`).get(Number(m[1]), user.id) as
        | { id: number; status: string; sent: number | null; created: number; result: string | null; error: string | null }
        | undefined;
      if (!row) return res.status(404).json({ error: "Request not found." });
      const stale = row.status !== "done" && row.status !== "failed" && Date.now() - (row.sent ?? row.created) > ANSWER_TIMEOUT_MS;
      if (stale) db.prepare(`UPDATE computer_commands SET status='failed', error='No answer from the computer.' WHERE id=? AND status IN ('waiting','sent')`).run(row.id);
      return res.json({
        id: row.id,
        status: stale ? "failed" : row.status,
        result: row.result ? JSON.parse(row.result) : null,
        error: stale ? "No answer from the computer." : row.error,
      });
    }
    return res.status(404).json({ error: "Resource unavailable." });
  }

  return {
    computerApi,
    browser,
    close() {
      for (const set of [...waiters.values()]) for (const w of [...set]) w.end();
    },
  };
}
