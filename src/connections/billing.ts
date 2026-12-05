import type { ModelInfo } from "../core/models";
import type { BillingSettings, ConnectionRecord } from "./store";

// What a call costs, in plain words, and whether "Free API usage only" allows it.
//
//   subscription  ChatGPT plan allowance (not API billing). Needs the separate opt-in in free-only mode.
//   free          the model is on the provider's documented free tier AND the account is on
//                 the free tier: checked by AJS (Gemini via Google sign-in: project
//                 billing disabled) or confirmed by you where no check exists (Groq, Gemini key)
//   paid          billed per token to an API account
//   unknown       AJS can't tell (treated like paid in free-only mode)
//   local         scripted mock, no provider at all
// A Google login or a model on a free-tier list does NOT by itself make a request free.

export type BillingBasis = "subscription" | "free" | "paid" | "unknown" | "local";

export interface Billing {
  basis: BillingBasis;
  checkedBy?: "handoff-lab" | "you";
  label: string;
}

export function billingFor(model: ModelInfo, conn: ConnectionRecord | undefined): Billing {
  if (model.provider === "mock") return { basis: "local", label: "Scripted mock: local, $0" };
  if (!conn) return { basis: "unknown", label: "Not connected" };
  if (conn.method === "chatgpt_plan") return { basis: "subscription", label: "Subscription allowance (your ChatGPT plan, not API billing)" };
  if (conn.method === "claude_org_link") return { basis: "paid", label: "Paid API usage, billed to your linked Claude organization" };
  if (model.provider === "openai" || model.provider === "anthropic") return { basis: "paid", label: `Paid API usage (${model.provider === "openai" ? "OpenAI" : "Anthropic"} API key)` };
  // Gemini and Groq: free only when the model has a documented free tier and the account is on it.
  if (!model.freeTier) return { basis: "paid", label: "Paid API usage (this model has no documented free tier)" };
  const t = conn.accountTier;
  if (t.tier === "paid") return { basis: "paid", label: t.checkedBy === "handoff-lab" ? "Paid API usage (billing is enabled on this project)" : "Paid API usage (you said this account is on a paid plan)" };
  if (t.tier === "free") {
    return t.checkedBy === "handoff-lab"
      ? { basis: "free", checkedBy: "handoff-lab", label: "Verified free API tier (checked: billing is not enabled on the project)" }
      : { basis: "free", checkedBy: "you", label: "Free API tier (confirmed by you; AJS can't check this account's plan)" };
  }
  return { basis: "unknown", label: "Unknown: confirm whether this account is on the free tier, or connect in a way AJS can check" };
}

/** Why a billing basis is NOT allowed under the user's settings (undefined = allowed). */
export function billingBlocked(b: Billing, s: BillingSettings): string | undefined {
  if (b.basis === "local") return undefined;
  if (b.basis === "subscription" && s.freeOnly && !s.allowSubscription) return "subscription-backed usage is off (Free API usage only); turn on “Allow my ChatGPT plan” to use it";
  if (!s.freeOnly) return undefined;
  if (b.basis === "paid") return "Free API usage only is on, and this would be paid API usage";
  if (b.basis === "unknown") return "Free API usage only is on, and AJS can't confirm this connection is free";
  return undefined;
}
