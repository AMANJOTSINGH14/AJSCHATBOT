import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "../config";
import { classifyTask, type Classification } from "./classify";
import type { DataPolicy, LiveProvider } from "./disclosure";
import { modelAvailability, type ModelInfo } from "./models";
import type { RunSettings } from "./policy";
import { estimateCostUsd } from "./types";

// Auto routing, entirely in local code. It NEVER sends the task to a provider
// to decide. Read routeTask() first:
//   1. filter: data policy → API key → tool support → context capacity → budget
//   2. classify the task into a small set of understandable categories
//   3. comparable benchmark results (non-mock, enough samples) → best pass rate
//      otherwise → configured default for the category / global default / fallback order
//   4. explain the decision in plain English

export interface RoutingConfig {
  defaultModel: string;
  categoryDefaults: Record<string, string>;
  fallbackOrder: string[];
  minBenchmarkSamples: number;
  defaultAllowedProviders: LiveProvider[];
  scriptedFallbackModel: string;
}

export function loadRoutingConfig(file = path.join(repoRoot, "config", "routing.json")): RoutingConfig {
  const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  return {
    defaultModel: raw.defaultModel ?? "claude-opus-5-5",
    categoryDefaults: raw.categoryDefaults ?? {},
    fallbackOrder: raw.fallbackOrder ?? [],
    minBenchmarkSamples: raw.minBenchmarkSamples ?? 5,
    defaultAllowedProviders: raw.defaultAllowedProviders ?? ["anthropic", "openai"],
    scriptedFallbackModel: raw.scriptedFallbackModel ?? "mock-explore-v1",
  };
}

/** Aggregated benchmark results for one model on one task category (filled in Milestone 7). */
export interface BenchmarkSummary {
  category: string;
  modelId: string;
  isMock: boolean;
  runs: number;
  passes: number;
}

export interface RouteInput {
  task: string;
  /** "auto" or an exact model ID (manual selection always wins if eligible). */
  selection: string;
  /** Conservative local estimate of the first request (system + task + repo context + tools). */
  estimatedInputTokens: number;
  settings: Pick<RunSettings, "maxCostUsd">;
  policy: DataPolicy;
  catalog: ModelInfo[];
  benchmarks: BenchmarkSummary[];
  config: RoutingConfig;
  env?: NodeJS.ProcessEnv;
  /**
   * Connection-aware availability (Milestone 9): which connection a run of this model would use,
   * and whether the user's billing settings allow it. Without it, availability = environment key.
   */
  connections?: (model: ModelInfo) => { available: boolean; needsConnection: boolean; reason: string; billingBlocked?: string };
}

export interface CandidateCheck {
  modelId: string;
  provider: string;
  eligible: boolean;
  /** Why it was excluded (empty if eligible). */
  excluded: string[];
  firstCallMaxCostUsd: number;
  /** Excluded ONLY because the provider isn't connected yet (a manual choice can wait for a connection). */
  needsConnection?: boolean;
}

export interface RouteDecision {
  mode: "auto" | "manual";
  modelId: string;
  provider: string;
  scripted: boolean;
  classification: Classification;
  basis: "manual" | "benchmark" | "category_default" | "default" | "fallback_order" | "scripted_fallback";
  /** Plain-English explanation shown to the user. */
  explanation: string;
  benchmark?: { passes: number; runs: number; passRate: number };
  candidates: CandidateCheck[];
  estimate: { inputTokens: number; reservedOutputTokens: number; firstCallMaxCostUsd: number; maxCostUsd: number };
  /** Manual choice whose provider isn't connected yet: the run waits, paused, for a connection. */
  needsConnection?: boolean;
}

export class RoutingError extends Error {
  constructor(
    message: string,
    readonly candidates: CandidateCheck[],
  ) {
    super(message);
  }
}

/** Check one model against the run's constraints. Pure, local. */
export function checkCandidate(model: ModelInfo, input: RouteInput): CandidateCheck {
  const excluded: string[] = [];
  if (model.provider !== "mock" && !input.policy.allowedProviders.includes(model.provider)) {
    excluded.push(`data-sharing policy does not allow ${model.provider}`);
  }
  let connectionOnly = false;
  if (input.connections) {
    const c = input.connections(model);
    if (!c.available) {
      excluded.push(c.reason);
      connectionOnly = c.needsConnection;
    } else if (c.billingBlocked) excluded.push(c.billingBlocked);
  } else {
    const avail = modelAvailability(model, input.env);
    if (!avail.available) excluded.push(avail.reason);
  }
  const before = excluded.length;
  if (!model.capabilities.tools) excluded.push("does not support tool calls");
  const needed = input.estimatedInputTokens + model.maxOutputTokens;
  if (needed > model.contextWindow) {
    excluded.push(`needs ~${needed.toLocaleString("en-US")} tokens (input + reserved output) but the limit is ${model.contextWindow.toLocaleString("en-US")}`);
  }
  const firstCallMaxCostUsd = estimateCostUsd({ inputTokens: input.estimatedInputTokens, outputTokens: model.maxOutputTokens }, model.pricing);
  if (firstCallMaxCostUsd > input.settings.maxCostUsd) {
    excluded.push(`a single call could cost up to $${firstCallMaxCostUsd.toFixed(4)}, above the $${input.settings.maxCostUsd} limit`);
  }
  return {
    modelId: model.id,
    provider: model.provider,
    eligible: excluded.length === 0,
    excluded,
    firstCallMaxCostUsd,
    ...(connectionOnly && excluded.length === before ? { needsConnection: true } : {}),
  };
}

export function routeTask(input: RouteInput): RouteDecision {
  const classification = classifyTask(input.task);
  const live = input.catalog.filter((m) => !m.scripted);
  const byId = new Map(input.catalog.map((m) => [m.id, m]));

  const decide = (model: ModelInfo, mode: RouteDecision["mode"], basis: RouteDecision["basis"], explanation: string, candidates: CandidateCheck[], benchmark?: RouteDecision["benchmark"]): RouteDecision => {
    const check = candidates.find((c) => c.modelId === model.id) ?? checkCandidate(model, input);
    return {
      mode,
      modelId: model.id,
      provider: model.provider,
      scripted: model.scripted,
      classification,
      basis,
      explanation,
      benchmark,
      candidates,
      estimate: {
        inputTokens: input.estimatedInputTokens,
        reservedOutputTokens: model.maxOutputTokens,
        firstCallMaxCostUsd: check.firstCallMaxCostUsd,
        maxCostUsd: input.settings.maxCostUsd,
      },
    };
  };

  // ---- Manual selection wins (but is still checked, never silently swapped) ----
  if (input.selection !== "auto") {
    const model = byId.get(input.selection);
    if (!model) throw new RoutingError(`Unknown model "${input.selection}".`, []);
    const check = checkCandidate(model, input);
    if (check.needsConnection) {
      // The user's choice stands: the run is created and waits (paused) until they connect this provider.
      const d = decide(model, "manual", "manual", `You selected ${model.id}. ${trimDot(check.excluded[0])}, so the run will wait, paused with your task kept, until you connect it. Nothing is switched automatically.`, [check]);
      return { ...d, needsConnection: true };
    }
    if (!check.eligible) throw new RoutingError(`${model.id} can't be used for this run: ${check.excluded.map(trimDot).join("; ")}.`, [check]);
    return decide(model, "manual", "manual", `You selected ${model.id}. Manual selection always wins; the same model is used for every step of the run.`, [check]);
  }

  // ---- Auto: 1. filter --------------------------------------------------------
  const candidates = live.map((m) => checkCandidate(m, input));
  const eligible = new Set(candidates.filter((c) => c.eligible).map((c) => c.modelId));
  const catLabel = `"${classification.label}" task${classification.matched.length ? ` (matched: ${classification.matched.join(", ")})` : ""}`;

  if (eligible.size === 0) {
    const fallback = byId.get(input.config.scriptedFallbackModel);
    const why = summarizeExclusions(candidates);
    if (!fallback) throw new RoutingError(`No model is eligible for this run. ${why}`, candidates);
    return decide(
      fallback,
      "auto",
      "scripted_fallback",
      `No live model is eligible (${why || "none configured"}), so Auto picked the SCRIPTED MOCK ${fallback.id}. It is a demonstration, not a real model.`,
      candidates,
    );
  }

  // ---- 2+3. benchmarks for this category (mock scores never count) -------------
  const comparable = input.benchmarks.filter(
    (b) => b.category === classification.category && !b.isMock && eligible.has(b.modelId) && b.runs >= input.config.minBenchmarkSamples,
  );
  if (comparable.length > 0) {
    const ranked = [...comparable].sort((a, b) => b.passes / b.runs - a.passes / a.runs || (byId.get(a.modelId)!.pricing.inputPerMTok - byId.get(b.modelId)!.pricing.inputPerMTok));
    const best = ranked[0];
    const others = ranked.slice(1).map((b) => `${b.modelId} ${b.passes}/${b.runs}`).join(", ");
    return decide(
      byId.get(best.modelId)!,
      "auto",
      "benchmark",
      `This looks like a ${catLabel}. On local benchmarks for this category, ${best.modelId} passed ${best.passes} of ${best.runs} runs (sample size ${best.runs})${others ? `; others: ${others}` : ""}. Highest pass rate among eligible models wins (ties go to the cheaper model).`,
      candidates,
      { passes: best.passes, runs: best.runs, passRate: best.passes / best.runs },
    );
  }

  const totalSamples = input.benchmarks.filter((b) => b.category === classification.category && !b.isMock).reduce((n, b) => n + b.runs, 0);
  const noBench = `No comparable benchmark results for this category yet (${totalSamples} live run(s); at least ${input.config.minBenchmarkSamples} per model needed)`;

  const categoryDefault = input.config.categoryDefaults[classification.category];
  if (categoryDefault && eligible.has(categoryDefault)) {
    return decide(byId.get(categoryDefault)!, "auto", "category_default", `This looks like a ${catLabel}. ${noBench}, so Auto used the configured default for this category: ${categoryDefault}.`, candidates);
  }
  if (eligible.has(input.config.defaultModel)) {
    return decide(byId.get(input.config.defaultModel)!, "auto", "default", `This looks like a ${catLabel}. ${noBench}, so Auto used the configured default model ${input.config.defaultModel} (config/routing.json).`, candidates);
  }
  const defaultCheck = candidates.find((c) => c.modelId === input.config.defaultModel);
  const next = input.config.fallbackOrder.find((id) => eligible.has(id)) ?? [...eligible][0];
  return decide(
    byId.get(next)!,
    "auto",
    "fallback_order",
    `This looks like a ${catLabel}. ${noBench}. The configured default ${input.config.defaultModel} is not eligible (${defaultCheck?.excluded.join("; ") || "not in the catalog"}), so Auto took the next eligible model in the configured fallback order: ${next}.`,
    candidates,
  );
}

const trimDot = (s: string) => s.replace(/\.$/, "");

/** "a, b: reason; c: other reason" — groups models that were excluded for the same reasons. */
export function summarizeExclusions(candidates: CandidateCheck[]): string {
  const groups = new Map<string, string[]>();
  for (const c of candidates.filter((c) => !c.eligible)) {
    const reason = c.excluded.map(trimDot).join("; ");
    groups.set(reason, [...(groups.get(reason) ?? []), c.modelId]);
  }
  return [...groups].map(([reason, ids]) => `${ids.join(", ")}: ${reason}`).join(". ");
}

/** Conservative local token estimate (~3.5 chars/token, rounded up). No provider is contacted. */
export function estimateTokensLocal(...texts: string[]): number {
  return Math.ceil(texts.reduce((n, t) => n + t.length, 0) / 3.5);
}
