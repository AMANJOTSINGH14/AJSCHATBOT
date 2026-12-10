import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "../config";
import { classifyTask, type Classification } from "./classify";
import { loadDifficultyConfig, scoreDifficulty, tierAt, tierIndex, type DifficultyConfig, type DifficultyInput, type DifficultyResult } from "./difficulty";
import type { DataPolicy, LiveProvider } from "./disclosure";
import { modelAvailability, TIERS, type ModelInfo, type Tier } from "./models";
import type { RunSettings } from "./policy";
import { estimateCostUsd } from "./types";

// Auto routing, entirely in local code. It NEVER sends the task to a provider
// to decide. Read routeTask() first:
//   1. filter: data policy → API key → tool support → context capacity → budget
//   2. classify the task into a small set of understandable categories
//   3. comparable benchmark results (non-mock, enough samples) → best pass rate
//      otherwise → configured default for the category / global default / fallback order
//   4. explain the decision in plain English

export type Preference = "economy" | "balanced" | "best";
export const PREFERENCES: Preference[] = ["economy", "balanced", "best"];

export interface RoutingConfig {
  defaultModel: string;
  categoryDefaults: Record<string, string>;
  fallbackOrder: string[];
  minBenchmarkSamples: number;
  defaultAllowedProviders: LiveProvider[];
  scriptedFallbackModel: string;
  // ---- Milestone 15 -------------------------------------------------------------
  /** Difficulty tiers + cheapest-for-you selection. false = the earlier category/default routing. */
  tiered: boolean;
  preference: Preference;
  difficulty: DifficultyConfig;
  /** A benchmark result within this many points of the best pass rate counts as "as good" (cheaper wins). */
  benchmarkTolerance: number;
  /** Output tokens assumed for the "typical call" cost used to rank models. */
  typicalOutputTokens: number;
  stickiness: { stepDownAfterIdleMs: number };
  tieBreaker: { enabled: boolean; models: string[]; provisionalTier: Tier; maxInputChars: number; maxOutputTokens: number };
  failover: { enabled: boolean; maxPerRun: number; callTimeoutMs: number; reasoningCallTimeoutMs: number; breaker: { failures: number; openMs: number } };
  escalation: { autoRetryOnce: boolean; maxExtraUsd: number };
}

export function loadRoutingConfig(file = path.join(repoRoot, "config", "routing.json")): RoutingConfig {
  const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const tb = raw.tieBreaker ?? {};
  const fo = raw.failover ?? {};
  const es = raw.escalation ?? {};
  return {
    defaultModel: raw.defaultModel ?? "claude-opus-5-5",
    categoryDefaults: raw.categoryDefaults ?? {},
    fallbackOrder: raw.fallbackOrder ?? [],
    minBenchmarkSamples: raw.minBenchmarkSamples ?? 5,
    defaultAllowedProviders: raw.defaultAllowedProviders ?? ["anthropic", "openai"],
    scriptedFallbackModel: raw.scriptedFallbackModel ?? "mock-explore-v1",
    tiered: raw.tiered ?? false,
    preference: PREFERENCES.includes(raw.preference) ? raw.preference : "balanced",
    difficulty: loadDifficultyConfig(raw.difficulty),
    benchmarkTolerance: raw.benchmarkTolerance ?? 0.05,
    typicalOutputTokens: raw.typicalOutputTokens ?? 1000,
    stickiness: { stepDownAfterIdleMs: raw.stickiness?.stepDownAfterIdleMs ?? 300_000 },
    tieBreaker: {
      enabled: tb.enabled ?? false,
      models: tb.models ?? [],
      provisionalTier: TIERS.includes(tb.provisionalTier) ? tb.provisionalTier : "standard",
      maxInputChars: tb.maxInputChars ?? 2000,
      maxOutputTokens: tb.maxOutputTokens ?? 16,
    },
    failover: {
      enabled: fo.enabled ?? false,
      maxPerRun: fo.maxPerRun ?? 2,
      callTimeoutMs: fo.callTimeoutMs ?? 120_000,
      reasoningCallTimeoutMs: fo.reasoningCallTimeoutMs ?? 300_000,
      breaker: { failures: fo.breaker?.failures ?? 3, openMs: fo.breaker?.openMs ?? 60_000 },
    },
    escalation: { autoRetryOnce: es.autoRetryOnce ?? false, maxExtraUsd: es.maxExtraUsd ?? 0.5 },
  };
}

/** Per-install choices from Settings → Models & routing (stored in app_settings). */
export interface RoutingPrefs {
  preference?: Preference;
  tieBreaker?: boolean;
  failover?: boolean;
  autoRetryOnce?: boolean;
  maxExtraUsd?: number;
}

export function withPrefs(config: RoutingConfig, prefs: RoutingPrefs | undefined): RoutingConfig {
  if (!prefs) return config;
  return {
    ...config,
    preference: prefs.preference && PREFERENCES.includes(prefs.preference) ? prefs.preference : config.preference,
    tieBreaker: { ...config.tieBreaker, enabled: prefs.tieBreaker ?? config.tieBreaker.enabled },
    failover: { ...config.failover, enabled: prefs.failover ?? config.failover.enabled },
    escalation: {
      autoRetryOnce: prefs.autoRetryOnce ?? config.escalation.autoRetryOnce,
      maxExtraUsd: typeof prefs.maxExtraUsd === "number" && prefs.maxExtraUsd >= 0 ? prefs.maxExtraUsd : config.escalation.maxExtraUsd,
    },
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
  connections?: (model: ModelInfo) => { available: boolean; needsConnection: boolean; reason: string; billingBlocked?: string; billing?: { basis: string; label?: string } };
  // ---- Milestone 15 (tiered Auto; all optional) ----------------------------------
  /** Signals for the difficulty score. Present (and config.tiered) → tiered Auto. */
  difficulty?: Omit<DifficultyInput, "message">;
  /** A chat already on Auto: the model it is on, its tier and how long the chat has been idle. */
  sticky?: { modelId: string; tier: Tier; idleMs: number };
  /** The tie-breaker's answer for this message (set by the worker). */
  forcedTier?: { tier: Tier; by: string };
  /** Circuit breaker: Auto skips a model whose recent calls kept failing. */
  health?: (modelId: string) => { open: boolean; reason: string } | undefined;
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
  basis: "manual" | "benchmark" | "category_default" | "default" | "fallback_order" | "scripted_fallback" | "tier" | "sticky" | "escalation";
  /** Plain-English explanation shown to the user. */
  explanation: string;
  // ---- Milestone 15 (tiered Auto) ----------------------------------------------------
  /** The tier the decision is for (after preference / tie-breaker / stickiness). */
  tier?: Tier;
  difficulty?: Pick<DifficultyResult, "tier" | "score" | "signals" | "intent" | "unsure" | "workType">;
  preference?: Preference;
  /** Chat on Auto: did it stay on its model, move up or move down, and why. */
  sticky?: { from: string; fromTier: Tier; action: "stayed" | "moved_up" | "moved_down" | "replaced"; reason: string };
  /** The rules couldn't tell: "pending" until the worker's small-model call answers. */
  tieBreak?: { state: "pending" | "done" | "skipped"; provisionalTier?: Tier; tier?: Tier; modelId?: string; note?: string };
  /** What a typical call costs YOU on this model (free tier / plan = $0) and on the old fixed default. */
  typicalCallUsd?: number;
  comparedToDefault?: { modelId: string; typicalCallUsd: number };
  /** How the cost to you was judged (free tier, plan allowance, per-token price). */
  billingBasis?: string;
  /** The signals Auto used (kept so the worker can re-route after the tie-breaker answers). */
  routeInputs?: { difficulty: Omit<DifficultyInput, "message">; estimatedInputTokens: number };
  /** Automatic failovers of this run (Auto only): from → to, and why. */
  failovers?: { from: string; to: string; reason: string; at: string }[];
  /** This turn retries an earlier turn on a stronger model. */
  escalatedFrom?: { runId: string; modelId: string; auto: boolean };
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
  // Circuit breaker (Milestone 15): Auto skips a model whose recent calls kept failing, for a short while.
  if (input.health) {
    for (const c of candidates) {
      const h = input.health(c.modelId);
      if (h?.open && c.eligible) {
        c.eligible = false;
        c.excluded.push(h.reason);
      }
    }
  }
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

  if (input.config.tiered && input.difficulty) return routeTiered(input, candidates, eligible, byId, decide, classification);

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

// ---------------------------------------------------------------------------------
// Milestone 15: tiered Auto. Read top to bottom:
//   difficulty score → (tie-breaker answer) → preference → benchmarks → chat stickiness
//   → cheapest eligible model of the tier for YOU (free tier / plan allowance = $0).
// ---------------------------------------------------------------------------------

type Decide = (model: ModelInfo, mode: RouteDecision["mode"], basis: RouteDecision["basis"], explanation: string, candidates: CandidateCheck[], benchmark?: RouteDecision["benchmark"]) => RouteDecision;

const TIER_LABEL: Record<Tier, string> = { light: "light", standard: "standard", heavy: "heavy" };
const PREF_LABEL: Record<Preference, string> = { economy: "Economy", balanced: "Balanced", best: "Best quality" };
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const usd = (n: number) => (n === 0 ? "$0" : n < 0.0001 ? "<$0.0001" : `$${n.toFixed(4)}`);

/** Preference shifts the tier by one step; an explicit "think hard" / "quick answer" always wins. */
export function applyPreference(base: Tier, preference: Preference, d: Pick<DifficultyResult, "intent">, chatOnly: boolean): Tier {
  if (d.intent) return base;
  if (preference === "economy") return tierAt(tierIndex(base) - 1);
  // Best quality moves coding/complex work up, but keeps simple chat messages fast.
  if (preference === "best" && !(chatOnly && base === "light")) return tierAt(tierIndex(base) + 1);
  return base;
}

/** What one typical call costs YOU: free-tier, plan-allowance and local models count as $0. */
export function typicalCallCost(model: ModelInfo, input: Pick<RouteInput, "estimatedInputTokens" | "connections" | "config">): { usd: number; basis: string } {
  const billing = input.connections?.(model).billing;
  const basis = billing?.basis ?? (model.provider === "mock" ? "local" : "paid");
  if (basis === "free" || basis === "subscription" || basis === "local") return { usd: 0, basis: billing?.label ?? basis };
  const usd = (input.estimatedInputTokens * model.pricing.inputPerMTok + input.config.typicalOutputTokens * model.pricing.outputPerMTok) / 1_000_000;
  return { usd, basis: billing?.label ?? "per-token price" };
}

export function tierOf(model: ModelInfo | undefined): Tier | undefined {
  return model?.card?.tier;
}

function routeTiered(
  input: RouteInput,
  candidates: CandidateCheck[],
  eligible: Set<string>,
  byId: Map<string, ModelInfo>,
  decide: Decide,
  classification: Classification,
): RouteDecision {
  const cfg = input.config;
  const signalsIn = input.difficulty!;
  const d = scoreDifficulty({ ...signalsIn, message: input.task }, cfg.difficulty);
  const preference = cfg.preference;

  // ---- tier from the score, the tie-breaker, or (if unsure) provisional ------------
  let base: Tier = d.tier;
  let tieBreak: RouteDecision["tieBreak"];
  if (input.forcedTier) {
    base = d.intent ?? input.forcedTier.tier;
    tieBreak = { state: "done", tier: input.forcedTier.tier, modelId: input.forcedTier.by };
  } else if (d.unsure && cfg.tieBreaker.enabled) {
    base = cfg.tieBreaker.provisionalTier;
    tieBreak = { state: "pending", provisionalTier: base };
  }
  const target = applyPreference(base, preference, d, signalsIn.chatOnly);

  const cost = new Map<string, { usd: number; basis: string }>();
  const costOf = (m: ModelInfo) => {
    if (!cost.has(m.id)) cost.set(m.id, typicalCallCost(m, input));
    return cost.get(m.id)!;
  };
  // Cheapest for you first; equal cost → higher list price (usually the more capable model) → id.
  const rank = (a: ModelInfo, b: ModelInfo) =>
    costOf(a).usd - costOf(b).usd ||
    (b.pricing.inputPerMTok + b.pricing.outputPerMTok) - (a.pricing.inputPerMTok + a.pricing.outputPerMTok) ||
    a.id.localeCompare(b.id);

  // ---- explanation pieces --------------------------------------------------------
  const scoreText = `${TIER_LABEL[d.tier]} by the rules (score ${d.score}${d.signals.length ? `: ${d.signals.map((s) => (s.points ? `${s.label} ${signed(s.points)}` : s.label)).join(", ")}` : ": no signals"})`;
  const parts: string[] = [`This looks like ${d.workType}: ${scoreText}.`];
  if (d.intent && d.signals.some((s) => s.id === "quick_fix")) parts.push(`It is a quick fix of one reported problem (Fix with Runback), so it is ${TIER_LABEL[d.tier]}.`);
  else if (d.intent) parts.push(`You asked for ${d.intent === "heavy" ? "depth" : "a quick answer"}, so it is ${TIER_LABEL[d.tier]}.`);
  if (tieBreak?.state === "pending") parts.push(`The rules found nothing to go on, so a small model will judge this message just before the turn starts; until then it is planned as ${TIER_LABEL[base]}.`);
  if (tieBreak?.state === "done") parts.push(`The rules found nothing to go on, so a small model (${tieBreak.modelId}) judged it ${TIER_LABEL[tieBreak.tier!]}.`);
  if (target !== base) parts.push(`Your Auto preference (${PREF_LABEL[preference]}) moves it ${tierIndex(target) > tierIndex(base) ? "up" : "down"} to ${TIER_LABEL[target]}.`);

  const extra = (model: ModelInfo, tier: Tier): Partial<RouteDecision> => {
    const c = costOf(model);
    const def = byId.get(cfg.defaultModel);
    return {
      tier,
      difficulty: { tier: d.tier, score: d.score, signals: d.signals, intent: d.intent, unsure: d.unsure, workType: d.workType },
      preference,
      tieBreak,
      typicalCallUsd: c.usd,
      billingBasis: c.basis,
      ...(def && def.id !== model.id ? { comparedToDefault: { modelId: def.id, typicalCallUsd: typicalCallCost(def, input).usd } } : {}),
    };
  };
  const finish = (model: ModelInfo, tier: Tier, basis: RouteDecision["basis"], sentence: string, sticky?: RouteDecision["sticky"], benchmark?: RouteDecision["benchmark"]): RouteDecision => {
    const e = extra(model, tier);
    const vs = e.comparedToDefault ? ` (≈ ${usd(e.comparedToDefault.typicalCallUsd)} on the previous fixed default ${e.comparedToDefault.modelId})` : "";
    const text = [...parts, sentence, `A typical call costs you ≈ ${usd(e.typicalCallUsd!)} (${e.billingBasis})${vs}.`].join(" ");
    return { ...decide(model, "auto", basis, text, candidates, benchmark), ...e, ...(sticky ? { sticky } : {}) };
  };

  // ---- benchmarks: as good (within tolerance of the best pass rate) and cheapest ----
  const comparable = input.benchmarks.filter(
    (b) => b.category === classification.category && !b.isMock && eligible.has(b.modelId) && b.runs >= cfg.minBenchmarkSamples,
  );
  if (comparable.length > 0) {
    const bestRate = Math.max(...comparable.map((b) => b.passes / b.runs));
    const good = comparable.filter((b) => b.passes / b.runs >= bestRate - cfg.benchmarkTolerance).map((b) => byId.get(b.modelId)!).sort(rank);
    const pick = good[0];
    const row = comparable.find((b) => b.modelId === pick.id)!;
    const others = comparable.filter((b) => b !== row).map((b) => `${b.modelId} ${b.passes}/${b.runs}`).join(", ");
    return finish(
      pick,
      tierOf(pick) ?? target,
      "benchmark",
      `Local benchmarks for this category decide: ${pick.id} passed ${row.passes} of ${row.runs} runs (sample size ${row.runs})${others ? `; others: ${others}` : ""}. The cheapest model within ${Math.round(cfg.benchmarkTolerance * 100)} points of the best pass rate wins.`,
      undefined,
      { passes: row.passes, runs: row.runs, passRate: row.passes / row.runs },
    );
  }

  // ---- chat stickiness (protects the prompt cache and avoids flip-flopping) ----------
  let sticky: RouteDecision["sticky"];
  if (input.sticky) {
    const cur = byId.get(input.sticky.modelId);
    const fromTier = input.sticky.tier;
    const from = input.sticky.modelId;
    if (cur && eligible.has(cur.id)) {
      if (tieBreak?.state === "pending") {
        tieBreak = { state: "skipped", note: "This chat already has a model; an unclear message keeps it (no tie-breaker call)." };
        parts.splice(parts.findIndex((p) => p.startsWith("The rules found nothing")), 1, "The rules found nothing to go on; the chat keeps its model (no tie-breaker call).");
        return finish(cur, fromTier, "sticky", `Stays on ${cur.id}.`, { from, fromTier, action: "stayed", reason: "unclear message: no reason to switch" });
      }
      if (target === fromTier) {
        return finish(cur, fromTier, "sticky", `The chat is already on a ${TIER_LABEL[fromTier]} model, so it stays on ${cur.id} (keeps its prompt cache).`, { from, fromTier, action: "stayed", reason: "same tier" });
      }
      if (tierIndex(target) < tierIndex(fromTier) && input.sticky.idleMs < cfg.stickiness.stepDownAfterIdleMs) {
        const mins = Math.round(cfg.stickiness.stepDownAfterIdleMs / 60_000);
        return finish(cur, fromTier, "sticky", `This message is ${TIER_LABEL[target]}, but the chat stays on ${cur.id} to keep its prompt cache warm; it moves down only after ${mins} minute${mins === 1 ? "" : "s"} without a message.`, {
          from,
          fromTier,
          action: "stayed",
          reason: `cache still warm (last message ${Math.round(input.sticky.idleMs / 1000)} s ago)`,
        });
      }
      sticky = tierIndex(target) > tierIndex(fromTier)
        ? { from, fromTier, action: "moved_up", reason: `this message is ${TIER_LABEL[target]}, the chat was on ${TIER_LABEL[fromTier]}` }
        : { from, fromTier, action: "moved_down", reason: `this message is ${TIER_LABEL[target]} and the chat was idle for ${Math.round(input.sticky.idleMs / 60_000)} min (cache expired)` };
    } else {
      sticky = { from, fromTier, action: "replaced", reason: `${from} can't be used now (${candidates.find((c) => c.modelId === from)?.excluded.map(trimDot).join("; ") || "not in the catalog"})` };
    }
  }

  // ---- cheapest eligible model of the tier (then the next tier up, then down) -------
  const order = [target, ...TIERS.filter((t) => tierIndex(t) > tierIndex(target)), ...TIERS.filter((t) => tierIndex(t) < tierIndex(target)).reverse()];
  for (const tier of order) {
    const pool = [...eligible].map((id) => byId.get(id)!).filter((m) => tierOf(m) === tier).sort(rank);
    if (!pool.length) continue;
    const pick = pool[0];
    const why = tier === target
      ? `Cheapest eligible ${TIER_LABEL[tier]} model for you: ${pick.id}.`
      : `No ${TIER_LABEL[target]} model is eligible, so Auto took the cheapest eligible ${TIER_LABEL[tier]} model: ${pick.id}.`;
    const move = sticky ? ` Moved from ${sticky.from} (${sticky.reason}).` : "";
    return finish(pick, tier, "tier", why + move, sticky);
  }
  // Eligible models without a card (e.g. added to config without one): the earlier fallback order.
  const next = cfg.fallbackOrder.find((id) => eligible.has(id)) ?? [...eligible][0];
  return finish(byId.get(next)!, target, "fallback_order", `No eligible model has a tier on its model card, so Auto used the configured fallback order: ${next}.`, sticky);
}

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
