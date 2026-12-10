import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "../config";
import { ScriptedMockProvider, type MockScript } from "./providers/mock";
import { approvalScenario, chatScenario, docsScenario, exploreScenario, fixTestsScenario, paymentScenario, slowScenario, teamScenario, editorScenario, editorScenarioFor } from "./providers/mockScenarios";
import type { ModelProvider, Pricing } from "./types";

// Model catalog: scripted mocks (built in) + live models (config/models.json).

export type ProviderName = "mock" | "openai" | "anthropic" | "gemini" | "groq";

/**
 * scripted:        deterministic mock, not a real model
 * contract-tested: adapter verified against the SDK with recorded/fake HTTP, no live call
 * live-verified:   a live API call succeeded (set only after actually running `npm run test:live`)
 */
export type Verification = "scripted" | "contract-tested" | "live-verified";

export interface ModelInfo {
  id: string;
  provider: ProviderName;
  label: string;
  description: string;
  pricing: Pricing;
  contextWindow: number;
  contextNote?: string;
  maxOutputTokens: number;
  capabilities: { tools: boolean; reasoning: boolean };
  options: { effort?: string };
  priceSource: string;
  scripted: boolean;
  verification: Verification;
  /** Can play the orchestrator's roles (planner, coder, test writer, reviewer, repair). */
  teamCapable: boolean;
  /** Who made the model and who serves it (shown in the UI, e.g. OpenAI / Groq). */
  developer?: string;
  host?: string;
  /** Present when the provider documents a free inference tier for this model (source + date). */
  freeTier?: { source: string; checked: string; note?: string };
  /** Only for scripted mocks. Live providers are built by providers/factory.ts. */
  createMock?: () => ModelProvider;
  /** Model card (Milestone 15): routing tier, what it is good at, and its same-tier failover model. */
  card?: ModelCard;
  /** Where the cache prices come from (shown on the model card). */
  cacheSource?: string;
}

export type Tier = "light" | "standard" | "heavy";
export const TIERS: Tier[] = ["light", "standard", "heavy"];

export interface ModelCard {
  tier: Tier;
  strengths: string;
  whenToUse: string;
  /** Same-tier model used for automatic failover (Auto runs only, when allowed). */
  failoverTo?: string;
  /** Who wrote this card / how sure it is. */
  note?: string;
}

const FREE: Pricing = { inputPerMTok: 0, outputPerMTok: 0 };

function mockDelay(defaultMs: number): number {
  const env = process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  return env !== undefined && env !== "" ? Number(env) : defaultMs;
}

function mock(id: string, label: string, description: string, script: MockScript, delayMs: number, teamCapable = false): ModelInfo {
  return {
    id,
    provider: "mock",
    label,
    description,
    pricing: FREE,
    contextWindow: 200_000,
    maxOutputTokens: 4_000,
    capabilities: { tools: true, reasoning: false },
    options: {},
    priceSource: "local scripted mock, $0",
    scripted: true,
    verification: "scripted",
    teamCapable,
    createMock: () => new ScriptedMockProvider(script, id, mockDelay(delayMs)),
  };
}

export const MOCK_MODELS: ModelInfo[] = [
  mock("mock-explore-v1", "Mock · explore & write notes", "Lists files, reads one, writes NOTES.md. Works on any folder, including empty.", exploreScenario, 300),
  mock("mock-fix-tests-v1", "Mock · fix failing test (sandbox)", "Runs npm test in Docker, patches the bug, re-runs tests. Use with buggy-calculator.", fixTestsScenario, 300),
  mock("mock-approval-v1", "Mock · actions needing approval", "Edits greet.js, then tries a CI file and an unapproved command. Use with hello-service.", approvalScenario, 300),
  mock("mock-slow-v1", "Mock · slow 8-step run (try restart)", "Takes ~15s. Close the browser or restart the worker mid-run.", slowScenario, 1800),
  mock(
    "mock-team-v1",
    "Mock · team (planner, coder ∥ tests, reviewer, repair)",
    "Plays every role for the inventory-service sample. Its coder makes a deliberate off-by-one and its reviewer wrongly approves, so you can watch the checks catch it and the repair round fix it.",
    teamScenario,
    250,
    true,
  ),
  mock(
    "mock-payment-careful-v1",
    "Mock · payment fix, follows pinned rules",
    "For payment-alerts with 'Do not edit legacy/.' Obeys any rule it can see in its context. Set a small context budget (e.g. 2800, as in the 2-minute demo) to force a context rollover mid-run.",
    paymentScenario(true),
    300,
  ),
  mock(
    "mock-payment-careless-v1",
    "Mock · payment fix, tries to edit legacy/",
    "For payment-alerts with 'Do not edit legacy/.' Deliberately attempts the prohibited edit so you can watch the harness block and record it. Pair with a small context budget (e.g. 2800).",
    paymentScenario(false),
    300,
  ),
  mock("mock-editor-v1", "Mock · VS Code edits (named files)", "For the VS Code extension: edits the files named in your message, 'create x.txt' creates one, 'binary' adds a binary file, 'test' runs npm test.", editorScenario, 300),
  mock("mock-editor-slow-v1", "Mock · VS Code edits, slowly", "Same as the VS Code edits mock, but waits ~2 s per step so you can edit the same file while it works.", editorScenario, 2000),
  mock("mock-editor-alt-v1", "Mock · VS Code edits, another model", "Same as the VS Code edits mock, but marks its edits with its own name, so “Try with…” shows a second, different version.", editorScenarioFor("mock-editor-alt-v1"), 300),
  mock(
    "mock-docs-v1",
    "Mock · look up the reference docs (MCP)",
    "Uses the read-only docs server when 'Allow the read-only docs server (MCP)' is ticked, and writes DOCS_NOTES.md. Without it, says the docs were not available.",
    docsScenario,
    300,
  ),
  mock("mock-chat-v1", "Mock · demo chat (no API key)", "For “Just chat” when no provider is connected: replies that it is a scripted demo and echoes your message. Connect a real model in Settings → Connections & billing.", chatScenario, 200),
];

interface ConfigModel {
  id: string;
  provider: "openai" | "anthropic" | "gemini" | "groq";
  label: string;
  contextWindow: number;
  contextNote?: string;
  maxOutputTokens: number;
  pricing: Pricing;
  capabilities: { tools: boolean; reasoning: boolean };
  options?: { effort?: string };
  priceSource: string;
  liveVerified?: string;
  developer?: string;
  host?: string;
  freeTier?: { source: string; checked: string; note?: string };
  card?: ModelCard;
  cacheSource?: string;
}

export function loadLiveModels(file = path.join(repoRoot, "config", "models.json")): ModelInfo[] {
  if (!fs.existsSync(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { models: ConfigModel[] };
  return parsed.models.map((m) => {
    if (!["openai", "anthropic", "gemini", "groq"].includes(m.provider)) throw new Error(`config/models.json: unknown provider for ${m.id}`);
    return {
      id: m.id,
      provider: m.provider,
      label: m.label,
      description: `${API_LABEL[m.provider]} · ${m.freeTier ? "documented free tier; paid tier " : ""}${m.pricing.inputPerMTok}/${m.pricing.outputPerMTok} per 1M tokens${m.developer && m.host && m.developer !== m.host ? ` · made by ${m.developer}, hosted by ${m.host}` : ""}`,
      pricing: m.pricing,
      contextWindow: m.contextWindow,
      contextNote: m.contextNote,
      maxOutputTokens: m.maxOutputTokens,
      capabilities: m.capabilities,
      options: m.options ?? {},
      priceSource: m.priceSource,
      scripted: false,
      verification: m.liveVerified ? "live-verified" : "contract-tested",
      teamCapable: true,
      developer: m.developer,
      host: m.host,
      freeTier: m.freeTier,
      card: m.card,
      cacheSource: m.cacheSource,
    };
  });
}

const API_LABEL: Record<ConfigModel["provider"], string> = {
  openai: "OpenAI Responses API",
  anthropic: "Anthropic Messages API",
  gemini: "Gemini API (generateContent)",
  groq: "Groq (OpenAI-compatible chat completions)",
};

let cached: ModelInfo[] | undefined;
export function modelCatalog(): ModelInfo[] {
  cached ??= [...MOCK_MODELS, ...loadLiveModels()];
  return cached;
}

export function findModel(id: string): ModelInfo | undefined {
  return modelCatalog().find((m) => m.id === id);
}

export const API_KEY_ENV: Record<Exclude<ProviderName, "mock">, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
};

/** Can this model be called from this backend right now? (Never exposes the key itself.) */
export function modelAvailability(model: ModelInfo, env: NodeJS.ProcessEnv = process.env): { available: boolean; reason: string } {
  if (model.provider === "mock") return { available: true, reason: "Local scripted mock (no network, $0)." };
  const key = API_KEY_ENV[model.provider];
  if (!env[key]) return { available: false, reason: `${key} is not set in the backend environment (.env).` };
  return { available: true, reason: `${key} is configured on the backend.` };
}
