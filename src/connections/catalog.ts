import { findModel, modelCatalog, type ModelInfo } from "../core/models";
import { billingBlocked, billingFor, type Billing } from "./billing";
import { PROVIDERS, type LiveProviderId } from "./providers";
import type { ConnectionRecord, ConnectionStore } from "./store";

// The model catalog as this install sees it: configured models plus models a
// ChatGPT plan connection reports (they come from the user's account, not config).
// And, per model, which connection a new run would use and what it would cost.

export function planModel(slug: string): ModelInfo {
  return {
    id: slug,
    provider: "openai",
    label: `${slug} (ChatGPT plan)`,
    description: "Available through your ChatGPT plan (Continue with ChatGPT). Uses your plan allowance, not API billing.",
    pricing: { inputPerMTok: 0, outputPerMTok: 0 },
    contextWindow: 272_000,
    maxOutputTokens: 16_000,
    capabilities: { tools: true, reasoning: true },
    options: {},
    priceSource: "ChatGPT plan allowance (no per-token price)",
    scripted: false,
    verification: "contract-tested",
    teamCapable: true,
    developer: "OpenAI",
    host: "OpenAI",
    card: planCard(slug),
  };
}

/** Plan models come from the account, not config: their tier is a guess from the name (labelled so). */
export function planCard(slug: string): NonNullable<ModelInfo["card"]> {
  const s = slug.toLowerCase();
  const tier = /astra|pro\b|-max/.test(s) ? "heavy" : /mini|nano|luna|lite/.test(s) ? "light" : "standard";
  return {
    tier,
    strengths: "Reported by your ChatGPT plan; uses your plan allowance instead of per-token billing.",
    whenToUse: tier === "heavy" ? "Hard or long coding work." : tier === "light" ? "Quick questions and small edits." : "Normal coding and explanations.",
    note: `Tier guessed from the model name "${slug}" (no card in config/models.json).`,
  };
}

export function catalogWith(store: ConnectionStore): ModelInfo[] {
  const base = modelCatalog();
  const ids = new Set(base.map((m) => m.id));
  const extra = store
    .list("openai")
    .filter((c) => c.method === "chatgpt_plan" && c.status === "ready")
    .flatMap((c) => c.models ?? [])
    .filter((slug, i, all) => !ids.has(slug) && all.indexOf(slug) === i)
    .map(planModel);
  return [...base, ...extra];
}

export function findModelWith(store: ConnectionStore, id: string): ModelInfo | undefined {
  return findModel(id) ?? catalogWith(store).find((m) => m.id === id);
}

export interface ModelConnection {
  available: boolean;
  /** True when the only problem is that the provider isn't connected yet. */
  needsConnection: boolean;
  reason: string;
  connection?: Pick<ConnectionRecord, "id" | "label" | "method" | "status">;
  billing: Billing;
  /** Set when the user's billing settings exclude this (e.g. Free API usage only). */
  billingBlocked?: string;
}

/**
 * Which connection a run of this model would use (the provider's default, or the one
 * given), whether it can be used, and the billing basis. Plan-only models need the ChatGPT
 * connection; ChatGPT-plan connections can only run the models the plan reports.
 */
export function connectionForModel(store: ConnectionStore, model: ModelInfo, connectionId?: string): ModelConnection {
  if (model.provider === "mock") return { available: true, needsConnection: false, reason: "Local scripted mock (no network, $0).", billing: billingFor(model, undefined) };
  const provider = model.provider as LiveProviderId;
  const p = PROVIDERS[provider];
  const all = store.list(provider);
  const usable = (c: ConnectionRecord) => c.status === "ready" && (c.method !== "chatgpt_plan" || (c.models ?? []).includes(model.id));
  let conn: ConnectionRecord | undefined;
  if (connectionId) conn = all.find((c) => c.id === connectionId);
  else {
    const def = store.defaultFor(provider);
    conn = def && usable(def) ? def : all.find(usable);
  }
  if (!conn || !usable(conn)) {
    const plan = all.find((c) => c.method === "chatgpt_plan");
    const reason = conn
      ? `${conn.label} is ${conn.status}${conn.statusDetail ? ` (${conn.statusDetail})` : ""}`
      : plan?.status === "ready" && !findModel(model.id)
        ? `${model.id} is not available to your ChatGPT plan`
        : `${p.name} is not connected (no ${p.keyEnv} and no account connection)`;
    return { available: false, needsConnection: true, reason, connection: conn && pick(conn), billing: billingFor(model, undefined) };
  }
  const billing = billingFor(model, conn);
  return { available: true, needsConnection: false, reason: `Uses ${conn.label}.`, connection: pick(conn), billing, billingBlocked: billingBlocked(billing, store.billingSettings()) };
}

function pick(c: ConnectionRecord) {
  return { id: c.id, label: c.label, method: c.method, status: c.status };
}
