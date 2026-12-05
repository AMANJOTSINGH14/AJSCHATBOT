import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "./config";

// Minimal .env loader (Node 18 has no --env-file). Never overrides variables
// that are already set. Credentials stay in this backend process.

export function loadDotEnv(file = path.join(repoRoot, ".env")): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    const [, key, rawValue] = m;
    const value = rawValue.replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[key] === undefined && value !== "") process.env[key] = value;
  }
}

/** Names of credential env vars. Their VALUES must never leave the backend. */
export const CREDENTIAL_ENV_VARS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "GROQ_API_KEY"];

export function credentialValues(): string[] {
  return CREDENTIAL_ENV_VARS.map((k) => process.env[k]).filter((v): v is string => typeof v === "string" && v.length >= 8);
}
