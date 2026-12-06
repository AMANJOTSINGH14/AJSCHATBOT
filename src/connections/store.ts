import crypto from "node:crypto";
import type { Db } from "../store/db";
import { PROVIDERS, type ConnectionMethod, type LiveProviderId } from "./providers";
import { SecretStore, type Secret } from "./secretStore";

// Provider connections. Read ConnectionStore first.
//
// A connection is one way to call a provider: an API key, or an account
// sign-in (ChatGPT plan, Claude organization link, Google OAuth). Metadata lives
// in SQLite; credentials live only in the encrypted SecretStore.
// Keys already in the environment (.env) show up as read-only "environment"
// connections, so existing setups keep working after the upgrade.
//
// Defaults are explicit and stable: the user's chosen default wins; otherwise the
// OLDEST ready connection is the default, so adding a key later never changes
// which connection existing setups use. Runs are pinned to one connection.

export type ConnectionStatus =
  | "ready" // can be used for inference
  | "pending" // started but not finished (e.g. Groq console opened, OAuth in progress)
  | "identity_only" // signed in, but inference permission was not granted
  | "denied" // the user declined consent
  | "expired" // tokens expired or revoked: reconnect
  | "error" // the provider rejected a verification call
  | "unavailable"; // this sign-in can't be used here (registration/eligibility not met)

export interface AccountTier {
  tier: "free" | "paid" | "unknown";
  /** "handoff-lab": checked through the provider's API. "you": confirmed by the user. */
  checkedBy?: "handoff-lab" | "you";
  checkedAt?: string;
  detail?: string;
}

export interface ConnectionRecord {
  id: string;
  provider: LiveProviderId;
  method: ConnectionMethod;
  label: string;
  status: ConnectionStatus;
  statusDetail?: string;
  /** Display only (e.g. the signed-in email). Never a credential. */
  account?: string;
  scopes?: string[];
  projectId?: string;
  accountTier: AccountTier;
  /** Models this connection may use, when the provider tells us (ChatGPT plan). */
  models?: string[];
  meta: Record<string, unknown>;
  source: "settings" | "environment";
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  provider: string;
  method: string;
  label: string;
  status: string;
  status_detail: string | null;
  account: string | null;
  scopes: string | null;
  project_id: string | null;
  billing: string | null;
  models: string | null;
  meta: string | null;
  created_at: string;
  updated_at: string;
}

export interface BillingSettings {
  /** Exclude paid and unknown connections. */
  freeOnly: boolean;
  /** Allow ChatGPT-plan (subscription) usage while freeOnly is on. */
  allowSubscription: boolean;
}

const EPOCH = "1970-01-01T00:00:00.000Z";

/** Hosted mode: a person's private workspace database → the operator's (admin's) connection store. */
const operatorStores = new WeakMap<Db, { db: Db; dataDir: string }>();

export class ConnectionStore {
  readonly secrets: SecretStore;
  private readonly db: Db;

  constructor(
    db: Db,
    dataDir: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    // A hosted person's workspace uses the admin's connections (keys stay in the admin's store and are
    // never shown to them); everything else in that workspace (chats, runs) stays in its own database.
    const operator = operatorStores.get(db);
    this.db = operator?.db ?? db;
    this.secrets = new SecretStore(operator?.dataDir ?? dataDir);
  }

  /** Hosted mode: make `workspaceDb` read provider connections from the operator's store. */
  static useOperatorStore(workspaceDb: Db, operator: { db: Db; dataDir: string }): void {
    operatorStores.set(workspaceDb, operator);
  }

  // ---- reading ---------------------------------------------------------------

  list(provider?: LiveProviderId): ConnectionRecord[] {
    const rows = (provider ? this.db.prepare(`SELECT * FROM connections WHERE provider=? ORDER BY created_at`).all(provider) : this.db.prepare(`SELECT * FROM connections ORDER BY created_at`).all()) as Row[];
    return [...this.envConnections(provider), ...rows.map((r) => this.fromRow(r))];
  }

  get(id: string): ConnectionRecord | undefined {
    if (id.startsWith("env:")) return this.envConnections().find((c) => c.id === id);
    const row = this.db.prepare(`SELECT * FROM connections WHERE id=?`).get(id) as Row | undefined;
    return row ? this.fromRow(row) : undefined;
  }

  /** The connection new runs use for this provider (only ready ones qualify). */
  defaultFor(provider: LiveProviderId): ConnectionRecord | undefined {
    const ready = this.list(provider).filter((c) => c.status === "ready");
    const chosen = this.setting(`default_connection:${provider}`);
    return ready.find((c) => c.id === chosen) ?? ready.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))[0];
  }

  /** True when the user explicitly chose the default (vs the oldest-ready rule). */
  hasExplicitDefault(provider: LiveProviderId): boolean {
    return Boolean(this.setting(`default_connection:${provider}`));
  }

  setDefault(provider: LiveProviderId, id: string): void {
    const c = this.get(id);
    if (!c || c.provider !== provider) throw new Error("That connection does not belong to this provider.");
    this.setSetting(`default_connection:${provider}`, id);
  }

  secret(id: string): Secret | undefined {
    if (id.startsWith("env:")) {
      const p = id.slice(4) as LiveProviderId;
      const key = this.env[PROVIDERS[p]?.keyEnv ?? ""];
      return key ? { apiKey: key } : undefined;
    }
    return this.secrets.get(id);
  }

  // ---- writing ---------------------------------------------------------------

  /** Save (or replace) the provider's API key. Never touches account connections. */
  saveKey(provider: LiveProviderId, apiKey: string): ConnectionRecord {
    const key = apiKey.trim();
    if (key.length < 8 || /\s/.test(key)) throw new Error("That doesn't look like an API key.");
    const existing = this.list(provider).find((c) => c.method === "api_key" && c.source === "settings");
    const id = existing?.id ?? newId("key");
    this.secrets.set(id, { apiKey: key });
    if (existing) {
      this.update(id, { status: "ready", statusDetail: "Key saved (replaced). It is checked on the first call.", meta: { ...existing.meta, pendingConsole: undefined } });
    } else {
      // A Groq "console opened" placeholder becomes this key connection.
      const pending = this.list(provider).find((c) => c.method === "api_key" && c.status === "pending");
      if (pending) this.remove(pending.id);
      this.insert({ id, provider, method: "api_key", label: PROVIDERS[provider].keyLabel.replace(/^Open .* to create a key$/, "Groq API key"), status: "ready", statusDetail: "Key saved. It is checked on the first call." });
    }
    return this.get(id)!;
  }

  /** "Open Groq Console": records that the user went to create a key. Stays pending until a key is saved. */
  markKeyPending(provider: LiveProviderId): ConnectionRecord {
    const existing = this.list(provider).find((c) => c.method === "api_key" && c.source === "settings");
    if (existing) return existing;
    const id = newId("key");
    this.insert({ id, provider, method: "api_key", label: `${PROVIDERS[provider].name} API key`, status: "pending", statusDetail: `Waiting for a key: create one at ${PROVIDERS[provider].keyUrl} and paste it here.` });
    return this.get(id)!;
  }

  /** Start (or restart) an account connection; returns its record (status pending). */
  beginAccount(provider: LiveProviderId, method: Exclude<ConnectionMethod, "api_key">, meta: Record<string, unknown> = {}, projectId?: string): ConnectionRecord {
    const existing = this.list(provider).find((c) => c.method === method && c.source === "settings");
    if (existing) {
      this.update(existing.id, { status: "pending", statusDetail: "Waiting for you to finish signing in.", meta: { ...existing.meta, ...meta }, projectId: projectId ?? existing.projectId });
      return this.get(existing.id)!;
    }
    const id = newId(method);
    this.insert({ id, provider, method, label: PROVIDERS[provider].account?.label ?? method, status: "pending", statusDetail: "Waiting for you to finish signing in.", meta, projectId });
    return this.get(id)!;
  }

  update(
    id: string,
    patch: Partial<Pick<ConnectionRecord, "status" | "statusDetail" | "account" | "scopes" | "projectId" | "accountTier" | "models" | "meta" | "label">>,
  ): void {
    if (id.startsWith("env:")) {
      // Environment keys are read-only; only the user's tier confirmation is stored.
      if (patch.accountTier) this.setSetting(`env_tier:${id.slice(4)}`, JSON.stringify(patch.accountTier));
      return;
    }
    const cur = this.get(id);
    if (!cur) throw new Error(`No connection ${id}.`);
    const next = { ...cur, ...patch };
    this.db
      .prepare(
        `UPDATE connections SET label=?, status=?, status_detail=?, account=?, scopes=?, project_id=?, billing=?, models=?, meta=?, updated_at=? WHERE id=?`,
      )
      .run(next.label, next.status, next.statusDetail ?? null, next.account ?? null, next.scopes ? JSON.stringify(next.scopes) : null, next.projectId ?? null, JSON.stringify(next.accountTier), next.models ? JSON.stringify(next.models) : null, JSON.stringify(next.meta ?? {}), new Date().toISOString(), id);
  }

  setSecret(id: string, value: Secret): void {
    this.secrets.set(id, value);
  }

  remove(id: string): void {
    if (id.startsWith("env:")) throw new Error("This key comes from the environment (.env); remove it there.");
    const c = this.get(id);
    this.db.prepare(`DELETE FROM connections WHERE id=?`).run(id);
    this.secrets.delete(id);
    if (c && this.setting(`default_connection:${c.provider}`) === id) this.db.prepare(`DELETE FROM app_settings WHERE key=?`).run(`default_connection:${c.provider}`);
  }

  /** The user's statement about which tier/plan an API-key account is on (no provider API exists to check it). */
  confirmTier(id: string, tier: "free" | "paid"): void {
    this.update(id, { accountTier: { tier, checkedBy: "you", checkedAt: new Date().toISOString(), detail: tier === "free" ? "You confirmed this account is on the free tier/plan." : "You said this account is on a paid tier/plan." } });
  }

  // ---- app-wide settings -----------------------------------------------------

  billingSettings(): BillingSettings {
    return { freeOnly: this.setting("free_only") === "1", allowSubscription: this.setting("allow_subscription") === "1" };
  }

  setBillingSettings(s: Partial<BillingSettings>): BillingSettings {
    if (s.freeOnly !== undefined) this.setSetting("free_only", s.freeOnly ? "1" : "0");
    if (s.allowSubscription !== undefined) this.setSetting("allow_subscription", s.allowSubscription ? "1" : "0");
    return this.billingSettings();
  }

  setting(key: string): string | undefined {
    return (this.db.prepare(`SELECT value FROM app_settings WHERE key=?`).get(key) as { value: string } | undefined)?.value;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value);
  }

  // ---- internals -------------------------------------------------------------

  private envConnections(provider?: LiveProviderId): ConnectionRecord[] {
    return (Object.keys(PROVIDERS) as LiveProviderId[])
      .filter((p) => (!provider || p === provider) && Boolean(this.env[PROVIDERS[p].keyEnv]))
      .map((p) => {
        const tier = this.setting(`env_tier:${p}`);
        return {
          id: `env:${p}`,
          provider: p,
          method: "api_key" as const,
          label: `${PROVIDERS[p].keyEnv} (from .env)`,
          status: "ready" as const,
          statusDetail: "Read from the backend environment. Remove it from .env to disconnect.",
          accountTier: tier ? (JSON.parse(tier) as AccountTier) : { tier: "unknown" as const },
          meta: {},
          source: "environment" as const,
          createdAt: EPOCH,
          updatedAt: EPOCH,
        };
      });
  }

  private insert(r: { id: string; provider: LiveProviderId; method: ConnectionMethod; label: string; status: ConnectionStatus; statusDetail?: string; meta?: Record<string, unknown>; projectId?: string }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO connections (id, provider, method, label, status, status_detail, project_id, billing, meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.id, r.provider, r.method, r.label, r.status, r.statusDetail ?? null, r.projectId ?? null, JSON.stringify({ tier: "unknown" }), JSON.stringify(r.meta ?? {}), now, now);
  }

  private fromRow(r: Row): ConnectionRecord {
    return {
      id: r.id,
      provider: r.provider as LiveProviderId,
      method: r.method as ConnectionMethod,
      label: r.label,
      status: r.status as ConnectionStatus,
      statusDetail: r.status_detail ?? undefined,
      account: r.account ?? undefined,
      scopes: r.scopes ? JSON.parse(r.scopes) : undefined,
      projectId: r.project_id ?? undefined,
      accountTier: r.billing ? JSON.parse(r.billing) : { tier: "unknown" },
      models: r.models ? JSON.parse(r.models) : undefined,
      meta: r.meta ? JSON.parse(r.meta) : {},
      source: "settings",
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
}

function newId(kind: string): string {
  return `conn_${kind}_${crypto.randomBytes(5).toString("hex")}`;
}
