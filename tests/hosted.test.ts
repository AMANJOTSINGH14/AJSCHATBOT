import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { CertificateFormat } from "google-auth-library/build/src/auth/oauth2client";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { appPaths } from "../src/config";
import { openDb } from "../src/store/db";
import { enqueueRun } from "../src/server/runService";
import { beginSession, currentUser, googleVerifier, openAccounts, type Identity } from "../src/hosted/accounts";
import { hostedService, type HostedOptions } from "../src/hosted/service";
import { usageMeter, worstCaseMicros } from "../src/hosted/usage";
import { findModel } from "../src/core/models";
import { ProviderError, type ModelProvider, type ModelResponse } from "../src/core/types";
import { rmrf, tmpDir } from "./helpers";

const origin = "https://chat.example.test";
const dispose: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (dispose.length) await dispose.pop()!(); });
const limits = { userDailyUsd: 10, serviceUsd: 100, parallel: 2, callsPerMinute: 50 };
function fixture() {
  const directory = tmpDir();
  dispose.push(() => rmrf(directory));
  fs.writeFileSync(path.join(directory, "index.html"), "<html><head></head><body></body></html>");
  return directory;
}
type Browser = { cookie: string; id: string };
async function serve(dir: string, settings: Partial<HostedOptions> = {}) {
  const service = hostedService({ directory: path.join(dir, "hosted"), webDir: dir, clientId: "web-client", origin,
    models: ["mock-chat-v1"], limits, adminEmail: "owner@example.com", verify: async token => JSON.parse(token) as Identity, ...settings });
  const server = service.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    await service.close();
  };
  dispose.push(stop);
  const request = (route: string, who?: Browser, method = "GET", body?: unknown, from = origin) =>
    fetch(base + route, { method, headers: { origin: from, "content-type": "application/json",
      ...(who ? { cookie: who.cookie, "X-Runback-Account": who.id } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  async function login(subject: string, email: string, verified = true) {
    const page = await request("/");
    const challenge = page.headers.get("set-cookie")!.split(";")[0];
    const result = await request("/account/login", { cookie: challenge, id: "" }, "POST", {
      credential: JSON.stringify({ sub: subject, email_verified: verified, email, nonce: challenge.split("=")[1] }) });
    if (!result.ok) throw new Error("Rejected " + result.status);
    const token = result.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
    const html = await (await request("/", { cookie: token, id: "" })).text();
    const account = JSON.parse(html.match(/window\.runbackAccount=(.*?);<\/script>/)![1]);
    return { cookie: token, id: account.id as string };
  }
  return { request, login, stop };
}

describe("hosted accounts", () => {
  it("isolates the normal chat, snapshot, preferences, provider and worker paths across sign-in and restart", async () => {
    const dir = fixture();
    const local = openDb(appPaths(dir).dbFile);
    local.prepare("INSERT INTO app_settings(key,value) VALUES('legacy_marker','private')").run();
    local.close();
    const first = await serve(dir);
    const { request, login } = first;
    expect((await request("/api/chats")).status).toBe(401);
    await expect(login("corp", "a@company.com")).rejects.toThrow("401");
    await expect(login("pretend", "alice@gmail.com.evil.org")).rejects.toThrow("401");
    await expect(login("unverified", "alice@gmail.com", false)).rejects.toThrow("401");
    const alice = await login("a", "alice@gmail.com");
    const bob = await login("b", "bob@gmail.com");
    expect(alice.id).not.toBe(bob.id);
    expect((await request("/api/chats", { ...bob, id: alice.id })).status).toBe(409);
    expect((await request("/account/preferences", alice, "PUT", { rules: "Alice only" })).status).toBe(200);
    const config = await (await request("/api/config", bob)).json();
    expect(config.models.map((m: { id: string }) => m.id)).toContain("mock-chat-v1"); // same screens as everyone
    expect(JSON.stringify(config)).not.toMatch(/gsk_|sk-/);
    expect((await request("/account/preferences", alice, "PUT", {}, "https://elsewhere.test")).status).toBe(403);
    expect(await (await request("/", bob)).text()).not.toContain("Alice only");
    const payload = { source: { kind: "chat" }, modelId: "auto", task: "Remember my apple garden." };
    expect((await request("/api/runs", alice, "POST", { ...payload, source: { kind: "path", path: dir } })).status).toBe(400);
    expect((await request("/api/runs", alice, "POST", { ...payload, modelId: "gpt-6.2-sol" })).status).toBe(400);
    const connections = await request("/api/connections", alice);
    expect(connections.status).toBe(200); // the same tab, read-only
    expect(await connections.json()).toMatchObject({ readOnly: true });
    expect((await request("/api/connections/groq/key", alice, "POST", { key: "gsk_should_not_be_saved_123456" })).status).toBe(403);
    expect((await request("/api/settings/billing", alice, "POST", { freeOnly: true })).status).toBe(403);
    expect((await request("/oauth/openai/callback", alice)).status).toBe(404);
    const started = await request("/api/runs", alice, "POST", payload);
    expect(started.status).toBe(201);
    const { runId } = await started.json() as { runId: string };
    for (const [suffix, method] of [["", "GET"], ["/patch", "GET"], ["/messages", "POST"], ["/cancel", "POST"]]) {
      expect((await request("/api/runs/" + runId + suffix, bob, method, method === "POST" ? { message: "x" } : undefined)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await request("/api/chats/" + runId, bob, "DELETE")).status).toBeGreaterThanOrEqual(400);
    expect(await (await request("/api/chats", bob)).json()).toEqual([]);
    await expect.poll(async () => ((await (await request("/api/runs/" + runId, alice)).json()) as any).run.status).toBe("succeeded");
    const snapshot = await request("/api/chats/" + runId + "/context-snapshot", alice, "POST", {});
    const { snapshot: { id } } = await snapshot.json() as any;
    const download = "/api/context-snapshots/" + id + "/download?account=";
    expect((await request(download + bob.id, bob)).status).toBe(404);
    const markdown = await (await request(download + alice.id, alice)).text();
    expect(markdown).toContain("apple garden");
    const imported = await request("/api/runs", bob, "POST", { ...payload, task: "Continue", importedContext: { markdown } });
    expect(imported.status).toBe(201);
    expect((await request("/account/logout", alice, "POST")).status).toBe(200);
    expect((await request("/api/chats", alice)).status).toBe(401);
    await first.stop();
    const second = await serve(dir);
    const returning = await second.login("a", "alice@gmail.com");
    expect(returning.id).toBe(alice.id);
    expect(await (await second.request("/", returning)).text()).toContain("Alice only");
    expect(await (await second.request("/api/chats", returning)).json()).toHaveLength(1);
    const original = openDb(appPaths(dir).dbFile);
    expect(original.prepare("SELECT value FROM app_settings WHERE key='legacy_marker'").pluck().get()).toBe("private");
    original.close();
  });

  it("memory across chats is private to each person, and the admin can turn it off for people", async () => {
    const dir = fixture();
    const { request, login, stop } = await serve(dir);
    const alice = await login("a", "alice@gmail.com");
    const bob = await login("b", "bob@gmail.com");
    expect((await request("/api/memory/entries", alice, "POST", { text: "Prefers short answers", category: "style" })).status).toBe(201);
    const started = await request("/api/runs", alice, "POST", { source: { kind: "chat" }, modelId: "mock-chat-v1", task: "Remember that I'm vegetarian." });
    const { runId } = await started.json() as { runId: string };
    await expect.poll(async () => ((await (await request("/api/runs/" + runId, alice)).json()) as any).run.status).toBe("succeeded");
    const mine = (await (await request("/api/memory", alice)).json()) as { entries: Array<{ text: string }> };
    expect(mine.entries.map((e) => e.text).sort()).toEqual(["I'm vegetarian", "Prefers short answers"]);
    const theirs = (await (await request("/api/memory", bob)).json()) as { available: boolean; entries: unknown[] };
    expect(theirs).toMatchObject({ available: true, entries: [] });
    // Bob can't touch Alice's entries either (his own database has no such id).
    expect((await request("/api/memory/entries/1", bob, "DELETE")).status).toBe(404);
    await stop();

    const off = await serve(dir, { memory: false });
    const carol = await off.login("c", "carol@gmail.com");
    const view = (await (await off.request("/api/memory", carol)).json()) as { available: boolean; disabledReason: string };
    expect(view).toMatchObject({ available: false, disabledReason: expect.stringMatching(/turned off/) });
    expect((await off.request("/api/memory/entries", carol, "POST", { text: "x y z", category: "other" })).status).toBe(403);
    expect(((await (await off.request("/api/config", carol)).json()) as any).memory.available).toBe(false);
  });

  it("checks the intended audience, issuer, expiration and signature with Google's verifier", async () => {
    const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const certificates = vi.spyOn(OAuth2Client.prototype, "getFederatedSignonCertsAsync").mockResolvedValue({
      format: CertificateFormat.PEM, certs: { local: keys.publicKey.export({ type: "spki", format: "pem" }).toString() },
    });
    const verify = googleVerifier("our-client");
    const now = Math.floor(Date.now() / 1000);
    function token(changes = {}) {
      const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
      const payload = { iss: "https://accounts.google.com", aud: "our-client", sub: "user", iat: now, exp: now + 900, ...changes };
      const body = encode({ alg: "RS256", kid: "local" }) + "." + encode(payload);
      return body + "." + sign("RSA-SHA256", Buffer.from(body), keys.privateKey).toString("base64url");
    }
    try {
      expect((await verify(token()))?.sub).toBe("user");
      for (const invalid of [token({ aud: "different-client" }), token({ iss: "different-issuer" }),
        token({ iat: now - 1800, exp: now - 900 }), token().split(".").slice(0, 2).join(".") + ".invalid"])
        await expect(verify(invalid)).rejects.toThrow();
    } finally { certificates.mockRestore(); }
  });

  it("rejects invalid credentials and expired sessions", async () => {
    const dir = fixture();
    const service = await serve(dir, { verify: async () => { throw new Error("Invalid signature or expired token"); } });
    await expect(service.login("a", "alice@gmail.com")).rejects.toThrow("401");
    const db = openAccounts(dir);
    try {
      const session = beginSession(db, { sub: "a", email_verified: true, email: "a@gmail.com" });
      db.prepare("UPDATE sessions SET expires=0").run();
      expect(currentUser(db, session.token)).toBeUndefined();
    } finally { db.close(); }
  });

  it("throttles new jobs per account and leaves previously submitted work available", async () => {
    const { request, login } = await serve(fixture(), { limits: { ...limits, callsPerMinute: 1 } });
    const alice = await login("a", "alice@gmail.com");
    const bob = await login("b", "bob@gmail.com");
    const task = { task: "Hello", source: { kind: "chat" } };
    expect((await request("/api/runs", alice, "POST", task)).status).toBe(201);
    expect((await request("/api/runs", alice, "POST", task)).status).toBe(429);
    expect((await request("/api/runs", bob, "POST", task)).status).toBe(201);
    expect(await (await request("/api/chats", alice)).json()).toHaveLength(1);
  });

  it("reserves the REQUEST's worst case across accounts before calling, and charges actual usage", async () => {
    const db = openAccounts(fixture());
    dispose.push(() => { db.close(); });
    const alice = beginSession(db, { sub: "a", email_verified: true, email: "a@gmail.com" }).user;
    const bob = beginSession(db, { sub: "b", email_verified: true, email: "b@gmail.com" }).user;
    const model = { ...findModel("mock-chat-v1")!, contextWindow: 100_000, maxOutputTokens: 100, pricing: { inputPerMTok: 1, outputPerMTok: 1 } };
    const request = { messages: [{ role: "user" as const, content: "x".repeat(3500) }], tools: [] };
    const worst = worstCaseMicros(model, request);
    expect(worst).toBeLessThan(5_000); // sized from the ~1,000-token request, not the 100,000-token window
    const meter = usageMeter(db, { ...limits, userDailyUsd: (worst * 1.5) / 1e6, serviceUsd: (worst * 1.8) / 1e6, parallel: 1 }, new Set([model.id]));
    let finish!: (value: ModelResponse) => void;
    const provider: ModelProvider = { provider: "mock", modelId: model.id, complete: () => new Promise(resolve => { finish = resolve; }) };
    const call = meter(alice.id, model, provider).complete(request);
    await expect(meter(alice.id, model, provider).complete(request)).rejects.toThrow("request limit");
    await expect(meter(bob.id, model, provider).complete(request)).rejects.toThrow("spending allowance"); // the service cap counts Alice's reservation
    finish({ text: "done", toolCalls: [], usage: { inputTokens: 250, outputTokens: 50, inputSource: "provider" } });
    await call;
    expect(db.prepare("SELECT SUM(micros) FROM usage").pluck().get()).toBe(300); // settled to the actual usage
  });

  it("releases clearly rejected calls, keeps unknown outcomes, estimates missing counts, and never charges free models", async () => {
    const db = openAccounts(fixture());
    dispose.push(() => { db.close(); });
    const alice = beginSession(db, { sub: "a", email_verified: true, email: "a@gmail.com" }).user;
    const model = { ...findModel("mock-chat-v1")!, provider: "groq" as const, contextWindow: 100_000, maxOutputTokens: 100, pricing: { inputPerMTok: 1, outputPerMTok: 1 } };
    const request = { messages: [{ role: "user" as const, content: "hello there" }], tools: [] };
    const worst = worstCaseMicros(model, request);
    const meter = usageMeter(db, limits, new Set([model.id, "free-model"]), new Set(["free-model"]));
    const failing = (err: Error): ModelProvider => ({ provider: "groq", modelId: model.id, complete: async () => { throw err; } });
    const total = () => db.prepare("SELECT COALESCE(SUM(micros),0) FROM usage").pluck().get() as number;
    await expect(meter(alice.id, model, failing(new ProviderError("invalid api key", "auth", 401))).complete(request)).rejects.toThrow("invalid api key");
    await expect(meter(alice.id, model, failing(new ProviderError("rate limited", "retryable", 429))).complete(request)).rejects.toThrow();
    expect(total()).toBe(0); // rejected by the provider: nothing billed, nothing kept
    await expect(meter(alice.id, model, failing(new ProviderError("upstream 503", "retryable", 503))).complete(request)).rejects.toThrow();
    await expect(meter(alice.id, model, failing(new Error("socket hang up"))).complete(request)).rejects.toThrow();
    expect(total()).toBe(2 * worst); // unknown outcomes stay reserved
    const missing: ModelProvider = { provider: "groq", modelId: model.id, complete: async () => ({ text: "hi", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, inputSource: "missing" } }) };
    await meter(alice.id, model, missing).complete(request);
    const estimate = total() - 2 * worst;
    expect(estimate).toBeGreaterThan(0);
    expect(estimate).toBeLessThan(worst); // an estimate of what was sent, not the maximum
    const freeModel = { ...model, id: "free-model" };
    const paid: ModelProvider = { provider: "groq", modelId: "free-model", complete: async () => ({ text: "ok", toolCalls: [], usage: { inputTokens: 5000, outputTokens: 500, inputSource: "provider" } }) };
    const before = total();
    await meter(alice.id, freeModel, paid).complete(request);
    expect(total()).toBe(before); // free models never count against spending
  });

  it("email + password: sign up, sign in, wrong password, sign out; the first account is the admin", async () => {
    const dir = fixture();
    const { request } = await serve(dir, { clientId: undefined });
    const page = await (await request("/")).text();
    expect(page).toContain("Create account");
    expect(page).not.toContain("accounts.google.com"); // Google is optional and off here
    const signup = async (email: string, password: string) => request("/account/signup", undefined, "POST", { email, password });
    const admin = await signup("Owner@Example.com", "correct horse");
    expect(admin.status).toBe(200);
    const adminCookie = admin.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
    const adminHtml = await (await request("/", { cookie: adminCookie, id: "" })).text();
    const adminAccount = JSON.parse(adminHtml.match(/window\.runbackAccount=(.*?);<\/script>/)![1]);
    expect(adminAccount).toMatchObject({ email: "owner@example.com", role: "admin" });
    expect((await signup("owner@example.com", "another password")).status).toBe(400); // already exists
    expect((await signup("bad-email", "long enough")).status).toBe(400);
    expect((await signup("short@example.com", "short")).status).toBe(400);
    const user = await signup("friend@example.com", "friend password");
    const userCookie = user.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
    const userAccount = JSON.parse((await (await request("/", { cookie: userCookie, id: "" })).text()).match(/window\.runbackAccount=(.*?);<\/script>/)![1]);
    expect(userAccount.role).toBe("user");
    // Sign out, then sign in again with the password (and not with a wrong one).
    expect((await request("/account/logout", { cookie: userCookie, id: userAccount.id }, "POST")).status).toBe(200);
    expect((await request("/api/chats", { cookie: userCookie, id: userAccount.id })).status).toBe(401);
    expect((await request("/account/signin", undefined, "POST", { email: "friend@example.com", password: "wrong password" })).status).toBe(401);
    const again = await request("/account/signin", undefined, "POST", { email: "FRIEND@example.com", password: "friend password" });
    expect(again.status).toBe(200);
    // Passwords are stored only as scrypt hashes.
    const db = openAccounts(path.join(dir, "hosted"));
    const stored = db.prepare("SELECT password FROM users WHERE email=?").pluck().get("friend@example.com") as string;
    db.close();
    expect(stored).toMatch(/^scrypt\$/);
    expect(stored).not.toContain("friend password");
  });

  it("the admin sets each person's models, requests per minute, daily limit and access; others can't open the admin page", async () => {
    const dir = fixture();
    const { request } = await serve(dir, { clientId: undefined });
    const signup = async (email: string) => {
      const r = await request("/account/signup", undefined, "POST", { email, password: "a good password" });
      const cookie = r.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
      const acc = JSON.parse((await (await request("/", { cookie, id: "" })).text()).match(/window\.runbackAccount=(.*?);<\/script>/)![1]);
      return { cookie, id: acc.id as string };
    };
    const admin = await signup("owner@example.com");
    const friend = await signup("friend@example.com");
    // Not the admin: no admin page, no admin API.
    expect((await request("/admin", friend)).status).toBe(403);
    expect((await request("/admin/api/users", friend)).status).toBe(403);
    expect((await request("/admin/api/users/" + friend.id, friend, "POST", { disabled: false })).status).toBe(403);
    // The admin sees everyone (emails, usage) and no chat contents.
    const pageHtml = await (await request("/admin", admin)).text();
    expect(pageHtml).toContain("friend@example.com");
    const users = await (await request("/admin/api/users", admin)).json();
    expect(users.users.map((u: { email: string }) => u.email).sort()).toEqual(["friend@example.com", "owner@example.com"]);
    // Limit the friend: 1 request per minute.
    const set = await request("/admin/api/users/" + friend.id, admin, "POST", { limits: { callsPerMinute: 1 } });
    expect(set.status).toBe(200);
    const task = { task: "Hello", source: { kind: "chat" } };
    expect((await request("/api/runs", friend, "POST", task)).status).toBe(201);
    expect((await request("/api/runs", friend, "POST", task)).status).toBe(429);
    expect((await request("/api/runs", admin, "POST", task)).status).toBe(201); // others keep the default
    // A model the friend may not use is refused and hidden.
    expect((await request("/admin/api/users/" + friend.id, admin, "POST", { limits: { models: ["not-enabled"] } })).status).toBe(400);
    expect((await request("/admin/api/users/" + friend.id, admin, "POST", { limits: { models: [] } })).status).toBe(200);
    expect((await request("/api/runs", friend, "POST", { task: "Hi", source: { kind: "chat" }, modelId: "mock-chat-v1" })).status).toBe(400);
    // Block the friend: signed out everywhere, can't sign in; the admin can't block themselves.
    expect((await request("/admin/api/users/" + friend.id, admin, "POST", { disabled: true })).status).toBe(200);
    expect((await request("/api/chats", friend)).status).toBe(401);
    expect((await request("/account/signin", undefined, "POST", { email: "friend@example.com", password: "a good password" })).status).toBe(401);
    expect((await request("/admin/api/users/" + admin.id, admin, "POST", { disabled: true })).status).toBe(400);
    // Per-person daily limit is enforced by the meter on every model call.
    const meterDb = openAccounts(path.join(dir, "meter"));
    dispose.push(() => { meterDb.close(); });
    const p = beginSession(meterDb, { sub: "p", email_verified: true, email: "p@gmail.com" }).user;
    const model = { ...findModel("mock-chat-v1")!, pricing: { inputPerMTok: 1000, outputPerMTok: 1000 } };
    const meter = usageMeter(meterDb, limits, new Set([model.id]), new Set(), () => ({ dailyUsd: 0, callsPerMinute: 10, models: new Set([model.id]) }));
    const ok: ModelProvider = { provider: "mock", modelId: model.id, complete: async () => ({ text: "", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }) };
    await expect(meter(p.id, model, ok).complete({ messages: [{ role: "user", content: "hi" }], tools: [] })).rejects.toThrow("spending allowance");
  });

  it("local preview: http://localhost works with ordinary cookies; any other plain-http origin is refused", async () => {
    const dir = fixture();
    const localOrigin = "http://localhost:5319";
    const service = hostedService({ directory: path.join(dir, "hosted"), webDir: dir, origin: localOrigin, models: ["mock-chat-v1"], limits });
    const server = service.app.listen(0, "127.0.0.1");
    await once(server, "listening");
    dispose.push(async () => { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; await service.close(); });
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const r = await fetch(base + "/account/signup", { method: "POST", headers: { origin: localOrigin, "content-type": "application/json" }, body: JSON.stringify({ email: "me@example.com", password: "local password" }) });
    expect(r.status).toBe(200);
    const setCookie = r.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^runback-session=/);
    expect(setCookie).not.toMatch(/Secure/i);
    expect(setCookie).toMatch(/HttpOnly/i);
    for (const bad of ["http://example.com", "http://localhost:5319/", "http://192.168.1.5:5319"]) {
      expect(() => hostedService({ directory: path.join(dir, "h2"), webDir: dir, origin: bad, models: ["mock-chat-v1"], limits })).toThrow(/HTTPS origin/);
    }
  });
  it("the admin gets the full app on the operator's data and connections; people get only the models the admin gives them, via the admin's keys", async () => {
    const dir = fixture();
    const { request } = await serve(dir, { clientId: undefined });
    const signup = async (email: string) => {
      const r = await request("/account/signup", undefined, "POST", { email, password: "a good password" });
      const cookie = r.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
      const acc = JSON.parse((await (await request("/", { cookie, id: "" })).text()).match(/window\.runbackAccount=(.*?);<\/script>/)![1]);
      return { cookie, id: acc.id as string };
    };
    const admin = await signup("owner@example.com");
    const friend = await signup("friend@example.com");
    // The admin: Connections & billing, every catalog model, every project type (like the normal app).
    expect((await request("/api/connections", admin)).status).toBe(200);
    const adminModels = (await (await request("/api/config", admin)).json()).models.map((m: { id: string }) => m.id);
    expect(adminModels).toEqual(expect.arrayContaining(["openai/gpt-oss-20b", "claude-sonnet-5-5", "mock-chat-v1"]));
    expect((await request("/api/route/preview", admin, "POST", { task: "Fix the bug", source: { kind: "fixture", name: "hello-service" }, modelId: "mock-explore-v1" })).status).not.toBe(404);
    // Everyone else: no Connections, only their models; the admin's key is never returned to them.
    expect((await request("/api/connections", friend)).status).toBe(200);
    expect((await request("/api/connections/groq/key", friend, "POST", { key: "gsk_friend_tries_to_add_123456" })).status).toBe(403);
    expect((await request("/api/runs", friend, "POST", { task: "Hi", source: { kind: "chat" }, modelId: "openai/gpt-oss-20b" })).status).toBe(400); // not given yet
    // The admin connects Groq in Settings → Connections & billing (stored in the operator's store) ...
    const key = "gsk_operator_key_for_everyone_123456";
    expect((await request("/api/connections/groq/key", admin, "POST", { key })).status).toBe(201);
    const people = await (await request("/admin/api/users", admin)).json();
    expect(people.models).toContain("openai/gpt-oss-20b");
    // ... and gives the friend one Groq model.
    expect((await request("/admin/api/users/" + friend.id, admin, "POST", { limits: { models: ["openai/gpt-oss-20b"] } })).status).toBe(200);
    const cfg = await (await request("/api/config", friend)).json();
    expect(cfg.models.find((m: { id: string }) => m.id === "openai/gpt-oss-20b")).toMatchObject({ available: true }); // runs on the admin's connection
    expect(cfg.allowedModels).toEqual(["openai/gpt-oss-20b"]); // the model button next to Send lists only these
    expect((await (await request("/api/config", admin)).json()).allowedModels).toBeUndefined(); // the admin: every connected model
    expect(JSON.stringify(await (await request("/api/connections", friend)).json())).not.toContain(key);
    expect((await request("/api/runs", friend, "POST", { task: "A local folder", source: { kind: "path", path: dir }, modelId: "openai/gpt-oss-20b" })).status).toBe(400); // folders: admin only
    expect(JSON.stringify(cfg)).not.toContain(key);
    const preview = await (await request("/api/route/preview", friend, "POST", { task: "Hello", source: { kind: "chat" }, modelId: "openai/gpt-oss-20b", dataPolicy: { allowedProviders: ["groq"] } })).json();
    expect(preview.connection).toMatchObject({ needsConnection: false });
    expect(JSON.stringify(preview)).not.toContain(key);
    expect((await request("/api/runs", friend, "POST", { task: "Hi", source: { kind: "chat" }, modelId: "claude-sonnet-5-5" })).status).toBe(400); // not given
    // The friend's chats stay in their own workspace, not in the operator's data.
    expect((await request("/api/runs", friend, "POST", { task: "Friend's private chat", source: { kind: "chat" }, modelId: "openai/gpt-oss-20b", dataPolicy: { allowedProviders: ["groq"] } })).status).toBe(201);
    const adminChats = await (await request("/api/chats", admin)).json();
    expect(JSON.stringify(adminChats)).not.toContain("Friend's private chat");
    // Milestone 22: /code is the same page (the Code space). Its status route is the admin's alone
    // (the operator's data = this computer's VS Code chats); people don't get it until Milestone 23.
    const codePage = await (await request("/code", friend)).text();
    expect(codePage).toContain("window.runbackAccount=");
    expect((await request("/code")).status).toBe(200); // signed out: the sign-in page
    const status = await request("/api/code/status", admin);
    expect(status.status).toBe(200);
    // The hosted worker never runs VS Code chats, so it doesn't count as this computer's Runback.
    expect((await status.json()).runback.online).toBe(false);
    expect((await request("/api/code/status", friend)).status).toBe(404);
  });
  it("by default a new person gets the same models as the admin; the admin page shows how many and can take some away", async () => {
    const dir = fixture();
    const { request } = await serve(dir, { clientId: undefined, models: [] });
    const signup = async (email: string) => {
      const r = await request("/account/signup", undefined, "POST", { email, password: "a good password" });
      const cookie = r.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
      const acc = JSON.parse((await (await request("/", { cookie, id: "" })).text()).match(/window\.runbackAccount=(.*?);<\/script>/)![1]);
      return { cookie, id: acc.id as string };
    };
    const admin = await signup("owner@example.com");
    const friend = await signup("friend@example.com");
    const everything = (await (await request("/admin/api/users", admin)).json()).models as string[];
    expect(everything.length).toBeGreaterThan(1);
    expect((await (await request("/api/config", friend)).json()).allowedModels).toEqual(everything);
    expect(await (await request("/admin", admin)).text()).toContain(`${everything.length} of ${everything.length} models`);
    expect((await request("/admin/api/users/" + friend.id, admin, "POST", { limits: { models: [everything[0]] } })).status).toBe(200);
    expect((await (await request("/api/config", friend)).json()).allowedModels).toEqual([everything[0]]);
    expect(await (await request("/admin", admin)).text()).toContain(`1 of ${everything.length} models`);
  });
  it("Milestone 24: people's Code tasks run on their own computer: the website refuses project tasks and follow-ups on older project chats; Just chat still runs here", async () => {
    const dir = fixture();
    const { request } = await serve(dir, { clientId: undefined });
    const signup = async (email: string) => {
      const r = await request("/account/signup", undefined, "POST", { email, password: "a good password" });
      const cookie = r.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
      const acc = JSON.parse((await (await request("/", { cookie, id: "" })).text()).match(/window\.runbackAccount=(.*?);<\/script>/)![1]);
      return { cookie, id: acc.id as string };
    };
    const admin = await signup("owner@example.com");
    const friend = await signup("friend@example.com");
    const task = { task: "Create a file named Venky with some text.", modelId: "mock-chat-v1" };
    // Every kind of project: a folder picked in their browser, a download, a typed path, a sample, a folder on the server.
    for (const source of [{ kind: "empty", localFolder: "1" }, { kind: "empty", downloadOnly: true }, { kind: "empty", outputDir: "C:\\Users\\raman\\1" }, { kind: "fixture", name: "hello-service" }, { kind: "path", path: dir }]) {
      for (const route of ["/api/runs", "/api/route/preview"]) {
        const r = await request(route, friend, "POST", { ...task, source });
        expect(r.status, `${route} ${source.kind}`).toBe(400);
        expect((await r.json()).error).toMatch(/Code tasks run on your own computer now.*Link a computer/);
      }
    }
    expect(fs.existsSync(path.join(dir, "hosted", "projects"))).toBe(false); // nothing was made for them on the server
    // Just chat still runs on the website.
    const chat = await request("/api/runs", friend, "POST", { task: "Hello there", source: { kind: "chat" }, modelId: "mock-chat-v1" });
    expect(chat.status).toBe(201);
    const chatId = (await chat.json()).runId;
    await expect.poll(async () => ((await (await request("/api/runs/" + chatId, friend)).json()) as any).run.status, { timeout: 15_000 }).toBe("succeeded");
    expect((await request(`/api/runs/${chatId}/messages`, friend, "POST", { message: "And again?" })).status).toBe(201);
    // An older project chat of theirs (it ran on the server before Milestone 24): readable, but it can't continue here.
    const wsPaths = appPaths(path.join(dir, "hosted", "workspaces", friend.id));
    const wsDb = openDb(wsPaths.dbFile);
    let oldId = "";
    try {
      oldId = enqueueRun(wsDb, wsPaths, { task: "Fix the bug", source: { kind: "fixture", name: "hello-service" }, modelId: "mock-chat-v1" }).runId;
    } finally {
      wsDb.close();
    }
    expect((await request("/api/runs/" + oldId, friend)).status).toBe(200);
    for (const action of ["messages", "retry", "switch-model"]) {
      const r = await request(`/api/runs/${oldId}/${action}`, friend, "POST", { message: "continue", modelId: "mock-chat-v1" });
      expect(r.status, action).toBe(400);
      expect((await r.json()).error).toMatch(/Code tasks run on your own computer now/);
    }
    // Their browser no longer sends folders to the server.
    expect((await request(`/api/runs/${oldId}/folder-snapshot`, friend, "POST", { files: [] })).status).toBe(404);
    // The admin's Code is unchanged: projects on this computer still run.
    expect((await request("/api/route/preview", admin, "POST", { ...task, source: { kind: "fixture", name: "hello-service" } })).status).toBe(200);
  });
  it("the admin page shows each person's requests per model, today and per day for the last 7 days", async () => {
    const dir = fixture();
    const { request } = await serve(dir, { clientId: undefined });
    const signup = async (email: string) => {
      const r = await request("/account/signup", undefined, "POST", { email, password: "a good password" });
      const cookie = r.headers.get("set-cookie")!.match(/(__Host-runback=[\w-]+)/)![1];
      const acc = JSON.parse((await (await request("/", { cookie, id: "" })).text()).match(/window\.runbackAccount=(.*?);<\/script>/)![1]);
      return { cookie, id: acc.id as string };
    };
    const admin = await signup("owner@example.com");
    const friend = await signup("friend@example.com");
    const started = await request("/api/runs", friend, "POST", { task: "Hello there", source: { kind: "chat" }, modelId: "mock-chat-v1" });
    expect(started.status).toBe(201);
    const runId = (await started.json()).runId;
    await expect.poll(async () => ((await (await request("/api/runs/" + runId, friend)).json()) as any).run.status, { timeout: 15_000 }).toBe("succeeded");
    const people = (await (await request("/admin/api/users", admin)).json()).users as Array<{ email: string; todayByModel: unknown[]; lastDays: Array<{ calls: number; models: unknown[] }> }>;
    const f = people.find((u) => u.email === "friend@example.com")!;
    expect(f.todayByModel).toEqual([{ model: "mock-chat-v1", calls: 1, usd: 0 }]);
    expect(f.lastDays).toMatchObject([{ calls: 1, models: [{ model: "mock-chat-v1", calls: 1 }] }]);
    expect(people.find((u) => u.email === "owner@example.com")!.todayByModel).toEqual([]);
    const html = await (await request("/admin", admin)).text();
    expect(html).toContain("Usage by model");
    expect(html).toContain("<code>mock-chat-v1</code> 1 request");
    expect(html).toContain("Last 7 days");
  });
});

