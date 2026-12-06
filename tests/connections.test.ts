import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { appPaths, type AppPaths } from "../src/config";
import { billingBlocked, billingFor } from "../src/connections/billing";
import { OPENAI_PLAN_SCOPE } from "../src/connections/oauth";
import { SecretStore } from "../src/connections/secretStore";
import { ConnectionStore } from "../src/connections/store";
import { runAgent } from "../src/core/harness";
import { findModel } from "../src/core/models";
import { GeminiProvider, INJECTED_SIGNATURE } from "../src/core/providers/gemini";
import { OpenAICompatProvider } from "../src/core/providers/openaiCompat";
import { prepareRunDirs } from "../src/core/workspace";
import { createApp } from "../src/server/app";
import { enqueueRun, planRoute } from "../src/server/runService";
import { getRun, listEvents, openDb, SCHEMA_VERSION, type Db } from "../src/store/db";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { FakeSandbox, FIXTURES, rmrf, tmpDir, waitFor, emptyProject } from "./helpers";

// Milestone 9 acceptance: provider connections, account sign-in, free-tier models.
// Every provider and auth server is a FAKE speaking the documented wire format
// (docs/PROVIDERS.md). Nothing here contacts a real provider or uses a real account.

// ---------------------------------------------------------------------------
// One fake "internet": route by host + path, record every request.
// ---------------------------------------------------------------------------

interface Req {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string;
}
type Handler = (req: Req) => Response | Promise<Response>;

class FakeNet {
  readonly requests: Req[] = [];
  private routes: Array<{ host: string; path: RegExp; handler: Handler }> = [];
  on(host: string, path: RegExp, handler: Handler): this {
    this.routes.unshift({ host, path, handler });
    return this;
  }
  hits(host: string, path?: RegExp): Req[] {
    return this.requests.filter((r) => r.url.host === host && (!path || path.test(r.url.pathname)));
  }
  fetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const h = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    h.forEach((v, k) => (headers[k] = v));
    const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
    const req = { url, method: init?.method ?? "GET", headers, body };
    this.requests.push(req);
    const r = this.routes.find((x) => x.host === url.host && x.path.test(url.pathname));
    if (!r) return json(404, { error: { message: `no fake route for ${url.host}${url.pathname}` } });
    return r.handler(req);
  }) as typeof fetch;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

/** OpenAI Responses streaming (SSE), as the ChatGPT-plan flow requires. */
function sse(response: Record<string, unknown>): Response {
  const full = { id: "resp_1", object: "response", created_at: 0, model: "gpt-6.2-sol", status: "completed", usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 }, ...response };
  const body = [`event: response.created\ndata: ${JSON.stringify({ type: "response.created", sequence_number: 0, response: { ...full, status: "in_progress", output: [] } })}\n\n`, `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", sequence_number: 1, response: full })}\n\n`].join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
const oaiCall = (id: string, name: string, args: unknown) => ({ type: "function_call", id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(args), status: "completed" });
const oaiText = (text: string) => ({ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });


// ---------------------------------------------------------------------------
// App + worker with the fake network
// ---------------------------------------------------------------------------

interface World {
  db: Db;
  paths: AppPaths;
  base: string;
  net: FakeNet;
  worker: WorkerHandle;
  close: () => Promise<void>;
  post: (url: string, body?: unknown) => Promise<{ status: number; body: any }>;
  get: (url: string) => Promise<any>;
  done: (runId: string, statuses?: string[]) => Promise<ReturnType<typeof getRun>>;
}

const CRED_VARS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY", "ANTHROPIC_LINK_CLIENT_ID", "ANTHROPIC_LINK_REDIRECT_URI", "ANTHROPIC_LINK_ASSERTION_COMMAND", "ANTHROPIC_LINK_OPERATOR_TOKEN_COMMAND"];
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
  for (const k of CRED_VARS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});
afterEach(() => {
  for (const k of CRED_VARS) delete process.env[k];
});

async function world(net = new FakeNet(), dataDir = tmpDir("hlab-m9-")): Promise<World> {
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const sandbox = new FakeSandbox();
  const server = createApp(db, paths, sandbox, undefined, { authFetch: net.fetch }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker = startWorker({ db, sandbox, pollMs: 25, dataDir, providerDeps: { fetchFor: () => net.fetch, authFetch: net.fetch } });
  const post = async (url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json() };
  };
  const get = async (url: string) => (await fetch(`${base}${url}`)).json();
  const done = (runId: string, statuses = ["succeeded", "failed", "paused", "checks_failed", "cancelled"]) =>
    waitFor(() => {
      const r = getRun(db, runId)!;
      return statuses.includes(r.status) && r;
    }, 20_000, `run ${runId}`);
  return {
    db,
    paths,
    base,
    net,
    worker,
    post,
    get,
    done,
    close: async () => {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    },
  };
}

const runBody = (modelId: string, extra: Record<string, unknown> = {}) => ({
  task: "List the files in this project and summarise them.",
  source: { kind: "fixture" as const, name: "hello-service" },
  modelId,
  settings: { orchestration: "direct" as const },
  ...extra,
});

/** Complete a sign-in the way the browser would: follow the provider's redirect back to our callback. */
async function finishSignIn(w: World, authUrl: string, provider: string, extra: Record<string, string>) {
  const state = new URL(authUrl).searchParams.get("state")!;
  const q = new URLSearchParams({ state, ...extra });
  const html = await (await fetch(`${w.base}/oauth/${provider}/callback?${q}`)).text();
  return html;
}

// ---------------------------------------------------------------------------
// 1. Zero credentials
// ---------------------------------------------------------------------------

describe("first launch with zero credentials", () => {
  it("nothing is connected, every sign-in/key option is offered, and the mock demo works", async () => {
    const w = await world();
    try {
      const c = await w.get("/api/connections");
      expect(c.billing).toEqual({ freeOnly: false, allowSubscription: false });
      expect(c.providers.map((p: any) => [p.id, p.connections.length])).toEqual([
        ["openai", 0],
        ["anthropic", 0],
        ["gemini", 0],
        ["groq", 0],
      ]);
      const byId = Object.fromEntries(c.providers.map((p: any) => [p.id, p]));
      expect(byId.openai.account.label).toBe("Continue with ChatGPT");
      expect(byId.gemini.account.label).toBe("Continue with Google");
      expect(byId.gemini.keyUrl).toBe("https://aistudio.google.com/apikey");
      expect(byId.groq.account).toBeUndefined();
      expect(byId.groq.keyLabel).toBe("Open Groq Console to create a key");
      expect(byId.groq.keyUrl).toBe("https://console.groq.com/keys");
      // Anthropic: the organization link is labelled as such, and is not available without registration.
      expect(byId.anthropic.account.label).toBe("Link your Claude organization");
      expect(byId.anthropic.account.unavailableReason).toMatch(/Not set up on this install/);
      expect(byId.anthropic.accountNote).toMatch(/personal Claude subscription .* not offered/);

      const r = await w.post("/api/runs", { task: "Look around and write NOTES.md", source: emptyProject(), modelId: "mock-explore-v1" });
      expect((await w.done(r.body.runId))!.status).toBe("succeeded");
      expect(w.net.requests).toHaveLength(0); // no provider was contacted
    } finally {
      await w.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Missing key → supported sign-in → authorized inference (ChatGPT plan)
// ---------------------------------------------------------------------------

function chatgptServer(net: FakeNet, opts: { scope?: string; models?: string[] } = {}) {
  let nonce = "";
  net.on("auth.openai.com", /\/api\/accounts\/oauth\/token/, (req) => {
    const form = new URLSearchParams(req.body);
    if (form.get("grant_type") === "refresh_token") return json(400, { error: "invalid_grant" });
    return json(200, {
      access_token: "chatgpt-access-token-123",
      refresh_token: "chatgpt-refresh-token-456",
      id_token: jwt({ email: "user@example.com", nonce }),
      token_type: "Bearer",
      expires_in: 3600,
      scope: opts.scope ?? `openid profile email offline_access resource.invoke ${OPENAI_PLAN_SCOPE}`,
    });
  });
  net.on("api.openai.com", /\/v1\/models$/, () => json(200, { models: (opts.models ?? ["gpt-6.2-sol"]).map((slug) => ({ slug, display_name: slug, visibility: "list" })).concat([{ slug: "hidden-model", display_name: "x", visibility: "hide" }]) }));
  return { setNonce: (n: string) => (nonce = n) };
}

describe("missing key → supported sign-in → authorized inference", () => {
  it("ChatGPT plan: the run waits with its task kept, sign-in grants plan usage, and the same run resumes and finishes", async () => {
    const net = new FakeNet();
    const srv = chatgptServer(net);
    let calls = 0;
    net.on("api.openai.com", /\/v1\/responses$/, () => (++calls === 1 ? sse({ output: [oaiCall("call_1", "list_files", { path: "." })] }) : sse({ output: [oaiText("Two files: greet.js and its test.")] })));
    const w = await world(net);
    try {
      // No key: the run is created and paused, waiting for a connection (task, provider, model kept).
      const r = await w.post("/api/runs", runBody("gpt-6.2-sol"));
      expect(r.status).toBe(201);
      const runId = r.body.runId;
      expect(getRun(w.db, runId)).toMatchObject({ status: "paused", pause_kind: "needs_connection", model_id: "gpt-6.2-sol", provider: "openai", connection_id: null });
      expect(listEvents(w.db, runId).some((e) => e.type === "waiting_for_connection")).toBe(true);
      expect((await w.post(`/api/runs/${runId}/retry`)).status).toBe(400); // nothing to resume with yet

      // Continue with ChatGPT: documented authorize parameters.
      const s = await w.post("/api/connections/openai/signin", { runId });
      const url = new URL(s.body.url);
      expect(`${url.origin}${url.pathname}`).toBe("https://auth.openai.com/api/accounts/authorize");
      const q = url.searchParams;
      expect(q.get("client_id")).toBe("dynamic_agent_client");
      expect(q.get("agent_name_hint")).toBeTruthy();
      expect(q.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
      expect(q.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/openai\/callback$/);
      expect(q.get("scope")).toBe(`openid profile email offline_access resource.invoke ${OPENAI_PLAN_SCOPE}`);
      expect(q.get("resource")).toBe("https://api.openai.com/v1");
      expect(q.get("code_challenge_method")).toBe("S256");
      srv.setNonce(q.get("nonce")!);

      const html = await finishSignIn(w, s.body.url, "openai", { code: "auth-code", client_id: "oaiapp_123", scope: `openid ${OPENAI_PLAN_SCOPE}` });
      expect(html).toContain("Connected");
      const tokenReq = new URLSearchParams(net.hits("auth.openai.com", /token/)[0].body);
      expect(Object.fromEntries(tokenReq)).toMatchObject({ grant_type: "authorization_code", client_id: "oaiapp_123", code: "auth-code", resource: "https://api.openai.com/v1" });
      expect(tokenReq.get("code_verifier")).toHaveLength(64);
      const conn = (await w.get("/api/connections")).providers[0].connections[0];
      expect(conn).toMatchObject({ method: "chatgpt_plan", status: "ready", account: "user@example.com", models: ["gpt-6.2-sol"] });
      expect(conn.billing.basis).toBe("subscription");

      // Resume the SAME run from its checkpoint with the connection the user chose.
      const resumed = await w.post(`/api/runs/${runId}/connection`, { connectionId: conn.id });
      expect(resumed.status).toBe(200);
      const run = (await w.done(runId, ["succeeded", "failed", "paused"]))!;
      expect(run.status).toBe("succeeded");
      expect(run.connection_id).toBe(conn.id);
      expect(run.cost_usd).toBe(0); // plan allowance, not API billing
      // Documented request shape for plan usage: bearer token, store:false, stream:true, no max_output_tokens.
      const inf = net.hits("api.openai.com", /responses/);
      expect(inf).toHaveLength(2);
      for (const req of inf) {
        expect(req.headers.authorization).toBe("Bearer chatgpt-access-token-123");
        const b = JSON.parse(req.body);
        expect(b).toMatchObject({ model: "gpt-6.2-sol", store: false, stream: true });
        expect(b).not.toHaveProperty("max_output_tokens");
      }
      expect(JSON.parse(inf[1].body).input.some((i: any) => i.type === "function_call_output" && i.call_id === "call_1")).toBe(true);
      expect(listEvents(w.db, runId).find((e) => e.type === "connection_chosen")?.payload).toMatchObject({ method: "chatgpt_plan", billing: expect.stringMatching(/ChatGPT plan/) });
      // The token never reached the database or the events.
      expect(fs.readFileSync(w.paths.dbFile).includes("chatgpt-access-token-123")).toBe(false);
      expect(JSON.stringify(listEvents(w.db, runId))).not.toContain("chatgpt-access-token-123");
    } finally {
      await w.close();
    }
  });

  it("Gemini: Continue with Google verifies the API (models + countTokens) and reads project billing before 'ready'", async () => {
    const net = new FakeNet();
    net.on("oauth2.googleapis.com", /\/token$/, () => json(200, { access_token: "ya29.google-token", refresh_token: "1//refresh", expires_in: 3599, scope: "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/generative-language.retriever", token_type: "Bearer" }));
    net.on("generativelanguage.googleapis.com", /\/v1beta\/models$/, () => json(200, { models: [{ name: "models/gemini-3.5-flash-lite" }] }));
    net.on("generativelanguage.googleapis.com", /:countTokens$/, () => json(200, { totalTokens: 1 }));
    net.on("cloudbilling.googleapis.com", /billingInfo$/, () => json(200, { name: "projects/my-proj/billingInfo", projectId: "my-proj", billingEnabled: false }));
    const w = await world(net);
    try {
      const s = await w.post("/api/connections/gemini/signin", { google: { clientId: "123.apps.googleusercontent.com", clientSecret: "desktop-secret", projectId: "my-proj" } });
      const q = new URL(s.body.url).searchParams;
      expect(q.get("scope")).toBe("https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/generative-language.retriever");
      expect(q.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/google\/callback$/);
      expect(q.get("access_type")).toBe("offline");
      await finishSignIn(w, s.body.url, "google".replace("google", "gemini"), { code: "g-code" });
      const conn = (await w.get("/api/connections")).providers.find((p: any) => p.id === "gemini").connections[0];
      expect(conn).toMatchObject({ method: "google_oauth", status: "ready", projectId: "my-proj" });
      expect(conn.billing).toMatchObject({ basis: "free", checkedBy: "handoff-lab" });
      // Verification calls carried the token and the quota/billing project.
      for (const r of net.hits("generativelanguage.googleapis.com")) expect(r.headers).toMatchObject({ authorization: "Bearer ya29.google-token", "x-goog-user-project": "my-proj" });
    } finally {
      await w.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Identity-only, denied consent, expired credentials, unavailable registration
// ---------------------------------------------------------------------------

describe("sign-in outcomes that must NOT enable inference", () => {
  it("identity-only ChatGPT sign-in, denied consent, and an app registration the provider rejects", async () => {
    const net = new FakeNet();
    const srv = chatgptServer(net, { scope: "openid profile email" });
    const w = await world(net);
    try {
      const r = await w.post("/api/runs", runBody("gpt-6.2-sol"));
      const runId = r.body.runId;

      // Identity only: signed in, but no plan-usage scope.
      let s = await w.post("/api/connections/openai/signin", { runId });
      srv.setNonce(new URL(s.body.url).searchParams.get("nonce")!);
      await finishSignIn(w, s.body.url, "openai", { code: "c1", client_id: "oaiapp_1", scope: "openid profile email" });
      let conn = (await w.get("/api/connections")).providers[0].connections[0];
      expect(conn.status).toBe("identity_only");
      expect(conn.statusDetail).toMatch(/model use stays disabled/);
      expect((await w.post(`/api/runs/${runId}/connection`, { connectionId: conn.id })).status).toBe(400);
      expect(net.hits("api.openai.com", /responses/)).toHaveLength(0);

      // Denied consent.
      s = await w.post("/api/connections/openai/signin", { runId });
      await finishSignIn(w, s.body.url, "openai", { error: "access_denied" });
      conn = (await w.get("/api/connections")).providers[0].connections[0];
      expect(conn.status).toBe("denied");
      expect(net.hits("auth.openai.com", /token/)).toHaveLength(1); // the denied attempt exchanged nothing

      // The provider rejects this app's registration.
      s = await w.post("/api/connections/openai/signin", { runId });
      await finishSignIn(w, s.body.url, "openai", { error: "invalid_client", error_description: "client not allowed" });
      conn = (await w.get("/api/connections")).providers[0].connections[0];
      expect(conn).toMatchObject({ status: "unavailable", statusDetail: expect.stringMatching(/rejected this app's registration/) });

      // A forged/unknown state is refused.
      const bad = await (await fetch(`${w.base}/oauth/openai/callback?state=forged&code=x`)).text();
      expect(bad).toMatch(/unknown or expired/);

      // Unavailable registrations: Anthropic link not set up; Google without an OAuth client.
      const a = await w.post("/api/connections/anthropic/signin", {});
      expect(a.status).toBe(400);
      expect(a.body.error).toMatch(/Not set up on this install/);
      const g = await w.post("/api/connections/gemini/signin", {});
      expect(g.status).toBe(400);
      expect(g.body.error).toMatch(/Desktop OAuth client/);
      const providers = (await w.get("/api/connections")).providers;
      expect(providers.find((p: any) => p.id === "anthropic").connections[0].status).toBe("unavailable");
      expect(getRun(w.db, runId)!.status).toBe("paused");
    } finally {
      await w.close();
    }
  });

  it("expired credentials: the run pauses for reconnection, keeps its checkpoint, and nothing falls back", async () => {
    const net = new FakeNet();
    net.on("oauth2.googleapis.com", /\/token$/, () => json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }));
    const w = await world(net);
    try {
      const store = new ConnectionStore(w.db, w.paths.dataDir);
      const conn = store.beginAccount("gemini", "google_oauth", { clientId: "c" }, "my-proj");
      store.update(conn.id, { status: "ready", accountTier: { tier: "free", checkedBy: "handoff-lab" } });
      store.setSecret(conn.id, { accessToken: "old", refreshToken: "dead", expiresAt: Date.now() - 1000, clientSecret: "s" });
      store.saveKey("openai", "sk-paid-openai-key-0001"); // a PAID connection exists: it must never be used as a fallback
      const r = await w.post("/api/runs", runBody("gemini-3.5-flash-lite"));
      const run = (await w.done(r.body.runId))!;
      expect(run).toMatchObject({ status: "paused", pause_kind: "auth", connection_id: conn.id });
      expect(run.paused_reason).toMatch(/could not be renewed/);
      expect(store.get(conn.id)!.status).toBe("expired");
      expect(net.hits("generativelanguage.googleapis.com")).toHaveLength(0);
      expect(net.hits("api.openai.com")).toHaveLength(0);
      expect((await w.post(`/api/runs/${r.body.runId}/retry`)).body.error).toMatch(/expired: reconnect it/);
    } finally {
      await w.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Key-only provider: setup page → key → the original task resumes
// ---------------------------------------------------------------------------

function groqServer(net: FakeNet, replies: Array<() => Response>) {
  let i = 0;
  net.on("api.groq.com", /\/openai\/v1\/chat\/completions$/, () => replies[Math.min(i++, replies.length - 1)]());
}
const groqToolCall = () =>
  json(200, {
    id: "c1",
    object: "chat.completion",
    created: 0,
    model: "openai/gpt-oss-120b",
    choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_g1", type: "function", function: { name: "list_files", arguments: JSON.stringify({ path: "." }) } }] } }],
    usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
  });
const groqFinal = () =>
  json(200, { id: "c2", object: "chat.completion", created: 0, model: "openai/gpt-oss-120b", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Two files." } }], usage: { prompt_tokens: 80, completion_tokens: 4, total_tokens: 84 } });

describe("missing key on a key-only provider", () => {
  it("Groq: console link leaves it pending; a saved key makes it ready; the same run resumes and finishes with the tool loop", async () => {
    const net = new FakeNet();
    groqServer(net, [groqToolCall, groqFinal]);
    const w = await world(net);
    try {
      const r = await w.post("/api/runs", runBody("openai/gpt-oss-120b"));
      const runId = r.body.runId;
      expect(getRun(w.db, runId)).toMatchObject({ status: "paused", pause_kind: "needs_connection" });

      const consoleRes = await w.post("/api/connections/groq/console");
      expect(consoleRes.body.url).toBe("https://console.groq.com/keys");
      let groq = (await w.get("/api/connections")).providers.find((p: any) => p.id === "groq");
      expect(groq.connections[0].status).toBe("pending"); // opening the console alone is not a connection
      expect((await w.post(`/api/runs/${runId}/connection`, { connectionId: groq.connections[0].id })).status).toBe(400);

      expect((await w.post("/api/connections/groq/key", { key: "gsk_test_key_value_123" })).status).toBe(201);
      groq = (await w.get("/api/connections")).providers.find((p: any) => p.id === "groq");
      expect(groq.connections).toHaveLength(1);
      expect(groq.connections[0]).toMatchObject({ status: "ready", method: "api_key" });
      expect(JSON.stringify(groq)).not.toContain("gsk_test_key_value_123");

      expect((await w.post(`/api/runs/${runId}/connection`, { connectionId: groq.connections[0].id })).status).toBe(200);
      const run = (await w.done(runId, ["succeeded", "failed", "paused"]))!;
      expect(run.status).toBe("succeeded");
      expect(run.final_text).toBe("Two files.");
      const calls = net.hits("api.groq.com");
      expect(calls).toHaveLength(2);
      expect(calls[0].headers.authorization).toBe("Bearer gsk_test_key_value_123");
      const second = JSON.parse(calls[1].body);
      expect(second.messages.find((m: any) => m.role === "tool")).toMatchObject({ tool_call_id: "call_g1" });
      expect(listEvents(w.db, runId).filter((e) => e.type === "tool_call")).toHaveLength(1);
    } finally {
      await w.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Adding keys later keeps connections and runs
// ---------------------------------------------------------------------------

describe("adding OpenAI or Anthropic keys later", () => {
  it("keeps the existing account connection, the default, and prior runs; the user then chooses a default", async () => {
    const w = await world();
    try {
      const store = new ConnectionStore(w.db, w.paths.dataDir);
      const plan = store.beginAccount("openai", "chatgpt_plan");
      store.update(plan.id, { status: "ready", models: ["gpt-6.2-sol"] });
      store.setSecret(plan.id, { accessToken: "tok", refreshToken: "ref", expiresAt: Date.now() + 3_600_000 });
      const prior = await w.post("/api/runs", { task: "Look around and write NOTES.md", source: emptyProject(), modelId: "mock-explore-v1" });
      await w.done(prior.body.runId);

      expect((await w.post("/api/connections/openai/key", { key: "sk-later-openai-key-01" })).status).toBe(201);
      expect((await w.post("/api/connections/anthropic/key", { key: "sk-ant-later-key-0001" })).status).toBe(201);
      const providers = (await w.get("/api/connections")).providers;
      const openai = providers.find((p: any) => p.id === "openai");
      expect(openai.connections.map((c: any) => c.method)).toEqual(["chatgpt_plan", "api_key"]);
      expect(openai.connections.every((c: any) => c.status === "ready")).toBe(true);
      expect(openai.defaultId).toBe(plan.id); // unchanged: the older connection stays default
      expect(openai.explicitDefault).toBe(false);
      expect(store.secret(plan.id)?.accessToken).toBe("tok"); // the account tokens survived
      expect(providers.find((p: any) => p.id === "anthropic").connections[0]).toMatchObject({ method: "api_key", status: "ready" });
      expect(getRun(w.db, prior.body.runId)!.status).toBe("succeeded");

      // The user picks the key as default; new runs use it (paid), shown before the run.
      const key = openai.connections.find((c: any) => c.method === "api_key");
      await w.post(`/api/connections/${key.id}/default`);
      const preview = await w.post("/api/route/preview", runBody("gpt-6.2-sol"));
      expect(preview.body.connection).toMatchObject({ connectionId: key.id, method: "api_key", billing: { basis: "paid" } });
    } finally {
      await w.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Gemini and Groq tool loops through the existing harness (adapters directly)
// ---------------------------------------------------------------------------

describe("Gemini and Groq: request a tool, receive the result, continue", () => {
  const ws = () => prepareRunDirs(path.join(FIXTURES, "hello-service"), tmpDir("hlab-m9-ws-")).workspace;

  it("Gemini (API key): functionCall → functionResponse, thought signature replayed unchanged", async () => {
    const net = new FakeNet();
    let n = 0;
    net.on("generativelanguage.googleapis.com", /:generateContent$/, () =>
      ++n === 1
        ? json(200, { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "list_files", args: { path: "." }, id: "fc1" }, thoughtSignature: "SIG-1" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 8, thoughtsTokenCount: 4 }, responseId: "r1" })
        : json(200, { candidates: [{ content: { role: "model", parts: [{ text: "Two files." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 160, candidatesTokenCount: 3 } }),
    );
    const provider = new GeminiProvider({ modelId: "gemini-3.5-flash-lite", auth: { kind: "api_key", apiKey: "gem-key-1234567" }, fetch: net.fetch, maxOutputTokens: 1000 });
    const out = await runAgent({ task: "List the files.", provider, workspaceRoot: ws() });
    expect(out.status).toBe("succeeded");
    expect(out.finalText).toBe("Two files.");
    expect(out.usage).toEqual({ inputTokens: 280, outputTokens: 15 });
    const reqs = net.hits("generativelanguage.googleapis.com");
    expect(reqs[0].headers["x-goog-api-key"]).toBe("gem-key-1234567");
    const first = JSON.parse(reqs[0].body);
    expect(first.tools[0].functionDeclarations.map((f: any) => f.name)).toContain("list_files");
    expect(first.systemInstruction.parts[0].text).toMatch(/coding agent/);
    const second = JSON.parse(reqs[1].body);
    expect(second.contents).toContainEqual({ role: "model", parts: [{ functionCall: { name: "list_files", args: { path: "." }, id: "fc1" }, thoughtSignature: "SIG-1" }] });
    const fr = second.contents.flatMap((c: any) => c.parts).find((p: any) => p.functionResponse);
    expect(fr.functionResponse).toMatchObject({ name: "list_files", id: "fc1", response: { output: expect.stringContaining("greet.js") } });
    // History from another model uses the documented placeholder signature.
    expect(JSON.stringify(new GeminiProvider({ modelId: "other", auth: { kind: "api_key", apiKey: "k" }, fetch: net.fetch, maxOutputTokens: 10 }).buildBody({ messages: out.messages, tools: [] }))).toContain(INJECTED_SIGNATURE);
  });

  it("Groq (API key): tool_calls → tool message → final answer", async () => {
    const net = new FakeNet();
    groqServer(net, [groqToolCall, groqFinal]);
    const provider = new OpenAICompatProvider({ provider: "groq", modelId: "openai/gpt-oss-120b", apiKey: "gsk_123456789", fetch: net.fetch, maxOutputTokens: 1000, baseURL: "https://api.groq.com/openai/v1" });
    const out = await runAgent({ task: "List the files.", provider, workspaceRoot: ws() });
    expect(out.status).toBe("succeeded");
    expect(out.finalText).toBe("Two files.");
    const second = JSON.parse(net.hits("api.groq.com")[1].body);
    expect(second.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_g1", content: expect.stringContaining("greet.js") });
    expect(second.tools[0]).toMatchObject({ type: "function", function: { name: "list_files" } });
  });
});

// ---------------------------------------------------------------------------
// 7. Quota exhaustion
// ---------------------------------------------------------------------------

describe("quota exhaustion", () => {
  it("free-tier quota used up: checkpointed pause, no duplicate tool run, no switch, no paid fallback; retry later continues", async () => {
    const net = new FakeNet();
    let n = 0;
    let quotaLeft = false;
    net.on("generativelanguage.googleapis.com", /:generateContent$/, () => {
      n++;
      if (n === 1) return json(200, { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "list_files", args: { path: "." } }, thoughtSignature: "S" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } });
      if (!quotaLeft) {
        return json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }] } });
      }
      return json(200, { candidates: [{ content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 2 } });
    });
    const w = await world(net);
    try {
      const store = new ConnectionStore(w.db, w.paths.dataDir);
      const gem = store.saveKey("gemini", "gemini-free-key-0001");
      store.confirmTier(gem.id, "free");
      store.saveKey("openai", "sk-paid-openai-key-0002"); // paid alternative present: must stay untouched
      const r = await w.post("/api/runs", runBody("gemini-3.5-flash-lite"));
      expect(r.body.route.connection.billing).toMatchObject({ basis: "free", checkedBy: "you" });
      const runId = r.body.runId;
      const paused = (await w.done(runId))!;
      expect(paused).toMatchObject({ status: "paused", pause_kind: "quota", connection_id: gem.id, model_id: "gemini-3.5-flash-lite" });
      expect(paused.paused_reason).toMatch(/daily free-tier quota/);
      expect(n).toBe(2); // a daily quota is not retried in a loop
      expect(listEvents(w.db, runId).filter((e) => e.type === "tool_call")).toHaveLength(1);
      expect(net.hits("api.openai.com")).toHaveLength(0);

      // "Wait" → retry the same connection later.
      quotaLeft = true;
      expect((await w.post(`/api/runs/${runId}/retry`)).status).toBe(200);
      const finished = (await w.done(runId, ["succeeded", "failed"]))!;
      expect(finished).toMatchObject({ status: "succeeded", connection_id: gem.id, model_id: "gemini-3.5-flash-lite" });
      expect(listEvents(w.db, runId).filter((e) => e.type === "tool_call")).toHaveLength(1); // not executed twice
      expect(net.hits("api.openai.com")).toHaveLength(0);
    } finally {
      await w.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Free API usage only, and billing labels
// ---------------------------------------------------------------------------

describe("Free API usage only", () => {
  it("excludes paid and unverified connections, allows verified/confirmed free ones, and subscription only by opt-in", async () => {
    const dataDir = tmpDir("hlab-m9-free-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    try {
      const store = new ConnectionStore(db, dataDir);
      const groq = store.saveKey("groq", "gsk_free_key_12345");
      store.saveKey("openai", "sk-paid-key-00012345");
      const plan = store.beginAccount("openai", "chatgpt_plan");
      store.update(plan.id, { status: "ready", models: ["gpt-6.2-sol"] });
      store.setBillingSettings({ freeOnly: true });
      const plan_ = (modelId: string) => planRoute(db, paths, { task: "Explain this project", source: { kind: "fixture", name: "hello-service" }, modelId });

      // Groq key with an unconfirmed plan: unknown → refused.
      expect(() => plan_("openai/gpt-oss-120b")).toThrow(/can't confirm this connection is free/);
      store.confirmTier(groq.id, "free");
      expect(plan_("openai/gpt-oss-120b").connection.billing).toMatchObject({ basis: "free", checkedBy: "you" });
      // Paid API key refused; Auto picks the free connection.
      store.setDefault("openai", store.list("openai").find((c) => c.method === "api_key")!.id);
      expect(() => plan_("gpt-6.2-astra")).toThrow(/Free API usage only is on, and this would be paid/);
      expect(plan_("auto").decision.modelId).toBe("openai/gpt-oss-120b");
      // Subscription only with the separate opt-in.
      store.setDefault("openai", plan.id);
      expect(() => plan_("gpt-6.2-sol")).toThrow(/subscription-backed usage is off/);
      store.setBillingSettings({ allowSubscription: true });
      expect(plan_("gpt-6.2-sol").connection.billing.basis).toBe("subscription");

      // Labels: a Google login or free-tier listing alone is not "free".
      const gem = findModel("gemini-3.5-flash-lite")!;
      const unknownGoogle = { ...store.get(groq.id)!, provider: "gemini" as const, method: "google_oauth" as const, accountTier: { tier: "unknown" as const } };
      expect(billingFor(gem, unknownGoogle).basis).toBe("unknown");
      expect(billingBlocked(billingFor(gem, unknownGoogle), { freeOnly: true, allowSubscription: false })).toMatch(/can't confirm/);
      expect(billingFor(findModel("claude-haiku-5-5")!, store.get(groq.id)!).basis).toBe("paid");
    } finally {
      db.close();
      rmrf(dataDir);
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Anthropic "Link your Claude organization" (only when registered)
// ---------------------------------------------------------------------------

describe("Link your Claude organization (beta; only on a registered install)", () => {
  it("PAR with client assertion → authorize → issuer-checked callback → Bearer inference without x-api-key", async () => {
    const node = process.execPath.replace(/\\/g, "/");
    process.env.ANTHROPIC_LINK_CLIENT_ID = "clid_test";
    process.env.ANTHROPIC_LINK_REDIRECT_URI = "http://localhost:5317/oauth/anthropic/callback";
    process.env.ANTHROPIC_LINK_ASSERTION_COMMAND = `"${node}" -e "process.stdout.write('assertion.jwt.value')"`;
    process.env.ANTHROPIC_LINK_OPERATOR_TOKEN_COMMAND = `"${node}" -e "process.stdout.write('operator-wif-token')"`;
    const net = new FakeNet();
    net.on("api.anthropic.com", /\/v1\/user_profiles$/, () => json(200, { id: "uprof_01" }));
    net.on("auth.claude.com", /\/v1\/oauth\/par$/, () => json(201, { request_uri: "urn:ietf:params:oauth:request_uri:abc", expires_in: 600 }));
    net.on("auth.claude.com", /\/v1\/oauth\/token$/, () => json(200, { access_token: "claude-customer-token", token_type: "Bearer", expires_in: 3600, scope: "workspace:inference", connection_id: "ocon_1", refresh_token: "claude-refresh" }));
    net.on("api.anthropic.com", /\/v1\/messages$/, () =>
      json(200, { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text: "Hello from the linked org." }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } }),
    );
    const w = await world(net);
    try {
      const s = await w.post("/api/connections/anthropic/signin", {});
      expect(s.status).toBe(200);
      const url = new URL(s.body.url);
      expect(`${url.origin}${url.pathname}`).toBe("https://auth.claude.com/oauth/authorize");
      expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "clid_test", request_uri: "urn:ietf:params:oauth:request_uri:abc" });
      const par = JSON.parse(net.hits("auth.claude.com", /par/)[0].body);
      expect(par).toMatchObject({ scope: "billing:attribution offline_access", connection_type: "organization_shared", connection_auth_target: "platform", user_profile_id: "uprof_01", client_assertion: "assertion.jwt.value", code_challenge_method: "S256" });
      expect(net.hits("api.anthropic.com", /user_profiles/)[0].headers.authorization).toBe("Bearer operator-wif-token");

      // Wrong issuer is rejected; the right one completes the link.
      const state = url.searchParams.get("state");
      expect(state).toBeNull(); // state travels inside the PAR request, not the URL
      const parState = par.state as string;
      const bad = await (await fetch(`${w.base}/oauth/anthropic/callback?${new URLSearchParams({ state: parState, code: "c", iss: "https://evil.example" })}`)).text();
      expect(bad).toMatch(/unexpected issuer/);
      const s2 = await w.post("/api/connections/anthropic/signin", {});
      const par2 = JSON.parse(net.hits("auth.claude.com", /par/)[1].body);
      await (await fetch(`${w.base}/oauth/anthropic/callback?${new URLSearchParams({ state: par2.state, code: "c2", iss: "https://identity.anthropic.com/users" })}`)).text();
      expect(s2.status).toBe(200);
      const conn = (await w.get("/api/connections")).providers.find((p: any) => p.id === "anthropic").connections[0];
      expect(conn).toMatchObject({ method: "claude_org_link", status: "ready", label: "Link your Claude organization" });
      expect(conn.billing.label).toMatch(/billed to your linked Claude organization/);

      const r = await w.post("/api/runs", { ...runBody("claude-haiku-5-5"), task: "Say hello" });
      const run = (await w.done(r.body.runId))!;
      expect(run.status).toBe("succeeded");
      const m = net.hits("api.anthropic.com", /\/v1\/messages$/)[0];
      expect(m.headers.authorization).toBe("Bearer claude-customer-token");
      expect(m.headers["x-api-key"]).toBeUndefined();
    } finally {
      await w.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 10. Upgrade: existing settings, credentials and runs survive
// ---------------------------------------------------------------------------

describe("upgrade from schema v7", () => {
  it("keeps runs, settings and saved credentials; .env keys appear as connections; legacy runs still use them", async () => {
    const dataDir = tmpDir("hlab-m9-upgrade-");
    const paths = appPaths(dataDir);
    // Build a pre-Milestone-9 database: v8 minus everything M9 added.
    let db = openDb(paths.dbFile);
    process.env.OPENAI_API_KEY = "sk-env-openai-key-777";
    const { runId } = enqueueRun(db, paths, runBody("gpt-6.2-sol"));
    db.exec(`DROP TABLE connections; DROP TABLE app_settings; ALTER TABLE runs DROP COLUMN connection_id; ALTER TABLE runs DROP COLUMN pause_kind; ALTER TABLE runs DROP COLUMN output_dir;`);
    db.pragma("user_version = 7");
    const before = db.prepare(`SELECT task, settings, data_policy, route, model_id FROM runs WHERE id=?`).get(runId);
    db.close();
    // A credential saved earlier must still decrypt after the upgrade.
    new SecretStore(dataDir).set("legacy-secret", { apiKey: "kept-secret-value" });

    const net = new FakeNet();
    let n = 0;
    net.on("api.openai.com", /\/v1\/responses$/, () =>
      json(200, ++n === 1 ? { id: "r1", object: "response", created_at: 0, model: "gpt-6.2-sol", status: "completed", output: [oaiCall("c1", "list_files", { path: "." })], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } : { id: "r2", object: "response", created_at: 0, model: "gpt-6.2-sol", status: "completed", output: [oaiText("Done.")], usage: { input_tokens: 20, output_tokens: 2, total_tokens: 22 } }),
    );
    db = openDb(paths.dbFile);
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION); // migrated through v8 (connections) and every later version
    expect(db.prepare(`SELECT task, settings, data_policy, route, model_id FROM runs WHERE id=?`).get(runId)).toEqual(before);
    expect(getRun(db, runId)!.connection_id).toBeNull();
    const store = new ConnectionStore(db, dataDir);
    expect(store.list("openai")).toEqual([expect.objectContaining({ id: "env:openai", status: "ready", source: "environment" })]);
    expect(new SecretStore(dataDir).get("legacy-secret")).toEqual({ apiKey: "kept-secret-value" });

    // The legacy (pre-M9) queued run still runs on the environment key.
    const worker = startWorker({ db, sandbox: new FakeSandbox(), pollMs: 25, dataDir, providerDeps: { fetchFor: () => net.fetch } });
    try {
      await waitFor(() => ["succeeded", "failed", "paused"].includes(getRun(db, runId)!.status), 20_000, "legacy run");
      expect(getRun(db, runId)!.status).toBe("succeeded");
      expect(net.hits("api.openai.com")[0].headers.authorization).toBe("Bearer sk-env-openai-key-777");
    } finally {
      await worker.stop();
      db.close();
      rmrf(dataDir);
    }
  });
});

// ---------------------------------------------------------------------------
// 11. Credentials stay out of the database, events, Git and responses
// ---------------------------------------------------------------------------

describe("credential protection", () => {
  it("keys are encrypted at rest, never in SQLite, never returned by the API, and the data folder is git-ignored", async () => {
    const w = await world();
    try {
      await w.post("/api/connections/gemini/key", { key: "AIza-secret-gemini-key-42" });
      expect(fs.readFileSync(w.paths.dbFile).includes("AIza-secret-gemini-key-42")).toBe(false);
      const enc = fs.readFileSync(path.join(w.paths.dataDir, "secrets", "credentials.enc"), "utf8");
      expect(enc).not.toContain("AIza-secret-gemini-key-42");
      expect(JSON.stringify(await w.get("/api/connections"))).not.toContain("AIza-secret-gemini-key-42");
      expect(JSON.stringify(await w.get("/api/config"))).not.toContain("AIza-secret-gemini-key-42");
      expect(fs.readFileSync(path.join(__dirname, "..", ".gitignore"), "utf8")).toMatch(/^\.data\/$/m);
    } finally {
      await w.close();
    }
  });
});
