import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyTask } from "../src/core/classify";
import { modelCatalog } from "../src/core/models";
import { loadRoutingConfig, routeTask, RoutingError, type BenchmarkSummary, type RouteInput } from "../src/core/router";

const KEYS = { OPENAI_API_KEY: "sk-oai-fake", ANTHROPIC_API_KEY: "sk-ant-fake" };

function input(over: Partial<RouteInput> = {}): RouteInput {
  return {
    task: "Fix the duplicate payment alert",
    selection: "auto",
    estimatedInputTokens: 2_000,
    settings: { maxCostUsd: 1 },
    policy: { allowedProviders: ["anthropic", "openai"] },
    catalog: modelCatalog(),
    benchmarks: [],
    config: loadRoutingConfig(),
    env: KEYS,
    ...over,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("task classification (local, explainable)", () => {
  it.each([
    ["Fix the failing test in calc.js", "bug_fix"],
    ["Add a CSV export endpoint", "feature"],
    ["Refactor the payment module and rename helpers", "refactor"],
    ["Increase unit test coverage for utils", "tests"],
    ["Update the README documentation", "docs"],
    ["Explain how the scheduler works", "explore"],
    ["Bump version", "other"],
  ])("%s → %s", (task, category) => {
    expect(classifyTask(task).category).toBe(category);
  });
});

describe("Auto routing", () => {
  it("with an EMPTY benchmark table uses the configured default and says why, with the sample size", () => {
    const d = routeTask(input());
    expect(d).toMatchObject({ mode: "auto", modelId: "claude-opus-5-5", basis: "default" });
    expect(d.explanation).toMatch(/"bug fix" task \(matched: fix, duplicate\)/);
    expect(d.explanation).toMatch(/No comparable benchmark results for this category yet \(0 live run\(s\); at least 5 per model needed\)/);
    expect(d.explanation).toMatch(/configured default model claude-opus-5-5/);
    expect(d.estimate.firstCallMaxCostUsd).toBeCloseTo((2_000 * 4 + 16_000 * 20) / 1e6, 6);
  });

  it("uses comparable benchmark results (non-mock, enough samples) and shows the sample size", () => {
    const benchmarks: BenchmarkSummary[] = [
      { category: "bug_fix", modelId: "gpt-6.2-sol", isMock: false, runs: 10, passes: 9 },
      { category: "bug_fix", modelId: "claude-opus-5-5", isMock: false, runs: 10, passes: 7 },
      { category: "bug_fix", modelId: "claude-haiku-5-5", isMock: true, runs: 50, passes: 50 }, // mock scores never count
      { category: "bug_fix", modelId: "gpt-5.4-mini", isMock: false, runs: 2, passes: 2 }, // too few samples
    ];
    const d = routeTask(input({ benchmarks }));
    expect(d).toMatchObject({ modelId: "gpt-6.2-sol", basis: "benchmark", benchmark: { passes: 9, runs: 10 } });
    expect(d.explanation).toMatch(/passed 9 of 10 runs \(sample size 10\)/);
  });

  it("filters by data-sharing policy and explains the fallback", () => {
    const d = routeTask(input({ policy: { allowedProviders: ["openai"] } }));
    expect(d.provider).toBe("openai");
    expect(d.modelId).toBe("gpt-6.2-astra");
    expect(d.basis).toBe("fallback_order");
    expect(d.explanation).toMatch(/default claude-opus-5-5 is not eligible \(data-sharing policy does not allow anthropic\)/);
    expect(d.candidates.find((c) => c.modelId === "claude-sonnet-5-5")?.eligible).toBe(false);
  });

  it("filters by missing API keys, context capacity and budget", () => {
    const noAnthropicKey = routeTask(input({ env: { OPENAI_API_KEY: "x" } }));
    expect(noAnthropicKey.provider).toBe("openai");
    expect(noAnthropicKey.candidates.find((c) => c.modelId === "claude-opus-5-5")?.excluded).toEqual(["ANTHROPIC_API_KEY is not set in the backend environment (.env)."]);

    // (budget raised so only context capacity matters here)
    const big = routeTask(input({ estimatedInputTokens: 400_000, settings: { maxCostUsd: 5 } }));
    expect(big.modelId).toBe("claude-opus-5-5");
    expect(big.candidates.find((c) => c.modelId === "claude-haiku-5-5")?.excluded[0]).toMatch(/limit is 100,000/);
    expect(big.candidates.find((c) => c.modelId === "gpt-6.2-astra")?.excluded[0]).toMatch(/limit is 272,000/);

    const cheap = routeTask(input({ settings: { maxCostUsd: 0.1 } }));
    expect(cheap.candidates.find((c) => c.modelId === "claude-opus-5-5")?.excluded[0]).toMatch(/could cost up to \$0\.3280, above the \$0\.1 limit/);
    expect(cheap.modelId).not.toBe("claude-opus-5-5");
  });

  it("falls back to a clearly labeled scripted mock when no live model is eligible", () => {
    const d = routeTask(input({ env: {} }));
    expect(d).toMatchObject({ modelId: "mock-explore-v1", scripted: true, basis: "scripted_fallback" });
    expect(d.explanation).toMatch(/SCRIPTED MOCK/);
    expect(d.explanation).toMatch(/OPENAI_API_KEY is not set/);
  });

  it("manual selection wins, but is never silently swapped when ineligible", () => {
    const d = routeTask(input({ selection: "gpt-5.4-mini" }));
    expect(d).toMatchObject({ mode: "manual", modelId: "gpt-5.4-mini", basis: "manual" });
    expect(() => routeTask(input({ selection: "claude-opus-5-5", policy: { allowedProviders: ["openai"] } }))).toThrow(RoutingError);
    expect(() => routeTask(input({ selection: "nope" }))).toThrow(/Unknown model/);
  });

  it("never contacts a provider to decide", () => {
    const spy = vi.spyOn(globalThis, "fetch");
    routeTask(input());
    routeTask(input({ policy: { allowedProviders: ["openai"] } }));
    expect(spy).not.toHaveBeenCalled();
  });
});
