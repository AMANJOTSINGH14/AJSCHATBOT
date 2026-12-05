import { execSync } from "node:child_process";
import crypto from "node:crypto";
import { ProviderError } from "../core/types";
import type { LiveProviderId } from "./providers";
import type { ConnectionRecord, ConnectionStore } from "./store";

// Account sign-ins that authorize model inference. Read OAuthFlows.start() and
// .callback() first. Every endpoint and parameter is documented in docs/PROVIDERS.md
// (verified 2026-12-05) with the page it came from.
//
//   chatgpt_plan     OpenAI "Continue with ChatGPT" (open-source/local-app flow):
//                    dynamic registration, 127.0.0.1 loopback, PKCE S256, nonce; ready only
//                    if the granted scopes include chatgpt.tokens.use.direct
//   google_oauth     Gemini API OAuth with the user's own Desktop OAuth client + Cloud
//                    project; ready only after authorized API calls succeed
//   claude_org_link  "Link your Claude organization" (Claude Platform OAuth, beta): PAR +
//                    JWT client assertions from the operator's identity provider; only when
//                    this install is registered (see anthropicLinkConfig)
//
// Tokens go only into the encrypted SecretStore. Nothing here logs a token.

export const OPENAI_AUTH = "https://auth.openai.com/api/accounts/authorize";
export const OPENAI_TOKEN = "https://auth.openai.com/api/accounts/oauth/token";
export const OPENAI_RESOURCE = "https://api.openai.com/v1";
export const OPENAI_PLAN_SCOPE = "chatgpt.tokens.use.direct";
const OPENAI_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

export const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
export const GOOGLE_SCOPES = ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/generative-language.retriever"];
export const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta";
export const CLOUD_BILLING = "https://cloudbilling.googleapis.com/v1";

export const CLAUDE_PAR = "https://auth.claude.com/v1/oauth/par";
export const CLAUDE_AUTHORIZE = "https://auth.claude.com/oauth/authorize";
export const CLAUDE_TOKEN = "https://auth.claude.com/v1/oauth/token";
export const CLAUDE_ISSUER = "https://identity.anthropic.com/users";
export const ANTHROPIC_API = "https://api.anthropic.com";
const CLAUDE_BETA = "user-profiles-billing-2026-10-01";

interface Pending {
  connectionId: string;
  provider: LiveProviderId;
  method: ConnectionRecord["method"];
  verifier: string;
  nonce?: string;
  redirectUri: string;
  runId?: string;
  createdAt: number;
}

export interface OAuthDeps {
  store: ConnectionStore;
  /** Transport for auth + verification calls (tests inject fakes). */
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Free-tier model used to verify a Google connection (countTokens). */
  geminiVerifyModel?: string;
}

export interface CallbackResult {
  connection: ConnectionRecord;
  runId?: string;
}

export class OAuthFlows {
  private readonly pending = new Map<string, Pending>();
  private readonly fetch: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly deps: OAuthDeps) {
    this.fetch = deps.fetch ?? globalThis.fetch;
    this.env = deps.env ?? process.env;
  }

  /** Is this sign-in usable on this install? (undefined = yes; otherwise why not) */
  unavailableReason(provider: LiveProviderId): string | undefined {
    if (provider === "anthropic") {
      const missing = missingLinkConfig(this.env);
      return missing.length
        ? `Not set up on this install. Linking a Claude organization (beta) requires the operator to register a Claude OAuth app with linked billing, an identity provider for client assertions, and an operator service account. Missing: ${missing.join(", ")}. See docs/PROVIDERS.md.`
        : undefined;
    }
    if (provider === "groq") return "Groq documents no third-party sign-in for inference.";
    return undefined;
  }

  /** Start a sign-in. Returns the URL to open in the browser. */
  async start(provider: LiveProviderId, origin: string, opts: { runId?: string; google?: { clientId: string; clientSecret: string; projectId: string } } = {}): Promise<{ url: string; connection: ConnectionRecord }> {
    const { store } = this.deps;
    const state = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());

    if (provider === "openai") {
      const conn = store.beginAccount("openai", "chatgpt_plan");
      // Loopback on 127.0.0.1 (not localhost); only the port may vary between sign-ins.
      const redirectUri = `${origin.replace("localhost", "127.0.0.1")}/oauth/openai/callback`;
      const nonce = b64url(crypto.randomBytes(16));
      const issued = store.setting("openai_client_id");
      const params = new URLSearchParams({
        client_id: issued ?? "dynamic_agent_client",
        ...(issued ? {} : { agent_name_hint: "AJS" }),
        ext_agent_host_id: this.hostId(),
        response_type: "code",
        redirect_uri: redirectUri,
        scope: OPENAI_SCOPES,
        resource: OPENAI_RESOURCE,
        state,
        nonce,
        code_challenge_method: "S256",
        code_challenge: challenge,
      });
      this.pending.set(state, { connectionId: conn.id, provider, method: "chatgpt_plan", verifier, nonce, redirectUri, runId: opts.runId, createdAt: Date.now() });
      return { url: `${OPENAI_AUTH}?${params}`, connection: conn };
    }

    if (provider === "gemini") {
      const g = opts.google;
      if (!g?.clientId || !g.clientSecret || !g.projectId) {
        const conn = store.beginAccount("gemini", "google_oauth");
        store.update(conn.id, {
          status: "unavailable",
          statusDetail: "Needs your Google Cloud project ID and a Desktop OAuth client (client ID + secret) with the Generative Language API enabled. See the setup steps.",
        });
        throw new Error(store.get(conn.id)!.statusDetail);
      }
      const conn = store.beginAccount("gemini", "google_oauth", { clientId: g.clientId }, g.projectId);
      // Desktop client: the "secret" isn't confidential for installed apps, but it is still kept in the secret store.
      store.setSecret(conn.id, { ...(store.secret(conn.id) ?? {}), clientSecret: g.clientSecret });
      const redirectUri = `${origin.replace("localhost", "127.0.0.1")}/oauth/google/callback`;
      const params = new URLSearchParams({
        client_id: g.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: GOOGLE_SCOPES.join(" "),
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
      });
      this.pending.set(state, { connectionId: conn.id, provider, method: "google_oauth", verifier, redirectUri, runId: opts.runId, createdAt: Date.now() });
      return { url: `${GOOGLE_AUTH}?${params}`, connection: conn };
    }

    if (provider === "anthropic") {
      const why = this.unavailableReason("anthropic");
      const conn = store.beginAccount("anthropic", "claude_org_link");
      if (why) {
        store.update(conn.id, { status: "unavailable", statusDetail: why });
        throw new Error(why);
      }
      const cfg = anthropicLinkConfig(this.env)!;
      // 1. A user profile in the operator's organization that represents this customer.
      const profile = (await this.json(`${ANTHROPIC_API}/v1/user_profiles`, {
        method: "POST",
        headers: { authorization: `Bearer ${runCommand(cfg.operatorTokenCommand)}`, "content-type": "application/json", "anthropic-beta": CLAUDE_BETA, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ name: "AJS user", external_user_details: { reference_id: conn.id } }),
      })) as { id: string };
      // 2. Pushed authorization request with a client assertion from the operator's identity provider.
      const par = (await this.json(CLAUDE_PAR, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          response_type: "code",
          client_id: cfg.clientId,
          redirect_uri: cfg.redirectUri,
          scope: "billing:attribution offline_access",
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
          connection_type: "organization_shared",
          connection_auth_target: "platform",
          user_profile_id: profile.id,
          client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: runCommand(cfg.assertionCommand),
        }),
      })) as { request_uri: string };
      store.update(conn.id, { meta: { ...conn.meta, userProfileId: profile.id } });
      this.pending.set(state, { connectionId: conn.id, provider, method: "claude_org_link", verifier, redirectUri: cfg.redirectUri, runId: opts.runId, createdAt: Date.now() });
      return { url: `${CLAUDE_AUTHORIZE}?${new URLSearchParams({ client_id: cfg.clientId, request_uri: par.request_uri })}`, connection: store.get(conn.id)! };
    }
    throw new Error(this.unavailableReason(provider) ?? "No account sign-in for this provider.");
  }

  /** Handle the browser's return from the provider. Never throws for user-visible outcomes: records them on the connection. */
  async callback(provider: LiveProviderId, q: Record<string, string | undefined>): Promise<CallbackResult> {
    const { store } = this.deps;
    const p = q.state ? this.pending.get(q.state) : undefined;
    if (!p || p.provider !== provider || Date.now() - p.createdAt > 15 * 60_000) {
      throw new Error("This sign-in link is unknown or expired (the state did not match). Start the sign-in again from Settings.");
    }
    this.pending.delete(q.state!);
    const set = (patch: Parameters<ConnectionStore["update"]>[1]) => {
      store.update(p.connectionId, patch);
      return { connection: store.get(p.connectionId)!, runId: p.runId };
    };

    if (q.error) {
      if (q.error === "access_denied") return set({ status: "denied", statusDetail: "You declined on the provider's consent screen. Nothing was saved; inference stays disabled." });
      if (/invalid_client|unauthorized_client|redirect_uri_mismatch/.test(q.error)) {
        return set({ status: "unavailable", statusDetail: `The provider rejected this app's registration (${q.error}${q.error_description ? `: ${q.error_description}` : ""}).` });
      }
      return set({ status: "error", statusDetail: `Sign-in failed: ${q.error}${q.error_description ? ` (${q.error_description})` : ""}.` });
    }
    if (!q.code) return set({ status: "error", statusDetail: "The provider returned no authorization code." });

    try {
      if (p.method === "chatgpt_plan") return set(await this.finishOpenAI(p, q));
      if (p.method === "google_oauth") return set(await this.finishGoogle(p, q.code));
      return set(await this.finishClaude(p, q));
    } catch (err) {
      return set({ status: "error", statusDetail: (err as Error).message });
    }
  }

  // ---- OpenAI ----------------------------------------------------------------

  private async finishOpenAI(p: Pending, q: Record<string, string | undefined>) {
    const { store } = this.deps;
    const saved = store.setting("openai_client_id");
    if (saved && q.client_id && q.client_id !== saved) throw new Error("The returned client ID does not match this app's registration; the result was rejected.");
    const clientId = saved ?? q.client_id;
    if (!clientId) throw new Error("OpenAI did not return a client ID for this app's registration.");
    if (!saved) store.setSetting("openai_client_id", clientId);
    const tok = (await this.json(OPENAI_TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code: q.code!, code_verifier: p.verifier, redirect_uri: p.redirectUri, resource: OPENAI_RESOURCE }),
    })) as TokenResponse;
    const claims = decodeJwt(tok.id_token);
    if (p.nonce && claims?.nonce !== undefined && claims.nonce !== p.nonce) throw new Error("The ID token's nonce did not match; the result was rejected.");
    const scopes = (tok.scope ?? q.scope ?? "").split(/[\s+]+/).filter(Boolean);
    const account = typeof claims?.email === "string" ? claims.email : undefined;
    if (!scopes.includes(OPENAI_PLAN_SCOPE)) {
      // Identity-only: signed in, but plan usage was not granted. Keep no inference credential.
      store.setSecret(p.connectionId, {});
      return { status: "identity_only" as const, account, scopes, statusDetail: "Signed in, but plan usage was not approved, so model use stays disabled. Reconnect and allow “use your ChatGPT plan”, or use an API key." };
    }
    store.setSecret(p.connectionId, tokenSecret(tok, clientId));
    const models = await this.openAIModels(tok.access_token);
    return { status: "ready" as const, account, scopes, models, statusDetail: `Ready: ChatGPT plan usage approved. ${models.length} model(s) available to this account.` };
  }

  private async openAIModels(token: string): Promise<string[]> {
    const res = (await this.json(`${OPENAI_RESOURCE}/models`, { headers: { authorization: `Bearer ${token}` } })) as { models?: Array<{ slug: string; visibility?: string }>; data?: Array<{ id: string }> };
    // Documented filter: models[] where visibility == "list", use slug.
    return (res.models ?? []).filter((m) => m.visibility === "list").map((m) => m.slug);
  }

  // ---- Google ----------------------------------------------------------------

  private async finishGoogle(p: Pending, code: string) {
    const { store } = this.deps;
    const conn = store.get(p.connectionId)!;
    const clientSecret = String(store.secret(p.connectionId)?.clientSecret ?? "");
    const tok = (await this.json(GOOGLE_TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: String(conn.meta.clientId), client_secret: clientSecret, redirect_uri: p.redirectUri, code_verifier: p.verifier }),
    })) as TokenResponse;
    const scopes = (tok.scope ?? "").split(" ").filter(Boolean);
    store.setSecret(p.connectionId, { ...tokenSecret(tok), clientSecret });
    const missing = GOOGLE_SCOPES.filter((s) => !scopes.includes(s));
    if (missing.includes(GOOGLE_SCOPES[0])) {
      return { status: "identity_only" as const, scopes, statusDetail: "Google sign-in finished, but the Cloud permission the Gemini API needs was not granted. Reconnect and allow all requested access." };
    }
    return this.verifyGoogle(p.connectionId, tok.access_token, scopes);
  }

  /** Mark ready only after authorized API calls succeed; then check the project's billing. */
  async verifyGoogle(connectionId: string, token: string, scopes?: string[]) {
    const { store } = this.deps;
    const conn = store.get(connectionId)!;
    const headers = { authorization: `Bearer ${token}`, "x-goog-user-project": conn.projectId ?? "", "content-type": "application/json" };
    const model = this.deps.geminiVerifyModel ?? "gemini-3.5-flash-lite";
    await this.json(`${GEMINI_API}/models?pageSize=50`, { headers });
    await this.json(`${GEMINI_API}/models/${model}:countTokens`, { method: "POST", headers, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "ping" }] }] }) });
    let accountTier: ConnectionRecord["accountTier"];
    try {
      const b = (await this.json(`${CLOUD_BILLING}/projects/${encodeURIComponent(conn.projectId ?? "")}/billingInfo`, { headers })) as { billingEnabled?: boolean };
      accountTier = {
        tier: b.billingEnabled ? "paid" : "free",
        checkedBy: "handoff-lab",
        checkedAt: new Date().toISOString(),
        detail: b.billingEnabled ? `Billing is enabled on project ${conn.projectId}: requests use the paid tier.` : `Billing is not enabled on project ${conn.projectId}: requests use the free tier.`,
      };
    } catch (err) {
      accountTier = { tier: "unknown", detail: `Could not read the project's billing status (${(err as Error).message}). Treated as unknown.` };
    }
    return {
      status: "ready" as const,
      scopes,
      accountTier,
      statusDetail: `Ready: the Gemini API accepted this sign-in for project ${conn.projectId} (quota and billing project).`,
    };
  }

  // ---- Anthropic -------------------------------------------------------------

  private async finishClaude(p: Pending, q: Record<string, string | undefined>) {
    if (q.iss !== CLAUDE_ISSUER) throw new Error("The sign-in response came from an unexpected issuer; it was rejected.");
    const cfg = anthropicLinkConfig(this.env)!;
    const tok = (await this.json(CLAUDE_TOKEN, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: q.code,
        code_verifier: p.verifier,
        redirect_uri: p.redirectUri,
        client_id: cfg.clientId,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: runCommand(cfg.assertionCommand),
      }),
    })) as TokenResponse & { connection_id?: string };
    this.deps.store.setSecret(p.connectionId, tokenSecret(tok));
    const conn = this.deps.store.get(p.connectionId)!;
    return {
      status: "ready" as const,
      meta: { ...conn.meta, linkId: tok.connection_id },
      statusDetail: "Ready: your Claude organization is linked. Requests are billed by Anthropic to that organization at its own rates.",
    };
  }

  // ---- shared ----------------------------------------------------------------

  /** A stable, opaque per-install host id (OpenAI ext_agent_host_id). */
  private hostId(): string {
    const { store } = this.deps;
    let id = store.setting("openai_host_id");
    if (!id) {
      id = `urn:uuid:${crypto.randomUUID()}`;
      store.setSetting("openai_host_id", id);
    }
    return id;
  }

  private async json(url: string, init: RequestInit): Promise<unknown> {
    const res = await this.fetch(url, init);
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 300);
      try {
        const j = JSON.parse(text);
        detail = j.error_description ?? j.error?.message ?? j.detail ?? (typeof j.error === "string" ? j.error : detail);
      } catch {
        /* not JSON */
      }
      throw new Error(`${new URL(url).host} returned ${res.status}: ${detail}`);
    }
    return text ? JSON.parse(text) : {};
  }
}

// ---------------------------------------------------------------------------
// Access tokens for inference (worker side): refresh when close to expiry.
// ---------------------------------------------------------------------------

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
}

function tokenSecret(tok: TokenResponse, clientId?: string) {
  return {
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token,
    expiresAt: Date.now() + (tok.expires_in ?? 3600) * 1000,
    ...(clientId ? { clientId } : {}),
  };
}

/**
 * A valid access token for an account connection, refreshing it if it expires within a
 * minute. Refresh failure → the connection is marked expired and an "auth" ProviderError
 * pauses the run (reconnect). Never falls back to another connection.
 */
export async function accessTokenFor(store: ConnectionStore, conn: ConnectionRecord, opts: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const s = store.secret(conn.id) ?? {};
  if (!s.accessToken) throw new ProviderError(`${conn.label} has no usable sign-in. Reconnect it in Settings.`, "auth");
  if (Number(s.expiresAt ?? 0) - Date.now() > 60_000) return String(s.accessToken);
  if (!s.refreshToken) {
    store.update(conn.id, { status: "expired", statusDetail: "The sign-in expired. Reconnect to continue." });
    throw new ProviderError(`${conn.label}: the sign-in expired. Reconnect it to continue.`, "auth");
  }
  const f = opts.fetch ?? globalThis.fetch;
  let url: string;
  let init: RequestInit;
  if (conn.method === "chatgpt_plan") {
    url = OPENAI_TOKEN;
    init = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", client_id: String(s.clientId), refresh_token: String(s.refreshToken), resource: OPENAI_RESOURCE }) };
  } else if (conn.method === "google_oauth") {
    url = GOOGLE_TOKEN;
    init = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", client_id: String(conn.meta.clientId), client_secret: String(s.clientSecret ?? ""), refresh_token: String(s.refreshToken) }) };
  } else {
    const cfg = anthropicLinkConfig(opts.env ?? process.env);
    if (!cfg) throw new ProviderError("Claude organization linking is no longer configured on this install.", "auth");
    url = CLAUDE_TOKEN;
    init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: s.refreshToken, client_id: cfg.clientId, client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: runCommand(cfg.assertionCommand) }),
    };
  }
  const res = await f(url, init);
  const text = await res.text();
  if (!res.ok) {
    // invalid_grant / refresh_token_expired / revoked etc.: the user must reconnect.
    store.update(conn.id, { status: "expired", statusDetail: `The sign-in could not be renewed (${res.status}). Reconnect to continue.` });
    throw new ProviderError(`${conn.label}: the sign-in could not be renewed (${res.status}). Reconnect it to continue.`, "auth", res.status);
  }
  const tok = JSON.parse(text) as TokenResponse;
  // Rotating refresh tokens: replace access token, expiry and refresh token together.
  store.setSecret(conn.id, { ...s, ...tokenSecret(tok, s.clientId ? String(s.clientId) : undefined), refreshToken: tok.refresh_token ?? s.refreshToken });
  return tok.access_token;
}

// ---------------------------------------------------------------------------

export interface AnthropicLinkConfig {
  clientId: string;
  redirectUri: string;
  assertionCommand: string;
  operatorTokenCommand: string;
}

const LINK_VARS = ["ANTHROPIC_LINK_CLIENT_ID", "ANTHROPIC_LINK_REDIRECT_URI", "ANTHROPIC_LINK_ASSERTION_COMMAND", "ANTHROPIC_LINK_OPERATOR_TOKEN_COMMAND"];

function missingLinkConfig(env: NodeJS.ProcessEnv): string[] {
  return LINK_VARS.filter((k) => !env[k]);
}

export function anthropicLinkConfig(env: NodeJS.ProcessEnv): AnthropicLinkConfig | undefined {
  if (missingLinkConfig(env).length) return undefined;
  return {
    clientId: env.ANTHROPIC_LINK_CLIENT_ID!,
    redirectUri: env.ANTHROPIC_LINK_REDIRECT_URI!,
    assertionCommand: env.ANTHROPIC_LINK_ASSERTION_COMMAND!,
    operatorTokenCommand: env.ANTHROPIC_LINK_OPERATOR_TOKEN_COMMAND!,
  };
}

/** Operator-configured commands that print a credential from their identity provider. */
function runCommand(cmd: string): string {
  return execSync(cmd, { encoding: "utf8", timeout: 15_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function b64url(b: Buffer): string {
  return b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Read (not verify) JWT claims, for display and the nonce check only; never for authorization. */
function decodeJwt(jwt?: string): Record<string, unknown> | undefined {
  if (!jwt) return undefined;
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}
