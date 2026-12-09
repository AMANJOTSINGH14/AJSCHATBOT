import express from "express";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { appPaths } from "../config";
import { createApp } from "../server/app";
import { openDb, type Db } from "../store/db";
import { startWorker } from "../worker/worker";
import { findModel } from "../core/models";
import { catalogWith, connectionForModel } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import type { Sandbox } from "../sandbox/docker";
import {
  AccountError, beginSession, currentUser, googleVerifier, limitsOf, listUsers, openAccounts, sessionAge, signIn, signOut, signUp, updateUser,
  type Account, type Identity,
} from "./accounts";
import { usageMeter, type Limits, type PersonLimits } from "./usage";
import { replaceFolderContents } from "../server/turnFiles";

// Hosted AJS: each person signs up with email + password (Google sign-in only if configured).
//   - The ADMIN (the first account, or RUNBACK_ADMIN_EMAIL) gets the full app on the operator's own data:
//     their existing chats, Settings → Connections & billing, every model, every project type.
//   - Everyone else gets a PRIVATE Just-chat workspace (own SQLite database + folders). Their model calls
//     use the admin's connections, which they never see, and only the models the admin allows them.
//     Models served through the admin's personal ChatGPT plan are never offered to other people.
// The admin sets each person's daily spending limit, requests per minute and models on /admin; every
// model call and every submitted message is checked against them.

export interface HostedOptions {
  directory: string; webDir: string; origin: string; limits: Limits;
  /** Default models for people the admin hasn't configured yet (default: the free scripted chat model). */
  models: string[];
  /** The operator's (admin's) data folder: their chats, connections and keys. Default: <directory>/operator. */
  operatorDir?: string;
  /** Sandbox for the admin's project work (the normal app's Docker sandbox). Default: none (chat only). */
  sandbox?: Sandbox;
  /** Optional Google web client: shows "Continue with Google" next to email + password. */
  clientId?: string;
  /** This email is the admin. Without it, the first account ever created is the admin. */
  adminEmail?: string;
  /** Models the operator states are free on their keys (e.g. a free-plan Groq key): never charged against the spending allowances. */
  freeModels?: string[];
  verify?: (credential: string) => Promise<Identity | undefined>;
  /** Milestone 16: memory across chats for people (each person's memory is private, in their own database). Default on. */
  memory?: boolean;
}

/**
 * Local preview: http://localhost:<port> or http://127.0.0.1:<port> on this computer only (browsers
 * treat loopback as a secure context). Everything else must be a canonical HTTPS origin.
 */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1") && u.origin === origin;
  } catch {
    return false;
  }
}
function cookie(req: express.Request, name: string) {
  return (req.headers.cookie ?? "").split(";").map(c => c.trim()).find(c => c.startsWith(name + "="))?.slice(name.length + 1) ?? "";
}
function scriptJson(value: unknown) { return JSON.stringify(value).replace(/</g, "\\u003c"); }
function esc(s: string) { return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!); }

const chatSandbox: Sandbox = {
  async status() { return { available: false, kind: "none", image: "", detail: "Hosted chat", limits: { memory: "", cpus: "", pids: 0, user: "" } }; },
  async runCommand() { throw new Error("Commands are unavailable in hosted chat."); },
};

// Only publish the chat API in hosted mode. New local/admin routes stay private by default.
const reads = /^\/api\/(config|status|chats|connections|evals|evals\/[^/]+|runs|runs\/[^/]+(?:\/checkpoints|\/patch|\/turn-files|\/project\.zip)?|context-snapshots\/\d+(?:\/download)?|approvals\/pending|memory)$/;
const writes = /^\/api\/(runs|route\/preview|runs\/[^/]+\/(messages|retry|switch-model|cancel|review|save-changes|keep-unsaved)|context\/preview|chats\/[^/]+\/(context-snapshot|context)|approvals\/\d+|settings\/memory|memory\/(entries|entries\/\d+|changes\/\d+\/undo|reset))$/;
/** Changing connections or billing: the admin only (people see the same tab, read-only). */
const operatorOnly = /^\/(api\/connections\/|api\/settings\/billing|oauth\/)/;
const deletes = /^\/api\/(chats\/[^/]+(?:\/context)?|queue\/\d+|memory\/entries\/\d+)$/;

/** At most this many failed sign-ins per email (and per address) in 15 minutes. */
const MAX_FAILED_SIGNINS = 10;

export function hostedService(opts: HostedOptions) {
  const local = isLoopbackOrigin(opts.origin);
  let https = false;
  try { https = new URL(opts.origin).protocol === "https:" && new URL(opts.origin).origin === opts.origin; } catch { /* invalid origin */ }
  if (!https && !local)
    throw new Error("Configure a canonical HTTPS origin (RUNBACK_PUBLIC_ORIGIN), or http://localhost:<port> for a local preview.");
  // __Host- cookies need HTTPS; the local preview (plain http on loopback only) uses ordinary host-only cookies.
  const sessionCookie = local ? "runback-session" : "__Host-runback";
  const challengeCookie = local ? "runback-login" : "__Host-runback-login";
  const cookieFlags = { secure: !local, httpOnly: true, sameSite: "lax" as const, path: "/" };
  // The admin's own workspace = the operator data (existing chats, connections). Its connections serve everyone.
  const operatorDir = opts.operatorDir ?? path.join(opts.directory, "operator");
  const operatorPaths = appPaths(operatorDir);
  const operatorDb = openDb(operatorPaths.dbFile);
  const store = new ConnectionStore(operatorDb, operatorDir);
  const unknown = opts.models.filter((id) => !catalogWith(store).some((m) => m.id === id));
  if (unknown.length) { operatorDb.close(); throw new Error(`Unknown model id(s) in RUNBACK_MODELS: ${unknown.join(", ")}.`); }
  for (const limit of Object.values(opts.limits)) if (!Number.isFinite(limit) || limit <= 0) throw new Error("Hosted limits must be positive numbers.");
  for (const n of [opts.limits.parallel, opts.limits.callsPerMinute]) if (!Number.isSafeInteger(n)) throw new Error("Call limits must be whole numbers.");
  const index = fs.readFileSync(path.join(opts.webDir, "index.html"), "utf8");
  const accounts = openAccounts(opts.directory);
  /** Every model the admin's connections can run right now (+ the scripted mocks). */
  const enabledModels = () => catalogWith(store).filter((m) => { const c = connectionForModel(store, m); return c.available && !c.billingBlocked; });
  /** Models that run on the admin's personal ChatGPT plan (shown as such on the admin page). */
  const onPlan = (id: string) => {
    const m = catalogWith(store).find((x) => x.id === id);
    return Boolean(m && m.provider !== "mock" && connectionForModel(store, m).connection?.method === "chatgpt_plan");
  };
  /** Everything the admin's connections can run can be given to people (the admin decides per person). */
  const assignable = () => enabledModels().map((m) => m.id);
  /** What a person can use until the admin changes it: the same models as the admin (or RUNBACK_MODELS if set). */
  const defaultModels = () => (opts.models.length ? opts.models : assignable());
  const allowed = { has: (id: string) => enabledModels().some((m) => m.id === id) };
  const isAdmin = (id: string) => (accounts.prepare("SELECT role FROM users WHERE id=?").get(id) as { role: string } | undefined)?.role === "admin";

  /** One person's effective limits: what the admin set for them, else the service defaults. The admin has none. */
  const personLimits = (id: string): PersonLimits => {
    if (isAdmin(id)) return { dailyUsd: Infinity, callsPerMinute: Infinity, models: new Set(enabledModels().map((m) => m.id)), exempt: true };
    const row = accounts.prepare("SELECT limits FROM users WHERE id=?").get(id) as { limits: string | null } | undefined;
    const l = limitsOf(row ?? { limits: null });
    const ok = new Set(assignable());
    return {
      dailyUsd: l.dailyUsd ?? opts.limits.userDailyUsd,
      callsPerMinute: l.callsPerMinute ?? opts.limits.callsPerMinute,
      models: new Set((l.models ?? defaultModels()).filter((m) => ok.has(m))),
    };
  };
  const meter = usageMeter(accounts, opts.limits, allowed, new Set(opts.freeModels ?? []), personLimits);
  const google = Boolean(opts.clientId);
  const verify = opts.verify ?? (google ? googleVerifier(opts.clientId!) : async () => undefined);
  const failures = new Map<string, number[]>();
  const tooManyFailures = (...keys: string[]) => {
    const now = Date.now();
    return keys.some((k) => (failures.get(k) ?? []).filter((t) => now - t < 15 * 60_000).length >= MAX_FAILED_SIGNINS);
  };
  const recordFailure = (...keys: string[]) => {
    const now = Date.now();
    for (const k of keys) failures.set(k, [...(failures.get(k) ?? []).filter((t) => now - t < 15 * 60_000), now]);
  };

  const app = express();
  app.disable("x-powered-by");
  app.use("/assets", express.static(path.join(opts.webDir, "assets"), { index: false }));
  app.use((_req, res, next) => {
    res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY" });
    next();
  });
  app.post(["/api/runs", "/api/runs/:id/messages"], express.json({ limit: "7mb" }));
  app.post("/api/runs/:id/folder-snapshot", express.json({ limit: "36mb" }));
  app.use(express.json({ limit: "1mb" }));
  app.use((req, res, next) => {
    if (!["GET", "HEAD"].includes(req.method) && req.headers.origin !== opts.origin)
      return res.status(403).json({ error: "Invalid request origin." });
    next();
  });

  /**
   * A person's Empty-folder project: <hosted>/projects/<person>/<name>, never anywhere else on this
   * computer. The name is what they typed (only its last part, made safe); a used name gets -2, -3….
   */
  function personProjectDir(id: string, typed: unknown, reserve: boolean): string {
    const base = path.join(opts.directory, "projects", id);
    fs.mkdirSync(base, { recursive: true });
    const last = String(typed ?? "").split(/[\\/]/).filter(Boolean).pop() ?? "";
    const name = last.replace(/[^A-Za-z0-9._ -]/g, "-").replace(/^[.\s-]+|[.\s]+$/g, "").slice(0, 60) || "project";
    let dir = path.join(base, name);
    for (let n = 2; fs.existsSync(dir) && fs.readdirSync(dir).length > 0; n++) dir = path.join(base, `${name}-${n}`);
    if (reserve) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  // The admin's full app, on the operator's own data (kept open while the service runs).
  let adminSpace: { api: express.Express; worker: ReturnType<typeof startWorker> } | undefined;
  function admin(id: string) {
    adminSpace ??= {
      api: createApp(operatorDb, operatorPaths, opts.sandbox ?? chatSandbox),
      // editorRuns: false: the operator database is the local data folder, whose VS Code chats need the local worker.
      worker: startWorker({ db: operatorDb, sandbox: opts.sandbox ?? chatSandbox, dataDir: operatorDir, editorRuns: false, wrapProvider: (model, provider) => meter(id, model, provider) }),
    };
    return adminSpace;
  }

  function openWorkspace(id: string) {
    const paths = appPaths(path.join(opts.directory, "workspaces", id));
    const db = openDb(paths.dbFile);
    // This person's chats stay in their own database; provider connections come from the admin's store.
    ConnectionStore.useOperatorStore(db, { db: operatorDb, dataDir: operatorDir });
    const sandbox = opts.sandbox ?? chatSandbox;
    const memoryDisabled = opts.memory === false ? "Memory is turned off on this service by the admin." : undefined;
    const api = createApp(db, paths, sandbox, undefined, { memoryDisabled });
    const worker = startWorker({ db, sandbox, dataDir: paths.dataDir, editorRuns: false, concurrency: opts.limits.parallel,
      wrapProvider: (model, provider) => meter(id, model, provider),
      // The memory extractor may only use models the admin gave this person (its cost counts against their allowance).
      memoryDisabled, memoryModelFilter: (modelId) => personLimits(id).models.has(modelId) });
    return { api, worker, db, touched: Date.now() };
  }
  const spaces = new Map<string, ReturnType<typeof openWorkspace>>();
  function workspace(id: string) {
    let space = spaces.get(id);
    if (!space) { space = openWorkspace(id); spaces.set(id, space); }
    space.touched = Date.now();
    return space;
  }
  function hasWork(db: Db) {
    return Boolean(db.prepare(`SELECT 1 FROM runs WHERE status IN ('running','queued','awaiting_approval')
      UNION ALL SELECT 1 FROM context_snapshots WHERE status IN ('queued','running')
      UNION ALL SELECT 1 FROM chat_queue q WHERE q.status='waiting' AND NOT EXISTS
        (SELECT 1 FROM runs r JOIN chat_turns t ON t.run_id=r.id WHERE t.root_id=q.root_id AND r.status='paused')
      LIMIT 1`).get());
  }
  // Recover outstanding work even when the owner has not signed back in.
  for (const { id } of accounts.prepare("SELECT id FROM users").all() as { id: string }[]) {
    const file = appPaths(path.join(opts.directory, "workspaces", id)).dbFile;
    if (!fs.existsSync(file)) continue;
    const db = openDb(file);
    ConnectionStore.useOperatorStore(db, { db: operatorDb, dataDir: operatorDir });
    let resume: boolean;
    try { resume = hasWork(db); } finally { db.close(); }
    if (resume) workspace(id);
  }

  const closing = new Set<Promise<void>>();
  function releaseIdle() {
    for (const [id, space] of spaces) {
      if (Date.now() - space.touched < 300000) continue;
      if (hasWork(space.db)) continue;
      spaces.delete(id);
      const done = space.worker.stop().then(() => space.db.close()).then(() => { closing.delete(done); });
      closing.add(done);
    }
  }
  const cleanup = setInterval(releaseIdle, 60000);
  cleanup.unref();

  // ---------------------------------------------------------------------------
  // Sign up / sign in / sign out
  // ---------------------------------------------------------------------------

  const signInPage = (nonce: string | null) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in to AJS</title>
<style>
  :root{color-scheme:light dark;--bg:#faf9f6;--card:#fffefc;--text:#2a2c28;--muted:#686c62;--border:#dedfd6;--accent:#96512e;--bad:#ad3e36}
  @media (prefers-color-scheme:dark){:root{--bg:#242522;--card:#2c2e2a;--text:#eeeee6;--muted:#adafa4;--border:#43463e;--accent:#e2a481;--bad:#ec9a93}}
  body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}
  main{max-width:24rem;margin:12vh auto;padding:0 16px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:20px}
  h1{font-size:1.5rem;margin:0 0 4px} p{margin:0 0 16px;color:var(--muted)}
  .tabs{display:flex;gap:6px;margin-bottom:14px} .tabs button{flex:1;background:none;border:1px solid var(--border);color:var(--text);padding:8px;border-radius:8px;cursor:pointer}
  .tabs button[aria-pressed=true]{border-color:var(--accent);color:var(--accent);font-weight:600}
  label{display:block;font-size:14px;margin:10px 0 4px} input{box-sizing:border-box;width:100%;padding:9px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--text);font:inherit}
  button.primary{margin-top:16px;width:100%;padding:10px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
  #status{color:var(--bad);margin-top:12px;min-height:1.5em} .or{text-align:center;margin:16px 0 8px;color:var(--muted);font-size:14px}
</style>
<main><div class="card"><h1>AJS</h1><p>Sign in to your private workspace. Only you can see your chats.</p>
<div class="tabs" role="group"><button type="button" id="tab-in" aria-pressed="true">Sign in</button><button type="button" id="tab-up" aria-pressed="false">Create account</button></div>
<form id="form"><label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
<label for="password">Password</label><input id="password" type="password" autocomplete="current-password" minlength="8" required>
<button class="primary" id="submit" type="submit">Sign in</button></form>
${nonce ? `<div class="or">or</div><div id="google"></div>` : ""}
<div id="status" role="status"></div></div></main>
<script>
let mode="in";const $=id=>document.getElementById(id);
function setMode(m){mode=m;$("tab-in").setAttribute("aria-pressed",m==="in");$("tab-up").setAttribute("aria-pressed",m==="up");$("submit").textContent=m==="in"?"Sign in":"Create account";$("password").autocomplete=m==="in"?"current-password":"new-password";$("status").textContent=""}
$("tab-in").onclick=()=>setMode("in");$("tab-up").onclick=()=>setMode("up");
$("form").onsubmit=async e=>{e.preventDefault();$("submit").disabled=true;$("status").textContent="";
  try{const r=await fetch(mode==="in"?"/account/signin":"/account/signup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:$("email").value,password:$("password").value})});
    if(r.ok){location.replace("/");return}$("status").textContent=(await r.json()).error||"Please try again."}
  catch{$("status").textContent="Could not reach the server. Please try again."}finally{$("submit").disabled=false}};
</script>
${nonce ? `<script>function init(){google.accounts.id.initialize({client_id:${scriptJson(opts.clientId)},nonce:${scriptJson(nonce)},callback:async function(answer){
  try{const r=await fetch('/account/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({credential:answer.credential})});
  if(r.ok){location.replace('/');return}document.getElementById('status').textContent=(await r.json()).error}catch{document.getElementById('status').textContent='Sign-in could not be completed. Please try again.'}}});
  google.accounts.id.renderButton(document.getElementById('google'),{theme:'outline',size:'large',text:'continue_with'})}</script>
<script src="https://accounts.google.com/gsi/client" async onload="init()"></script>` : ""}</html>`;

  app.get("/", (req, res) => {
    const user = currentUser(accounts, cookie(req, sessionCookie));
    if (user) return res.type("html").send(index.replace("</head>", () =>
      "<script>window.runbackAccount=" + scriptJson({ id: user.id, email: user.email, role: user.role, preferences: JSON.parse(user.preferences) }) + ";</script></head>"));
    let nonce: string | null = null;
    if (google) {
      nonce = randomBytes(32).toString("hex");
      res.cookie(challengeCookie, nonce, { ...cookieFlags, maxAge: 300000 });
    }
    res.type("html").send(signInPage(nonce));
  });

  const startSession = (req: express.Request, res: express.Response, token: string) => {
    signOut(accounts, cookie(req, sessionCookie)); // replace any session this browser had
    res.cookie(sessionCookie, token, { ...cookieFlags, maxAge: sessionAge }).json({ ok: true });
  };
  app.post("/account/signup", (req, res) => {
    try {
      const s = signUp(accounts, req.body?.email, req.body?.password, opts.adminEmail);
      startSession(req, res, s.token);
    } catch (err) {
      res.status(err instanceof AccountError ? 400 : 500).json({ error: err instanceof AccountError ? err.message : "Sign-up failed. Please try again." });
    }
  });
  app.post("/account/signin", (req, res) => {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const ip = req.socket.remoteAddress ?? "?";
    if (tooManyFailures(`e:${email}`, `i:${ip}`)) return res.status(429).json({ error: "Too many failed sign-ins. Wait 15 minutes and try again." });
    try {
      const s = signIn(accounts, req.body?.email, req.body?.password);
      startSession(req, res, s.token);
    } catch (err) {
      recordFailure(`e:${email}`, `i:${ip}`);
      res.status(401).json({ error: err instanceof AccountError ? err.message : "Wrong email or password." });
    }
  });
  app.post("/account/login", async (req, res) => {
    const challenge = cookie(req, challengeCookie);
    if (!google) return res.status(404).json({ error: "Google sign-in is not enabled on this service." });
    if (!challenge || typeof req.body?.credential !== "string") return res.status(400).json({ error: "Refresh the sign-in page and try again." });
    try {
      const identity = await verify(req.body.credential);
      if (!identity || identity.nonce !== challenge) throw new Error("Invalid login");
      const session = beginSession(accounts, identity, opts.adminEmail);
      res.clearCookie(challengeCookie, cookieFlags);
      startSession(req, res, session.token);
    } catch { res.status(401).json({ error: "Sign-in failed. Use a verified personal @gmail.com account." }); }
  });

  // ---------------------------------------------------------------------------
  // Admin page (the admin only): each person's limits, models and access
  // ---------------------------------------------------------------------------

  app.get("/admin", (req, res) => {
    const user = currentUser(accounts, cookie(req, sessionCookie));
    if (!user) return res.redirect("/");
    if (user.role !== "admin") return res.status(403).type("html").send(`<!doctype html><meta charset="utf-8"><title>Not allowed</title><p style="font:16px system-ui;margin:40px">Only the admin can open this page. <a href="/">Back to your chats</a></p>`);
    const service = (accounts.prepare("SELECT COALESCE(SUM(micros),0) AS m FROM usage").get() as { m: number }).m / 1e6;
    res.type("html").send(adminPage(user, service));
  });

  const adminPage = (admin: Account, serviceUsd: number) => {
    const users = listUsers(accounts);
    const models = assignable();
    const free = new Set(opts.freeModels ?? []);
    const real = models.filter((m) => findModel(m)?.provider !== "mock");
    const mocks = models.filter((m) => findModel(m)?.provider === "mock");
    const option = (u: (typeof users)[number], m: string) =>
      `<label><input type="checkbox" name="model" value="${esc(m)}" ${(u.limits.models ?? defaultModels()).includes(m) ? "checked" : ""}> ${esc(m)}${free.has(m) ? " <span class=\"muted\">(free)</span>" : ""}${onPlan(m) ? " <span class=\"muted\">(your ChatGPT plan)</span>" : ""}</label>`;
    const picker = (u: (typeof users)[number]) => {
      const chosen = (u.limits.models ?? defaultModels()).filter((m) => models.includes(m));
      return `<details class="dd" data-total="${models.length}"><summary><span class="count">${chosen.length} of ${models.length} models</span> ▾</summary><div class="menu">
        ${real.length ? `<div class="grp">Models</div>${real.map((m) => option(u, m)).join("")}` : ""}
        ${mocks.length ? `<div class="grp">Scripted mocks ($0)</div>${mocks.map((m) => option(u, m)).join("")}` : ""}</div></details>`;
    };
    /** Today's model calls per model, and the last 7 days per day and model. */
    const usageCell = (u: (typeof users)[number]) => {
      const line = (m: { model: string; calls: number; usd: number }) => `<div><code>${esc(m.model)}</code> ${m.calls} request${m.calls === 1 ? "" : "s"}${m.usd ? ` · $${m.usd.toFixed(4)}` : ""}</div>`;
      const today = u.todayByModel.length ? u.todayByModel.map(line).join("") : '<span class="muted">No requests today</span>';
      const week = u.lastDays.length
        ? `<details class="days"><summary>Last 7 days</summary>${u.lastDays.map((d) => `<div class="day"><b>${esc(d.day)}</b> · ${d.calls} request${d.calls === 1 ? "" : "s"}${d.usd ? ` · $${d.usd.toFixed(4)}` : ""}${d.models.map(line).join("")}</div>`).join("")}</details>`
        : "";
      return `<div class="today"><span class="muted">Today:</span> ${today}</div>${week}`;
    };
    const row = (u: (typeof users)[number]) => `<tr data-id="${esc(u.id)}">
  <td><b>${esc(u.email)}</b>${u.role === "admin" ? ' <span class="pill">admin</span>' : ""}<div class="muted">${u.signIn === "google" ? "Google" : "email + password"} · today: $${u.spentTodayUsd.toFixed(4)}, ${u.callsToday} model call(s)</div></td>
  <td>${u.role === "admin" ? '<span class="muted">No limit</span>' : ""}<input name="dailyUsd" ${u.role === "admin" ? "hidden" : ""} type="number" min="0" step="0.01" value="${u.limits.dailyUsd ?? ""}" placeholder="${opts.limits.userDailyUsd}" aria-label="Daily limit in USD for ${esc(u.email)}"></td>
  <td>${u.role === "admin" ? '<span class="muted">No limit</span>' : ""}<input name="callsPerMinute" ${u.role === "admin" ? "hidden" : ""} type="number" min="0" step="1" value="${u.limits.callsPerMinute ?? ""}" placeholder="${opts.limits.callsPerMinute}" aria-label="Requests per minute for ${esc(u.email)}"></td>
  <td class="models">${u.role === "admin" ? '<span class="muted">All models (you)</span>' : picker(u)}</td>
  <td class="usage">${usageCell(u)}</td>
  <td><label><input type="checkbox" name="disabled" ${u.disabled ? "checked" : ""} ${u.id === admin.id ? "disabled" : ""}> blocked</label></td>
  <td><button type="button" class="save">Save</button><div class="state" role="status"></div></td></tr>`;
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AJS admin</title>
<style>
  :root{color-scheme:light dark;--bg:#faf9f6;--card:#fffefc;--text:#2a2c28;--muted:#686c62;--border:#dedfd6;--accent:#96512e;--ok:#407353;--bad:#ad3e36}
  @media (prefers-color-scheme:dark){:root{--bg:#242522;--card:#2c2e2a;--text:#eeeee6;--muted:#adafa4;--border:#43463e;--accent:#e2a481;--ok:#98bd9d;--bad:#ec9a93}}
  body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,sans-serif} main{max-width:72rem;margin:0 auto;padding:24px 16px}
  a{color:var(--accent)} .muted{color:var(--muted);font-size:13px} .pill{font-size:11px;border:1px solid var(--accent);color:var(--accent);border-radius:999px;padding:0 6px}
  .wrap{overflow-x:auto;background:var(--card);border:1px solid var(--border);border-radius:12px} table{border-collapse:collapse;width:100%;min-width:980px}
  th,td{text-align:left;vertical-align:top;padding:10px;border-bottom:1px solid var(--border)} th{font-size:13px;color:var(--muted);font-weight:600}
  input[type=number]{width:7rem;padding:6px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);font:inherit}
  .models label{display:block;font-size:13px;padding:2px 0;white-space:nowrap} button{padding:6px 14px;border:0;border-radius:6px;background:var(--accent);color:#fff;font:inherit;cursor:pointer}
  .state{font-size:12px;margin-top:4px} .state.ok{color:var(--ok)} .state.bad{color:var(--bad)}
  .dd summary{list-style:none;cursor:pointer;border:1px solid var(--border);border-radius:6px;padding:6px 10px;min-width:13rem;background:var(--bg);font-size:14px;user-select:none}
  .dd summary::-webkit-details-marker{display:none} .dd[open] summary{border-color:var(--accent)}
  .dd .menu{margin-top:4px;border:1px solid var(--border);border-radius:6px;padding:6px 10px;background:var(--bg);max-height:16rem;overflow:auto}
  td.usage{font-size:13px;min-width:15rem} td.usage code{font-size:12px} .days summary{cursor:pointer;color:var(--accent);margin-top:6px} .days .day{margin-top:6px;padding-left:6px;border-left:2px solid var(--border)}
  .dd .grp{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin:6px 0 2px}
</style>
<main><p><a href="/">← Back to your chats</a></p><h1>Admin</h1>
<p class="muted">People chat with the models you tick, through your connections (Settings → Connections &amp; billing); nobody else can see your keys or anyone else's chats. Empty fields use the defaults (daily $${opts.limits.userDailyUsd}, ${opts.limits.callsPerMinute} requests/minute; new people get ${opts.models.length ? esc(opts.models.join(", ")) : "the same models as you"}). A daily limit of 0 allows only free models. Service total so far: $${serviceUsd.toFixed(4)} of $${opts.limits.serviceUsd}.</p>
${models.some(onPlan) ? `<p class="muted">Models marked "your ChatGPT plan" use your personal ChatGPT subscription when you give them to someone. OpenAI's terms may not allow sharing a personal plan; prefer API-key models for other people.</p>` : ""}
${models.filter((m) => findModel(m)?.provider !== "mock").length ? "" : '<p class="muted">No real models to give people yet: connect a provider in Settings → Connections &amp; billing (an API key), then tick the models here.</p>'}
<div class="wrap"><table><thead><tr><th>Person</th><th>Daily limit (USD)</th><th>Requests / minute</th><th>Models</th><th>Usage by model</th><th>Access</th><th></th></tr></thead><tbody>
${users.map(row).join("\n")}
</tbody></table></div></main>
<script>
const me=${scriptJson(admin.id)};
document.querySelectorAll("button.save").forEach(b=>b.onclick=async()=>{const tr=b.closest("tr");const st=tr.querySelector(".state");b.disabled=true;st.className="state";st.textContent="Saving…";
  const v=n=>tr.querySelector('[name="'+n+'"]').value;
  const models=[...tr.querySelectorAll('input[name="model"]')].filter(x=>x.checked).map(x=>x.value);
  const all=false;
  try{const r=await fetch("/admin/api/users/"+encodeURIComponent(tr.dataset.id),{method:"POST",headers:{"Content-Type":"application/json","X-Runback-Account":me},
    body:JSON.stringify({limits:{dailyUsd:v("dailyUsd"),callsPerMinute:v("callsPerMinute"),models:all?null:models},disabled:tr.querySelector('input[name="disabled"]').checked})});
    const j=await r.json();if(!r.ok)throw new Error(j.error);st.className="state ok";st.textContent="Saved"}
  catch(e){st.className="state bad";st.textContent=e.message||"Not saved"}finally{b.disabled=false}});
document.querySelectorAll("details.dd").forEach(d=>d.addEventListener("change",()=>{const c=[...d.querySelectorAll('input[name="model"]')].filter(x=>x.checked).map(x=>x.value);
  d.querySelector(".count").textContent=c.length+" of "+d.dataset.total+" models"}));
</script></html>`;
  };

  app.use((req, res, next) => {
    const token = cookie(req, sessionCookie);
    const user = currentUser(accounts, token);
    if (!user) return res.status(401).json({ error: "Sign in to continue." });
    // A tab opened by Alice must never submit its pending drafts as Bob after an account switch.
    const download = req.method === "GET" && /^\/api\/(context-snapshots\/\d+\/download|runs\/[^/]+\/(patch|project\.zip))$/.test(req.path);
    const oauthReturn = req.method === "GET" && user.role === "admin" && /^\/oauth\/[a-z]+\/callback$/.test(req.path);
    if (!oauthReturn && (download ? req.query.account : req.get("X-Runback-Account")) !== user.id)
      return res.status(409).json({ error: "The signed-in account has changed.", accountChanged: true });
    if (req.method === "POST" && req.path === "/account/logout") {
      signOut(accounts, token);
      return res.clearCookie(sessionCookie, cookieFlags).json({ ok: true });
    }
    if (req.method === "PUT" && req.path === "/account/preferences") {
      const raw = JSON.stringify(req.body);
      if (!req.body || Array.isArray(req.body) || typeof req.body !== "object" || raw.length > 16000)
        return res.status(400).json({ error: "Invalid preferences." });
      accounts.prepare("UPDATE users SET preferences=? WHERE id=?").run(raw, user.id);
      return res.json({ ok: true });
    }
    if (req.path.startsWith("/admin/api/")) {
      if (req.method === "GET" && req.path === "/admin/api/users" && user.role === "admin") return res.json({ users: listUsers(accounts), models: assignable(), chatgptPlan: assignable().filter(onPlan), defaults: { ...opts.limits, models: defaultModels() } });
      if (user.role !== "admin") return res.status(403).json({ error: "Only the admin can do this." });

      const m = /^\/admin\/api\/users\/([^/]+)$/.exec(req.path);
      if (req.method === "POST" && m) {
        try {
          return res.json({ user: updateUser(accounts, user.id, decodeURIComponent(m[1]), req.body ?? {}, assignable()) });
        } catch (err) {
          return res.status(400).json({ error: (err as Error).message });
        }
      }
      return res.status(404).json({ error: "Resource unavailable." });
    }
    res.locals.user = user;
    // The admin uses the full app on the operator's data: every route, model and project type.
    if (user.role === "admin") return admin(user.id).api(req, res, next);
    next();
  });

  app.use((req, res, next) => {
    if (req.method !== "GET" && operatorOnly.test(req.path)) return res.status(403).json({ error: "Only the admin can change connections and billing." });
    // Their browser sends the CURRENT contents of the folder on their computer before a follow-up, so the
    // next turn starts from their own edits. Written only into their own project space on this server.
    const snap = /^\/api\/runs\/([^/]+)\/folder-snapshot$/.exec(req.path);
    if (req.method === "POST" && snap) {
      const user = res.locals.user as Account;
      const db = workspace(user.id).db;
      const run = db.prepare("SELECT output_dir FROM runs WHERE id=?").get(snap[1]) as { output_dir: string | null } | undefined;
      const base = path.resolve(opts.directory, "projects", user.id) + path.sep;
      if (!run?.output_dir || !path.resolve(run.output_dir).startsWith(base)) return res.status(404).json({ error: "This chat has no project folder." });
      try {
        return res.json(replaceFolderContents(run.output_dir, req.body?.files));
      } catch (err) {
        return res.status(400).json({ error: (err as Error).message });
      }
    }
    const permitted = req.method === "GET" ? reads : req.method === "POST" ? writes : req.method === "DELETE" ? deletes : null;
    if (!permitted?.test(req.path)) return res.status(404).json({ error: "Resource unavailable." });
    const user = res.locals.user as Account;
    const mine = personLimits(user.id);
    if (req.method === "POST") {
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) return res.status(400).json({ error: "Invalid request." });
      if (req.path === "/api/runs" || req.path === "/api/route/preview") {
        // A Local folder means a folder on the AJS computer: the admin's only. An Empty-folder project of
        // anyone else lives in their own private project space here (what they type is just its name).
        const kind = req.body.source?.kind ?? "chat";
        if (kind === "path") return res.status(400).json({ error: "A Local folder means a folder on the AJS computer, so only the admin can use it. Use Empty folder, Just chat or a sample project." });
        if (kind === "empty") {
          // The project's real home is a folder on THEIR computer, picked in their browser (Chrome/Edge),
          // or "download only" (a .zip after each reply). A typed path can't be reached from here.
          const picked = typeof req.body.source?.localFolder === "string" ? req.body.source.localFolder.trim() : "";
          if (!picked && req.body.source?.downloadOnly !== true) {
            return res.status(400).json({ error: "A path you type is on your computer, which AJS can't reach. Click “Choose a folder on your computer” (Chrome or Edge), or choose “Download as .zip” instead." });
          }
          req.body.source = { kind: "empty", outputDir: personProjectDir(user.id, picked || "project", req.path === "/api/runs") };
        }
        else req.body.source = kind === "fixture" ? { kind: "fixture", name: String(req.body.source.name ?? "") } : { kind: "chat" };
        req.body.settings = { ...req.body.settings, network: false, mcp: false };
        if (!req.body.modelId || req.body.modelId === "auto") {
          const permittedProviders = req.body.dataPolicy?.allowedProviders;
          req.body.modelId = [...mine.models].find(id => {
            const model = findModel(id)!;
            return model.provider === "mock" || !Array.isArray(permittedProviders) || permittedProviders.includes(model.provider);
          }) ?? "";
        }
        if (!mine.models.has(req.body.modelId)) return res.status(400).json({ error: "Choose a model enabled for your account." });
      } else if (req.body.modelId != null && !mine.models.has(req.body.modelId)) {
        return res.status(400).json({ error: "Choose a model enabled for your account." });
      }
    }
    if (req.method === "POST" && !["/api/route/preview", "/api/context/preview"].includes(req.path) && !req.path.endsWith("/cancel")) {
      const minute = Math.floor(Date.now() / 60000);
      const admitted = accounts.prepare(`INSERT INTO admissions VALUES(?,?,1) ON CONFLICT(user_id) DO UPDATE SET
        minute=excluded.minute, count=CASE WHEN minute=excluded.minute THEN count+1 ELSE 1 END
        WHERE minute!=excluded.minute OR count<?`).run(user.id, minute, mine.callsPerMinute);
      if (!admitted.changes || mine.callsPerMinute === 0) return res.status(429).json({ error: "Too many requests. Please retry in a minute." });
    }
    if (req.path === "/api/config") {
      // Same screens as the admin; the model button next to Send lists only this person's models.
      const original = res.json.bind(res);
      res.json = body => original({ ...body, allowedModels: [...mine.models] });
    }
    if (req.path === "/api/connections") {
      // Same tab as the admin, read-only: no secrets are ever in this response; the admin's account details are left out too.
      const original = res.json.bind(res);
      res.json = body => original({ ...body, providers: (body.providers ?? []).map((p: { connections?: Array<Record<string, unknown>> }) => ({ ...p, connections: (p.connections ?? []).map(({ account: _a, projectId: _p, ...c }) => c) })), readOnly: true });
    }
    workspace(user.id).api(req, res, next);
  });
  app.use((_req, res) => res.status(404).json({ error: "Resource unavailable." }));
  return { app, async close() {
    clearInterval(cleanup);
    await Promise.all([...closing, ...[...spaces.values()].map(async space => { await space.worker.stop(); space.db.close(); }), adminSpace?.worker.stop()]);
    operatorDb.close();
    accounts.close();
  } };
}
