// What each provider supports, in one place. Sources and dates: docs/PROVIDERS.md
// (verified 2026-12-05). Read connectOptions() in store.ts for how these are offered.

export type LiveProviderId = "openai" | "anthropic" | "gemini" | "groq";
export type ConnectionMethod = "api_key" | "chatgpt_plan" | "claude_org_link" | "google_oauth";

export interface AccountOption {
  method: Exclude<ConnectionMethod, "api_key">;
  /** Button label, exactly as the spec/provider names it. */
  label: string;
  /** Who pays when this is used. */
  billing: string;
  /** Preview / beta status shown next to the button. */
  status: string;
}

export interface ProviderInfo {
  id: LiveProviderId;
  name: string;
  keyEnv: string;
  keyUrl: string;
  keyLabel: string;
  /** Official account sign-in that authorizes inference, if any. */
  account?: AccountOption;
  /** Shown when there is no usable account sign-in (and why). */
  accountNote: string;
  docs: string;
}

export const PROVIDERS: Record<LiveProviderId, ProviderInfo> = {
  openai: {
    id: "openai",
    name: "OpenAI",
    keyEnv: "OPENAI_API_KEY",
    keyUrl: "https://platform.openai.com/api-keys",
    keyLabel: "Use an OpenAI API key",
    account: {
      method: "chatgpt_plan",
      label: "Continue with ChatGPT",
      billing: "Uses your ChatGPT plan allowance (Go, Plus, Pro or Business), not OpenAI API billing.",
      status: "OpenAI's documented flow for open-source and locally hosted apps. Verified with a real ChatGPT account (chats and project runs with tool calls).",
    },
    accountNote: "Sign-in alone (identity) does not allow model use; you must also approve plan usage on OpenAI's consent screen.",
    docs: "https://developers.openai.com/siwc/token-sharing-open-source",
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    keyEnv: "ANTHROPIC_API_KEY",
    keyUrl: "https://platform.claude.com/keys/api-keys",
    keyLabel: "Use an Anthropic API key",
    account: {
      method: "claude_org_link",
      label: "Link your Claude organization",
      billing: "Billed by Anthropic to the linked Claude Console organization, at that organization's own rates.",
      status: "Beta (Claude Platform OAuth, linked billing). Only available when this install's operator has registered a Claude OAuth app.",
    },
    accountNote:
      "Signing in with a personal Claude subscription (Free, Pro, Max) is not offered: Anthropic does not permit third-party apps to use Claude.ai login for inference.",
    docs: "https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing",
  },
  gemini: {
    id: "gemini",
    name: "Google Gemini",
    keyEnv: "GEMINI_API_KEY",
    keyUrl: "https://aistudio.google.com/apikey",
    keyLabel: "Use a Gemini API key",
    account: {
      method: "google_oauth",
      label: "Continue with Google",
      billing: "Quota and billing go to the Google Cloud project you name (sent as x-goog-user-project): free tier if that project has no billing, paid tier otherwise.",
      status: "Gemini API OAuth (desktop client). Needs your own Cloud project and OAuth client: see the setup steps. Not yet verified with a real account.",
    },
    accountNote: "Google sign-in needs a Cloud project with the Generative Language API enabled and a Desktop OAuth client.",
    docs: "https://ai.google.dev/gemini-api/docs/oauth",
  },
  groq: {
    id: "groq",
    name: "Groq",
    keyEnv: "GROQ_API_KEY",
    keyUrl: "https://console.groq.com/keys",
    keyLabel: "Open Groq Console to create a key",
    accountNote: "Groq documents no third-party account sign-in for inference; it needs an API key.",
    docs: "https://console.groq.com/docs/openai",
  },
};

export const LIVE_PROVIDER_IDS = Object.keys(PROVIDERS) as LiveProviderId[];
