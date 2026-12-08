import { afterEach, describe, expect, it, vi } from "vitest";
import { modelCatalog } from "../src/core/models";
import { applyPreference, loadRoutingConfig, routeTask, withPrefs, type RouteInput, type RoutingConfig } from "../src/core/router";
import { cacheHitRatio, estimateCostUsd } from "../src/core/types";

// Milestone 15: tiered Auto (difficulty → tier → cheapest eligible model for YOU), preferences,
// chat stickiness, tie-breaker marking, circuit breaker, and cache-priced cost estimates.

const ALL_KEYS = { OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "x", GEMINI_API_KEY: "x", GROQ_API_KEY: "x" };
const base = loadRoutingConfig();

function input(task: string, over: Partial<RouteInput> = {}, config: Partial<RoutingConfig> = {}): RouteInput {
  return {
    task,
    selection: "auto",
    estimatedInputTokens: 2_000,
    settings: { maxCostUsd: 1 },
    policy: { allowedProviders: ["anthropic", "openai"] },
    catalog: modelCatalog(),
    benchmarks: [],
    config: { ...base, ...config },
    env: ALL_KEYS,
    difficulty: { chatOnly: true },
    ...over,
  };
}
const RACE = "Payments go out twice:\n    at send (src/a.js:4:2)\nfix the race condition";

afterEach(() => vi.restoreAllMocks());

describe("tiered Auto: difficulty → tier → cheapest eligible model for you", () => {
  it("light chat → cheapest light model; heavy project work → cheapest heavy model; explanation lists the signals", () => {
    const light = routeTask(input("hi, what is a closure?"));
    expect(light).toMatchObject({ mode: "auto", basis: "tier", tier: "light", modelId: "claude-haiku-5-5" });
    expect(light.explanation).toMatch(/light by the rules \(score -\d+: .*"what is"/);
    expect(light.explanation).toMatch(/Cheapest eligible light model for you: claude-haiku-5-5/);
    expect(light.difficulty!.signals.length).toBeGreaterThan(0);

    const heavy = routeTask(input(RACE, { difficulty: { chatOnly: false, fileCount: 30 } }));
    expect(heavy).toMatchObject({ tier: "heavy", modelId: "claude-opus-5-5" }); // $4/$20 < astra $8/$40
    expect(heavy.explanation).toMatch(/error message or stack trace \+3/);
  });

  it("the old fixed default is shown for comparison, with typical-call costs", () => {
    const d = routeTask(input("hi there"));
    expect(d.typicalCallUsd).toBeCloseTo((2000 * 0.1 + 1000 * 0.5) / 1e6, 9);
    expect(d.comparedToDefault).toEqual({ modelId: "claude-opus-5-5", typicalCallUsd: (2000 * 4 + 1000 * 20) / 1e6 });
    expect(d.explanation).toMatch(/on the previous fixed default claude-opus-5-5/);
  });

  it("free-tier and ChatGPT-plan models count as $0 for you (they win their tier); ties go to the higher list price", () => {
    const billing = (basis: string) => (m: { provider: string; id: string }) => ({ available: true, needsConnection: false, reason: "ok", billing: { basis: m.provider === "groq" || m.provider === "gemini" ? basis : "paid", label: basis } });
    const policy = { allowedProviders: ["anthropic", "openai", "gemini", "groq"] as never };
    const freeLight = routeTask(input("hi", { policy, connections: billing("free") }));
    // Both free light models cost $0 → the higher list price wins (flash-lite 0.3/2.5 > gpt-oss-20b 0.17/0.36).
    expect(freeLight.modelId).toBe("gemini-3.5-flash-lite");
    expect(freeLight.typicalCallUsd).toBe(0);
    expect(freeLight.billingBasis).toBe("free");
    // Paid everywhere: cheapest light by price.
    const paid = routeTask(input("hi", { policy, connections: billing("paid") }));
    expect(paid.modelId).toBe("claude-haiku-5-5");
  });

  it("data-sharing policy, keys and budget still filter first; an empty tier falls through to the next one up", () => {
    const openaiOnly = routeTask(input("hi", { policy: { allowedProviders: ["openai"] } }));
    expect(openaiOnly.modelId).toBe("gpt-5.4-mini");
    const noLight = routeTask(input("hi", { policy: { allowedProviders: ["anthropic"] }, catalog: modelCatalog().filter((m) => m.id !== "claude-haiku-5-5") }));
    expect(noLight).toMatchObject({ tier: "standard", modelId: "claude-sonnet-5-5" });
    expect(noLight.explanation).toMatch(/No light model is eligible, so Auto took the cheapest eligible standard model/);
    const tight = routeTask(input(RACE, { difficulty: { chatOnly: false }, settings: { maxCostUsd: 0.1 } }));
    expect(tight.candidates.find((c) => c.modelId === "claude-opus-5-5")!.eligible).toBe(false);
    expect(tight.tier).not.toBe("heavy"); // heavy models exceed $0.10 per call → next tier down
  });

  it("benchmarks still decide when there are enough live results: the cheapest model within the tolerance wins", () => {
    const benchmarks = [
      { category: "bug_fix", modelId: "claude-opus-5-5", isMock: false, runs: 10, passes: 9 },
      { category: "bug_fix", modelId: "claude-sonnet-5-5", isMock: false, runs: 20, passes: 18 }, // same 90% → cheaper wins
      { category: "bug_fix", modelId: "claude-haiku-5-5", isMock: false, runs: 10, passes: 5 },
    ];
    const d = routeTask(input("Fix the bug in checkout", { benchmarks, difficulty: { chatOnly: false } }));
    expect(d).toMatchObject({ basis: "benchmark", modelId: "claude-sonnet-5-5", benchmark: { passes: 18, runs: 20 } });
  });

  it("manual selection still wins and is never tiered", () => {
    const d = routeTask(input("hi", { selection: "claude-opus-5-5" }));
    expect(d).toMatchObject({ mode: "manual", modelId: "claude-opus-5-5" });
    expect(d.tier).toBeUndefined();
  });

  it("without difficulty signals (or with tiered: false) the earlier category/default routing is used", () => {
    expect(routeTask(input("hi", { difficulty: undefined })).basis).toBe("default");
    expect(routeTask(input("hi", {}, { tiered: false })).basis).toBe("default");
  });

  it("never contacts a provider to decide", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    routeTask(input(RACE));
    routeTask(input("Tell me about the Roman empire"));
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("Auto preference", () => {
  it("Economy one tier down, Best quality one up (simple chat stays light), explicit intent always wins", () => {
    expect(applyPreference("standard", "economy", { intent: null }, false)).toBe("light");
    expect(applyPreference("light", "economy", { intent: null }, true)).toBe("light");
    expect(applyPreference("standard", "best", { intent: null }, false)).toBe("heavy");
    expect(applyPreference("light", "best", { intent: null }, true)).toBe("light");
    expect(applyPreference("light", "best", { intent: null }, false)).toBe("standard");
    expect(applyPreference("heavy", "economy", { intent: "heavy" }, false)).toBe("heavy");

    const best = routeTask(input("Fix the bug in checkout", { difficulty: { chatOnly: false } }, { preference: "best" }));
    expect(best).toMatchObject({ tier: "heavy", preference: "best", modelId: "claude-opus-5-5" });
    expect(best.explanation).toMatch(/Your Auto preference \(Best quality\) moves it up to heavy/);
    const eco = routeTask(input("Fix the bug in checkout", { difficulty: { chatOnly: false } }, { preference: "economy" }));
    expect(eco).toMatchObject({ tier: "light", modelId: "claude-haiku-5-5" });
  });

  it("per-install prefs override config/routing.json (and bad values are ignored)", () => {
    const c = withPrefs(base, { preference: "economy", tieBreaker: false, failover: false, autoRetryOnce: true, maxExtraUsd: 2 });
    expect(c).toMatchObject({ preference: "economy", tieBreaker: { enabled: false }, failover: { enabled: false }, escalation: { autoRetryOnce: true, maxExtraUsd: 2 } });
    expect(withPrefs(base, { preference: "turbo" as never }).preference).toBe(base.preference);
  });
});

describe("chat stickiness (cache-aware)", () => {
  const sticky = (modelId: string, tier: "light" | "standard" | "heavy", idleMs: number) => ({ modelId, tier, idleMs });

  it("same tier → stays; harder message → moves up at once", () => {
    const same = routeTask(input("explain closures in more depth with an example of a counter", { sticky: sticky("gpt-5.4-mini", "light", 1000) }));
    expect(same).toMatchObject({ basis: "sticky", modelId: "gpt-5.4-mini", sticky: { action: "stayed", reason: "same tier" } });
    const up = routeTask(input(RACE, { difficulty: { chatOnly: false }, sticky: sticky("claude-haiku-5-5", "light", 1000) }));
    expect(up).toMatchObject({ tier: "heavy", modelId: "claude-opus-5-5", sticky: { action: "moved_up", from: "claude-haiku-5-5" } });
    expect(up.explanation).toMatch(/Moved from claude-haiku-5-5/);
  });

  it("easier message: stays while the cache is warm, moves down once the chat was idle long enough", () => {
    const warm = routeTask(input("thanks!", { sticky: sticky("claude-opus-5-5", "heavy", 60_000) }));
    expect(warm).toMatchObject({ basis: "sticky", modelId: "claude-opus-5-5", tier: "heavy", sticky: { action: "stayed" } });
    expect(warm.explanation).toMatch(/keep its prompt cache warm; it moves down only after 5 minutes without a message/);
    const cold = routeTask(input("thanks!", { sticky: sticky("claude-opus-5-5", "heavy", 6 * 60_000) }));
    expect(cold).toMatchObject({ tier: "light", modelId: "claude-haiku-5-5", sticky: { action: "moved_down" } });
  });

  it("the chat's model can't be used any more → replaced by the best fit, and says why", () => {
    const d = routeTask(input("hi", { sticky: sticky("gemini-3.5-flash-lite", "light", 0) })); // gemini not allowed by policy
    expect(d).toMatchObject({ modelId: "claude-haiku-5-5", sticky: { action: "replaced" } });
    expect(d.sticky!.reason).toMatch(/data-sharing policy does not allow gemini/);
  });
});

describe("tie-breaker marking and circuit breaker", () => {
  it("no content signal → tie-breaker pending with a provisional tier; a clear message → no tie-breaker", () => {
    const unsure = routeTask(input("Tell me about the Roman empire"));
    expect(unsure.tieBreak).toEqual({ state: "pending", provisionalTier: "standard" });
    expect(unsure).toMatchObject({ tier: "standard", modelId: "claude-sonnet-5-5" });
    expect(unsure.explanation).toMatch(/a small model will judge this message just before the turn starts/);
    expect(routeTask(input("hi")).tieBreak).toBeUndefined();
    expect(routeTask(input("Tell me about the Roman empire"), ).difficulty!.unsure).toBe(true);
    // Turned off → no pending tie-break: the rules' own tier is used.
    const off = routeTask(input("Tell me about the Roman empire", {}, { tieBreaker: { ...base.tieBreaker, enabled: false } }));
    expect(off.tieBreak).toBeUndefined();
  });

  it("the tie-breaker's answer is used (explicit intent still wins); a chat that already has a model keeps it without a call", () => {
    const forced = routeTask(input("Tell me about the Roman empire", { forcedTier: { tier: "heavy", by: "openai/gpt-oss-20b" } }));
    expect(forced).toMatchObject({ tier: "heavy", modelId: "claude-opus-5-5", tieBreak: { state: "done", tier: "heavy", modelId: "openai/gpt-oss-20b" } });
    expect(forced.explanation).toMatch(/a small model \(openai\/gpt-oss-20b\) judged it heavy/);
    const inChat = routeTask(input("Tell me about the Roman empire", { sticky: { modelId: "gpt-6.2-sol", tier: "standard", idleMs: 0 } }));
    expect(inChat).toMatchObject({ modelId: "gpt-6.2-sol", basis: "sticky", tieBreak: { state: "skipped" } });
  });

  it("Auto skips a model whose breaker is open (manual choice is not affected)", () => {
    const health = (id: string) => (id === "claude-haiku-5-5" ? { open: true, reason: "temporarily skipped: 3 failed calls in a row" } : undefined);
    const d = routeTask(input("hi", { health }));
    expect(d.modelId).toBe("gpt-5.4-mini");
    expect(d.candidates.find((c) => c.modelId === "claude-haiku-5-5")!.excluded).toContain("temporarily skipped: 3 failed calls in a row");
    expect(routeTask(input("hi", { health, selection: "claude-haiku-5-5" })).modelId).toBe("claude-haiku-5-5");
  });
});

describe("cost estimates with prompt caching", () => {
  const sonnet = modelCatalog().find((m) => m.id === "claude-sonnet-5-5")!.pricing;
  const flash = modelCatalog().find((m) => m.id === "gemini-3.5-flash-lite")!.pricing;

  it("Claude: cache reads and writes inside inputTokens are priced at the cache rates", () => {
    // 10,000 input = 1,000 uncached + 8,000 read + 1,000 written; 500 output.
    const usage = { inputTokens: 10_000, outputTokens: 500, cacheReadTokens: 8_000, cacheWriteTokens: 1_000 };
    expect(sonnet).toMatchObject({ inputPerMTok: 2, cacheReadPerMTok: 0.2, cacheWritePerMTok: 2.5 });
    expect(estimateCostUsd(usage, sonnet)).toBeCloseTo((1_000 * 2 + 8_000 * 0.2 + 1_000 * 2.5 + 500 * 10) / 1e6, 12);
    expect(cacheHitRatio(usage)).toBeCloseTo(0.8);
  });

  it("OpenAI/Gemini/Groq: cachedTokens (a subset of inputTokens) at the cache rate — your Gemini numbers as the example", () => {
    const usage = { inputTokens: 87_062, outputTokens: 0, cachedTokens: 42_888 };
    const full = (87_062 * flash.inputPerMTok) / 1e6;
    const withCache = estimateCostUsd(usage, flash);
    expect(withCache).toBeCloseTo(((87_062 - 42_888) * 0.3 + 42_888 * flash.cacheReadPerMTok!) / 1e6, 12);
    expect(withCache).toBeLessThan(full);
  });

  it("no cache prices → plain input price (older configs, plan/free pricing), and nothing cached → unchanged", () => {
    expect(estimateCostUsd({ inputTokens: 1000, outputTokens: 100, cachedTokens: 500 }, { inputPerMTok: 1, outputPerMTok: 2 })).toBeCloseTo((1000 + 200) / 1e6, 12);
    expect(estimateCostUsd({ inputTokens: 2000, outputTokens: 200 }, sonnet)).toBeCloseTo((2000 * 2 + 200 * 10) / 1e6, 12);
    expect(cacheHitRatio({ inputTokens: 0 })).toBeNull();
  });

  it("every live model has a card (tier, strengths, when to use, failover pair in the same tier) and cache prices with a source", () => {
    const live = modelCatalog().filter((m) => !m.scripted);
    for (const m of live) {
      expect(m.card, m.id).toBeDefined();
      expect(["light", "standard", "heavy"]).toContain(m.card!.tier);
      expect(m.card!.strengths.length).toBeGreaterThan(10);
      expect(m.card!.whenToUse.length).toBeGreaterThan(10);
      const pair = live.find((x) => x.id === m.card!.failoverTo);
      expect(pair, `${m.id} failover pair`).toBeDefined();
      expect(pair!.card!.tier).toBe(m.card!.tier);
      expect(pair!.provider).not.toBe(m.provider);
      expect(m.pricing.cacheReadPerMTok).toBeLessThan(m.pricing.inputPerMTok);
      expect(m.cacheSource).toMatch(/re-check/i);
    }
  });
});
