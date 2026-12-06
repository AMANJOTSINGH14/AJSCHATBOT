import { describe, expect, it } from "vitest";
import {
  ChatContextError,
  estimateMessagesTokens,
  estimateTextTokens,
  prepareChatHistory,
  renderTurn,
  splitText,
  type HistoryTurn,
  type PrepareInput,
  type StoredSummary,
} from "../src/core/chatContext";
import type { ContextBudget } from "../src/core/contextManager";
import { MockSummarizer } from "../src/core/providers/mockSummarizer";
import { ProviderError, type ModelRequest } from "../src/core/types";

// Milestone 10, core logic: deterministic mock summarizer with small windows; every outbound
// summary request is captured (MockSummarizer.received) and checked against its window.

const FREE = { inputPerMTok: 0, outputPerMTok: 0 };
const turn = (n: number, message: string, reply: string | null = `Answer ${n}.`, status = "succeeded"): HistoryTurn => ({ id: `t${n}`, n, message, reply, status });
const budgetOf = (inputLimit: number, outputReserve = Math.floor(inputLimit / 3)): ContextBudget => ({ inputLimit, outputReserve, contextWindow: inputLimit + outputReserve });

function memoryStore(initial: StoredSummary | null = null) {
  let current = initial;
  const saves: StoredSummary[] = [];
  return {
    get: () => current,
    saves,
    save: (next: Omit<StoredSummary, "version">, expected: number): StoredSummary | "conflict" => {
      if ((current?.version ?? 0) !== expected) return "conflict";
      if (current && next.coveredTurns < current.coveredTurns) return "conflict";
      current = { ...next, version: expected + 1 };
      saves.push(current);
      return current;
    },
  };
}

function prepare(over: Partial<PrepareInput> & { turns: HistoryTurn[]; budget: ContextBudget; summarizer: MockSummarizer }, store = memoryStore(over.summary ?? null)) {
  const calls: string[] = [];
  return {
    calls,
    store,
    promise: prepareChatHistory({
      summary: store.get(),
      overheadTokens: 100,
      chatOnly: true,
      pricing: FREE,
      remainingUsd: () => 1,
      maxRetries: 0,
      retryBackoffMs: 1,
      save: (next, expected) => {
        const r = store.save(next, expected);
        calls.push(r === "conflict" ? "conflict" : `save:${r.coveredTurns}`);
        return r;
      },
      onCall: (e) => calls.push(e.phase === "start" ? "start" : e.phase === "done" ? "done" : `failed:${e.error}`),
      ...over,
    }),
  };
}

/** The user part of a captured summary request. */
const userContent = (r: ModelRequest) => String((r.messages[1] as { content: string }).content);
/** Labels of the items inside a captured summary request, in order. */
const labels = (r: ModelRequest) => [...userContent(r).matchAll(/^<<<([^>\n]+)>>>$/gm)].map((m) => m[1]);
const turnNumbers = (block: string) => [...block.matchAll(/^<<<turn (\d+)>>>$/gm)].map((m) => Number(m[1]));

describe("chat history: sizing and reuse", () => {
  it("twelve short prior turns fit in full: zero summary calls, every turn once, in order", async () => {
    const summarizer = new MockSummarizer("m", 4000);
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, `Short question ${i + 1}?`));
    const r = await prepare({ turns, budget: budgetOf(4000), summarizer }).promise;
    expect(summarizer.received).toHaveLength(0);
    expect(r.usage.calls).toBe(0);
    expect(turnNumbers(r.block!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(r.stats).toMatchObject({ verbatimTurns: 12, summarizedTurns: 0, summaryReused: false });
  });

  it("a saved summary + uncovered turns that fit are sent as is, with zero calls (e.g. right after a model switch)", async () => {
    const summarizer = new MockSummarizer("other-model", 4000);
    const saved: StoredSummary = { text: "## Goals and context\n- build a CLI", coveredTurnId: "t20", coveredTurns: 20, version: 3 };
    const turns = [21, 22, 23, 24].map((n) => turn(n, `Message ${n}`));
    const r = await prepare({ turns, budget: budgetOf(4000), summarizer, summary: saved }).promise;
    expect(summarizer.received).toHaveLength(0);
    expect(r.block).toContain("SUMMARY OF MESSAGES 1–20");
    expect(r.block).toContain(saved.text);
    expect(turnNumbers(r.block!)).toEqual([21, 22, 23, 24]);
    expect(r.stats).toMatchObject({ summaryReused: true, summarizedTurns: 20, verbatimTurns: 4, newlyCovered: 0 });
  });

  it("a smaller destination window: compacts the OLDEST turns, keeps the newest verbatim, everything fits with room for output", async () => {
    const limit = 2000;
    const summarizer = new MockSummarizer("small", limit);
    const turns = Array.from({ length: 30 }, (_, i) => turn(i + 1, `Turn ${i + 1}: ${"please consider this requirement carefully ".repeat(6)}`, `Reply ${i + 1}: ${"ok noted ".repeat(8)}`));
    const p = prepare({ turns, budget: budgetOf(limit, 600), summarizer, overheadTokens: 150 });
    const r = await p.promise;
    expect(summarizer.received.length).toBeGreaterThan(0);
    for (const req of summarizer.received) expect(estimateMessagesTokens(req.messages)).toBeLessThanOrEqual(limit);
    const covered = p.store.get()!.coveredTurns;
    // Newest turns verbatim, contiguous, after the covered ones; nothing lost, nothing twice.
    expect(turnNumbers(r.block!)).toEqual(Array.from({ length: 30 - covered }, (_, i) => covered + i + 1));
    expect(r.stats.historyTokens + 150).toBeLessThanOrEqual(Math.floor(limit * 0.75));
    expect(r.stats.historyTokens + 150 + 600).toBeLessThanOrEqual(limit + 600); // request + output reserve fits the window
    // Room for progress: after compacting, the opening request uses at most half the budget.
    expect(r.stats.historyTokens + 150).toBeLessThanOrEqual(Math.floor(limit * 0.5) + 5);
    expect(r.usage.calls).toBe(summarizer.received.length);
  });

  it("an already-full window of the same size: older portions are summarized in separate requests, in order, then it fits", async () => {
    const limit = 3000;
    const summarizer = new MockSummarizer("equal", limit);
    // ≈ 3,000 tokens of transcript: as large as the whole window.
    const turns = Array.from({ length: 20 }, (_, i) => turn(i + 1, `Q${i + 1} ${"detail ".repeat(60)}`, `A${i + 1} ${"note ".repeat(20)}`));
    expect(estimateTextTokens(turns.map(renderTurn).join("\n\n"))).toBeGreaterThanOrEqual(limit);
    const r = await prepare({ turns, budget: budgetOf(limit, 1000), summarizer }).promise;
    expect(summarizer.received.length).toBeGreaterThanOrEqual(2);
    // (Items labelled "earlier summary" are the saved summary being condensed, not turns.)
    const order = summarizer.received.flatMap((req) => labels(req).filter((l) => l.startsWith("turn ")).map((l) => Number(/turn (\d+)/.exec(l)![1])));
    expect(order).toEqual([...order].sort((a, b) => a - b)); // oldest first, never out of order
    expect(new Set(order).size).toBe(order.length); // each turn summarized once
    for (const req of summarizer.received) expect(estimateMessagesTokens(req.messages)).toBeLessThanOrEqual(limit);
    expect(r.stats.historyTokens + 100).toBeLessThanOrEqual(Math.floor(limit * 0.75));
  });

  it("each update merges the previous summary with ONLY the newly covered turns; a later correction survives", async () => {
    const limit = 1800;
    const summarizer = new MockSummarizer("m", limit);
    const saved: StoredSummary = { text: "## Conversation so far\n- (turn 1) User: Decision: use PostgreSQL for storage.", coveredTurnId: "t1", coveredTurns: 1, version: 1 };
    const turns = Array.from({ length: 14 }, (_, i) => {
      const n = i + 2;
      return turn(n, n === 6 ? "Correction: use SQLite instead of PostgreSQL, because it needs no server." : `Point ${n}: ${"more context ".repeat(30)}`);
    });
    const p = prepare({ turns, budget: budgetOf(limit, 600), summarizer, summary: saved });
    const r = await p.promise;
    const first = userContent(summarizer.received[0]);
    expect(first).toContain(saved.text); // previous summary goes in...
    expect(labels(summarizer.received[0])[0]).toBe("turn 2"); // ...with only turns after the covered one
    expect(first).not.toContain("<<<turn 1>>>");
    expect(p.store.get()!.text).toContain("Correction: use SQLite instead of PostgreSQL");
    expect(r.stats).toMatchObject({ summaryReused: true });
    // The latest exchange is verbatim.
    expect(r.block).toContain(renderTurn(turns[turns.length - 1]));
  });
});

describe("chat history: oversized input", () => {
  it("splits text without dropping or splitting characters (code, CJK, emoji)", () => {
    const text = "function f() {\n  return '日本語🙂';\n}\n".repeat(40) + "🙂".repeat(50);
    const parts = splitText(text, 40);
    expect(parts.join("")).toBe(text);
    for (const p of parts) {
      expect(estimateTextTokens(p)).toBeLessThanOrEqual(40);
      const c = p.charCodeAt(0);
      expect(c >= 0xdc00 && c <= 0xdfff).toBe(false); // never starts with half an emoji
    }
  });

  it("a single oversized historical turn is summarized in parts, in order, and marked covered only after the last part", async () => {
    const limit = 1200;
    const summarizer = new MockSummarizer("m", limit);
    const big = `Here is my code:\n${"const valeur = '日本語🙂'; // ünïcödé\n".repeat(120)}`;
    const turns = [turn(1, "Hello"), turn(2, big), turn(3, "Thanks"), turn(4, "And now?")];
    const p = prepare({ turns, budget: budgetOf(limit, 400), summarizer });
    await p.promise;
    const partLabels = summarizer.received.flatMap(labels).filter((l) => l.startsWith("turn 2"));
    expect(partLabels.length).toBeGreaterThan(1);
    expect(partLabels).toEqual(partLabels.map((_, i) => `turn 2 (part ${i + 1} of ${partLabels.length})`));
    // Every character of the turn was sent, once, in order.
    const sent = summarizer.received
      .map((req) => userContent(req))
      .flatMap((c) => [...c.matchAll(/<<<turn 2 \(part \d+ of \d+\)>>>\n([\s\S]*)$/g)].map((m) => m[1]))
      .join("");
    expect(sent).toBe(renderTurn(turns[1]).replace(/^<<<turn 2>>>\n/, ""));
    // Coverage of turn 2 is saved only after its last part.
    const save2 = p.calls.indexOf("save:2");
    expect(save2).toBeGreaterThan(-1);
    expect(p.calls.slice(0, save2).filter((c) => c === "done").length).toBe(summarizer.received.findIndex((r) => labels(r).includes(partLabels.at(-1)!)) + 1);
  });

  it("a failure in the middle of an oversized turn keeps the last valid summary and does not mark the turn covered", async () => {
    const limit = 1200;
    const big = "x = 1;\n".repeat(900);
    let partsSeen = 0;
    const summarizer = new MockSummarizer("m", limit, (_n, req) => (labels(req).some((l) => l.startsWith("turn 2 (part") && ++partsSeen === 2) ? new ProviderError("upstream exploded", "fatal") : undefined));
    const turns = [turn(1, "Hello"), turn(2, big), turn(3, "Thanks"), turn(4, "Next")];
    const p = prepare({ turns, budget: budgetOf(limit, 400), summarizer });
    await expect(p.promise).rejects.toThrow(/upstream exploded/);
    expect(p.store.get()?.coveredTurns ?? 0).toBeLessThan(2);
  });

  it("mandatory input (instructions, rules, the new message) larger than the budget: a clear error, no calls", async () => {
    const summarizer = new MockSummarizer("m", 1000);
    const p = prepare({ turns: [turn(1, "hi")], budget: budgetOf(1000), summarizer, overheadTokens: 900 });
    await expect(p.promise).rejects.toMatchObject({ kind: "too_large", message: expect.stringMatching(/Shorten the message.*larger context window/) });
    expect(summarizer.received).toHaveLength(0);
  });
});

describe("chat history: failures keep the last valid summary", () => {
  const many = () => Array.from({ length: 24 }, (_, i) => turn(i + 1, `Item ${i + 1}: ${"words ".repeat(30)}`));

  it("insufficient spend budget: stops before any call; the saved summary is unchanged", async () => {
    const saved: StoredSummary = { text: "- earlier", coveredTurnId: "t0", coveredTurns: 0, version: 2 };
    const summarizer = new MockSummarizer("m", 1500);
    const p = prepare({ turns: many(), budget: budgetOf(1500, 500), summarizer, summary: saved, pricing: { inputPerMTok: 1000, outputPerMTok: 1000 }, remainingUsd: () => 0.0001 });
    await expect(p.promise).rejects.toMatchObject({ kind: "budget" });
    expect(summarizer.received).toHaveLength(0);
    expect(p.store.get()).toEqual(saved);
  });

  it("a failed summary call keeps the progress already saved", async () => {
    const summarizer = new MockSummarizer("m", 1500, (n) => (n === 2 ? new ProviderError("Groq API error (500)", "fatal", 500) : undefined));
    const p = prepare({ turns: many(), budget: budgetOf(1500, 500), summarizer });
    await expect(p.promise).rejects.toThrow(/500/);
    expect(p.store.saves).toHaveLength(1); // the first merge was saved and is kept
    expect(p.store.get()!.version).toBe(1);
  });

  it("an empty summary is rejected and nothing is saved", async () => {
    const summarizer = new MockSummarizer("m", 1500, () => ({ text: "   ", toolCalls: [], usage: { inputTokens: 10, outputTokens: 0 } }));
    const p = prepare({ turns: many(), budget: budgetOf(1500, 500), summarizer });
    await expect(p.promise).rejects.toMatchObject({ kind: "invalid_summary" });
    expect(p.store.saves).toHaveLength(0);
  });

  it("provider-reported overflow: retried with smaller requests, at most twice", async () => {
    // The provider's real limit is lower than the local estimate assumes.
    const ok = new MockSummarizer("m", 900);
    const r = await prepare({ turns: many(), budget: budgetOf(1500, 500), summarizer: ok }).promise;
    expect(r.usage.calls).toBeGreaterThan(0);
    const never = new MockSummarizer("m", 50);
    const p = prepare({ turns: many(), budget: budgetOf(1500, 500), summarizer: never });
    await expect(p.promise).rejects.toMatchObject({ kind: "context_overflow" });
    expect(never.received).toHaveLength(3); // first try + 2 smaller retries
  });

  it("cancellation before a call: nothing sent, nothing saved", async () => {
    const summarizer = new MockSummarizer("m", 1500);
    const ac = new AbortController();
    ac.abort("cancel");
    const p = prepare({ turns: many(), budget: budgetOf(1500, 500), summarizer, signal: ac.signal });
    await expect(p.promise).rejects.toMatchObject({ kind: "cancelled" });
    expect(summarizer.received).toHaveLength(0);
    expect(p.store.saves).toHaveLength(0);
  });

  it("a concurrent update by another worker: this one's save is refused (no overwrite of newer coverage)", async () => {
    const summarizer = new MockSummarizer("m", 1500);
    const store = memoryStore();
    // Another worker saves first, while this one is summarizing.
    const racing = { ...store, save: (next: Omit<StoredSummary, "version">, expected: number) => { store.save({ ...next, coveredTurns: 99, coveredTurnId: "t99" }, expected); return store.save(next, expected); } };
    const p = prepare({ turns: many(), budget: budgetOf(1500, 500), summarizer }, racing as ReturnType<typeof memoryStore>);
    await expect(p.promise).rejects.toBeInstanceOf(ChatContextError);
    await expect(p.promise).rejects.toMatchObject({ kind: "conflict" });
    expect(store.get()!.coveredTurns).toBe(99);
  });
});
