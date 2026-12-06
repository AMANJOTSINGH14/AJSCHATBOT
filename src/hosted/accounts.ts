import Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OAuth2Client, type TokenPayload } from "google-auth-library";

// Hosted accounts: email + password sign-up / sign-in (optional Google sign-in), hashed expiring
// sessions, one admin who sets each person's limits. Passwords are stored only as scrypt hashes.

export type Identity = Pick<TokenPayload, "sub" | "email" | "email_verified"> & { nonce?: string };
export type Role = "admin" | "user";
/** Per-person limits set by the admin. Missing values use the service defaults. */
export interface UserLimits {
  dailyUsd?: number;
  callsPerMinute?: number;
  /** Model ids this person may use (a subset of the service's enabled models). */
  models?: string[];
}
export interface Account { id: string; email: string; preferences: string; role: Role; limits: string | null; disabled: number }
export const sessionAge = 7 * 24 * 3600_000;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function googleVerifier(clientId: string) {
  const google = new OAuth2Client(clientId);
  return async (credential: string): Promise<Identity | undefined> =>
    (await google.verifyIdToken({ idToken: credential, audience: clientId })).getPayload();
}

export function openAccounts(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(path.join(dir, "accounts.sqlite"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, subject TEXT UNIQUE NOT NULL, email TEXT NOT NULL,
      preferences TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admissions (user_id TEXT PRIMARY KEY REFERENCES users(id), minute INTEGER NOT NULL, count INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), started INTEGER NOT NULL,
      model TEXT NOT NULL, micros INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_by_account ON usage(user_id, started);
  `);
  // Password accounts, roles and per-person limits (added after the first hosted version).
  const cols = (db.prepare("PRAGMA table_info(users)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("password")) db.exec("ALTER TABLE users ADD COLUMN password TEXT");
  if (!cols.includes("role")) db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
  if (!cols.includes("limits")) db.exec("ALTER TABLE users ADD COLUMN limits TEXT");
  if (!cols.includes("disabled")) db.exec("ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0");
  if (!cols.includes("created")) db.exec("ALTER TABLE users ADD COLUMN created INTEGER");
  try {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email)");
  } catch {
    // An older database with the same email under two Google subjects: keep working; sign-up checks emails itself.
  }
  return db;
}

// ---------------------------------------------------------------------------
// Passwords (scrypt, random salt, constant-time compare)
// ---------------------------------------------------------------------------

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}
export function checkPassword(password: string, stored: string | null): boolean {
  const parts = (stored ?? "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    // Same work as a real check, so timing doesn't reveal whether the account exists.
    scryptSync(password, "no-account", SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
    return false;
  }
  const [, n, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, "base64");
  const actual = scryptSync(password, Buffer.from(salt, "base64"), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export function normalizeEmail(email: unknown): string {
  const e = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!EMAIL.test(e) || e.length > 254) throw new AccountError("Enter a valid email address.");
  return e;
}
export function validatePassword(password: unknown): string {
  if (typeof password !== "string" || password.length < 8) throw new AccountError("Use a password of at least 8 characters.");
  if (password.length > 200) throw new AccountError("That password is too long.");
  return password;
}
export class AccountError extends Error {}

const userSelect = "SELECT id,email,preferences,role,limits,disabled FROM users";

function startSession(db: Database.Database, userId: string): string {
  const token = randomBytes(32).toString("base64url");
  db.prepare("DELETE FROM sessions WHERE expires <= ?").run(Date.now());
  db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(digest(token), userId, Date.now() + sessionAge);
  return token;
}

/** The admin: the configured admin email, or (when none is configured) the first account ever created. */
function roleForNew(db: Database.Database, email: string, adminEmail?: string): Role {
  if (adminEmail) return email === adminEmail.trim().toLowerCase() ? "admin" : "user";
  return db.prepare("SELECT 1 FROM users WHERE role='admin' LIMIT 1").get() ? "user" : "admin";
}

/** Create an account with email + password and sign it in. */
export function signUp(db: Database.Database, emailIn: unknown, passwordIn: unknown, adminEmail?: string) {
  const email = normalizeEmail(emailIn);
  const password = validatePassword(passwordIn);
  const hash = hashPassword(password); // slow: outside the transaction
  return db.transaction(() => {
    if (db.prepare("SELECT 1 FROM users WHERE email=?").get(email)) throw new AccountError("An account with this email already exists. Sign in instead.");
    const id = randomUUID();
    db.prepare("INSERT INTO users(id,subject,email,password,role,created) VALUES(?,?,?,?,?,?)").run(id, `password:${email}`, email, hash, roleForNew(db, email, adminEmail), Date.now());
    const user = db.prepare(`${userSelect} WHERE id=?`).get(id) as Account;
    return { user, token: startSession(db, id) };
  }).immediate();
}

/** Sign in with email + password. One generic message for every failure (no account probing). */
export function signIn(db: Database.Database, emailIn: unknown, passwordIn: unknown) {
  let email: string;
  try {
    email = normalizeEmail(emailIn);
  } catch {
    throw new AccountError("Wrong email or password.");
  }
  const row = db.prepare("SELECT id,email,preferences,role,limits,disabled,password FROM users WHERE email=?").get(email) as (Account & { password: string | null }) | undefined;
  if (!checkPassword(typeof passwordIn === "string" ? passwordIn : "", row?.password ?? null) || !row) throw new AccountError("Wrong email or password.");
  if (row.disabled) throw new AccountError("This account is blocked. Ask the admin.");
  const { password: _p, ...user } = row;
  return { user: user as Account, token: startSession(db, user.id) };
}

/** Optional Google sign-in (only when a Google client is configured). */
export function beginSession(db: Database.Database, identity: Identity, adminEmail?: string) {
  const email = identity.email?.toLowerCase();
  if (!identity.sub || identity.email_verified !== true || !email || !/^[^@\s]+@gmail\.com$/.test(email)) {
    throw new Error("Please use a verified personal @gmail.com account.");
  }
  return db.transaction(() => {
    const existing = db.prepare(`${userSelect} WHERE subject=?`).get(identity.sub) as Account | undefined;
    if (!existing) {
      if (db.prepare("SELECT 1 FROM users WHERE email=?").get(email)) throw new Error("This email already has a password account. Sign in with your password.");
      db.prepare("INSERT INTO users(id,subject,email,role,created) VALUES(?,?,?,?,?)").run(randomUUID(), identity.sub, email, roleForNew(db, email, adminEmail), Date.now());
    }
    const user = db.prepare(`${userSelect} WHERE subject=?`).get(identity.sub) as Account;
    if (user.disabled) throw new Error("This account is blocked. Ask the admin.");
    return { user, token: startSession(db, user.id) };
  }).immediate();
}

export function currentUser(db: Database.Database, token: string): Account | undefined {
  if (!token) return undefined;
  return db.prepare(`SELECT u.id,u.email,u.preferences,u.role,u.limits,u.disabled FROM sessions s JOIN users u ON s.user_id=u.id
    WHERE s.digest=? AND s.expires>? AND u.disabled=0`).get(digest(token), Date.now()) as Account | undefined;
}
export function signOut(db: Database.Database, token: string) {
  db.prepare("DELETE FROM sessions WHERE digest=?").run(digest(token));
}

export function limitsOf(user: Pick<Account, "limits">): UserLimits {
  try {
    return user.limits ? (JSON.parse(user.limits) as UserLimits) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

/** Model calls of one person for one model on one day (UTC). */
export interface ModelUsage { model: string; calls: number; usd: number }
export interface DayUsage { day: string; calls: number; usd: number; models: ModelUsage[] }
export interface UserSummary {
  id: string; email: string; role: Role; disabled: boolean; limits: UserLimits; spentTodayUsd: number; callsToday: number; signIn: "password" | "google";
  /** Today's model calls per model (every model they used appears here). */
  todayByModel: ModelUsage[];
  /** The last 7 days (newest first), only days with calls. */
  lastDays: DayUsage[];
}

export function listUsers(db: Database.Database): UserSummary[] {
  const day = Math.floor(Date.now() / 86400000) * 86400000;
  const rows = db.prepare(`SELECT u.id,u.email,u.role,u.limits,u.disabled,u.subject,
      COALESCE((SELECT SUM(micros) FROM usage WHERE user_id=u.id AND started>=?),0) AS micros,
      (SELECT COUNT(*) FROM usage WHERE user_id=u.id AND started>=?) AS calls
    FROM users u ORDER BY u.role='admin' DESC, u.email`).all(day, day) as Array<{ id: string; email: string; role: Role; limits: string | null; disabled: number; subject: string; micros: number; calls: number }>;
  // Per person, per day (UTC), per model: how many model calls and what they cost (the usage ledger).
  const since = day - 6 * 86400000;
  const byDay = db.prepare(`SELECT user_id, (started / 86400000) * 86400000 AS day, model, COUNT(*) AS calls, COALESCE(SUM(micros),0) AS micros
    FROM usage WHERE started >= ? GROUP BY user_id, day, model ORDER BY day DESC, calls DESC, model`).all(since) as Array<{ user_id: string; day: number; model: string; calls: number; micros: number }>;
  const days = new Map<string, DayUsage[]>();
  for (const r of byDay) {
    const list = days.get(r.user_id) ?? [];
    const label = new Date(r.day).toISOString().slice(0, 10);
    let d = list.find((x) => x.day === label);
    if (!d) list.push((d = { day: label, calls: 0, usd: 0, models: [] }));
    d.calls += r.calls;
    d.usd += r.micros / 1e6;
    d.models.push({ model: r.model, calls: r.calls, usd: r.micros / 1e6 });
    days.set(r.user_id, list);
  }
  const today = new Date(day).toISOString().slice(0, 10);
  return rows.map((r) => {
    const lastDays = days.get(r.id) ?? [];
    return {
      id: r.id, email: r.email, role: r.role, disabled: Boolean(r.disabled), limits: limitsOf(r), spentTodayUsd: r.micros / 1e6, callsToday: r.calls,
      signIn: r.subject.startsWith("password:") ? "password" : "google",
      todayByModel: lastDays.find((d) => d.day === today)?.models ?? [],
      lastDays,
    };
  });
}

/** The admin changes one person's limits / access. The admin can't block or demote themselves. */
export function updateUser(db: Database.Database, adminId: string, id: string, patch: { limits?: unknown; disabled?: unknown }, enabledModels: string[]) {
  const target = db.prepare(`${userSelect} WHERE id=?`).get(id) as Account | undefined;
  if (!target) throw new AccountError("No such user.");
  const next: UserLimits = { ...limitsOf(target) };
  if (patch.limits !== undefined) {
    const l = patch.limits as Record<string, unknown>;
    if (!l || typeof l !== "object") throw new AccountError("Invalid limits.");
    const num = (v: unknown, name: string, whole = false) => {
      if (v === null || v === "" || v === undefined) return undefined; // back to the service default
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || (whole && !Number.isInteger(n))) throw new AccountError(`${name} must be a ${whole ? "whole " : ""}number ≥ 0.`);
      return n;
    };
    next.dailyUsd = num(l.dailyUsd, "Daily limit (USD)");
    next.callsPerMinute = num(l.callsPerMinute, "Requests per minute", true);
    if (l.models === null || l.models === undefined) next.models = undefined;
    else {
      if (!Array.isArray(l.models) || l.models.some((m) => typeof m !== "string" || !enabledModels.includes(m))) throw new AccountError("Choose models from the service's enabled models.");
      next.models = [...new Set(l.models as string[])];
    }
  }
  let disabled = target.disabled;
  if (patch.disabled !== undefined) {
    if (id === adminId && patch.disabled) throw new AccountError("You can't block your own admin account.");
    disabled = patch.disabled ? 1 : 0;
  }
  const clean = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined));
  db.transaction(() => {
    db.prepare("UPDATE users SET limits=?, disabled=? WHERE id=?").run(Object.keys(clean).length ? JSON.stringify(clean) : null, disabled, id);
    if (disabled) db.prepare("DELETE FROM sessions WHERE user_id=?").run(id); // blocked: signed out everywhere
  }).immediate();
  return listUsers(db).find((u) => u.id === id)!;
}
