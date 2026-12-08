import { describe, expect, it } from "vitest";
import { DEFAULT_DIFFICULTY, loadDifficultyConfig, scoreDifficulty, type DifficultyInput } from "../src/core/difficulty";
import { loadRoutingConfig } from "../src/core/router";

// Milestone 15: the labelled example set for the local difficulty rules. Changing a weight,
// threshold or word list in config/routing.json shows up here as moved examples.

const chat = (message: string, extra: Partial<DifficultyInput> = {}): DifficultyInput => ({ message, chatOnly: true, ...extra });
const project = (message: string, extra: Partial<DifficultyInput> = {}): DifficultyInput => ({ message, chatOnly: false, fileCount: 12, ...extra });

const TRACE = [
  "TypeError: Cannot read properties of undefined (reading 'id')",
  "    at sendAlert (src/alerts.js:42:17)",
  "    at processPayment (src/payments.js:88:5)",
].join("\n");
const PY_TRACE = 'Traceback (most recent call last):\n  File "app.py", line 12, in <module>\n    main()\nKeyError: \'user\'';
const CODE = "```js\nfunction add(a, b) {\n  return a - b;\n}\n```";

const cfg = loadRoutingConfig().difficulty;

describe("difficulty rules: labelled examples (config/routing.json)", () => {
  it.each<[string, DifficultyInput, "light" | "standard" | "heavy"]>([
    // ---- light: chat, short, simple ----
    ["greeting", chat("hi there!"), "light"],
    ["thanks", chat("thanks, that helped"), "light"],
    ["definition", chat("what is a closure?"), "light"],
    ["what does X do", chat("hi, what does useEffect do?"), "light"],
    ["translate", chat("translate 'good morning' to French"), "light"],
    ["rephrase", chat("rephrase this sentence to sound friendlier: we can't help you"), "light"],
    ["typo fix", chat("is there a typo in 'recieve'?"), "light"],
    ["summary", chat("summarize this paragraph in one line please"), "light"],
    ["quick answer intent", project("quick answer: which file has the router?"), "light"],
    ["explicit brevity beats hard words", chat("briefly, what is a race condition?"), "light"],
    ["short unrelated chat", chat("what's the capital of Peru"), "light"],
    // ---- standard: ordinary project work, code in chat, errors ----
    ["add a feature (project)", project("add a dark mode toggle to the settings page"), "standard"],
    ["fix a bug (project)", project("Fix the bug in the discount calculation"), "standard"],
    ["write tests (project)", project("write unit tests for the cart module"), "standard"],
    ["update docs (project)", project("update the README with the new install steps"), "standard"],
    ["code in chat", chat(`why does this return the wrong number?\n${CODE}`), "standard"],
    ["python trace in chat", chat(`I get this error, what does it mean?\n${PY_TRACE}`), "standard"],
    ["js trace in chat", chat(`My server crashes:\n${TRACE}`), "standard"],
    ["one hard word in chat", chat("how should I approach database migration for a small blog?"), "standard"],
    ["long chat question", chat(`${"I have a question about how our onboarding flow should work for new team members. ".repeat(12)}`), "standard"],
    ["previous turn failed", chat("try again please, it still does not work", { previousFailed: true, historyTurns: 3 }), "standard"],
    ["team mode", project("rename the helpers", { team: true }), "standard"],
    // ---- heavy: hard words, traces in projects, explicit depth ----
    ["race condition + trace in a project", project(`Payments sometimes go out twice. Here's the trace:\n${TRACE}\nfix the race condition`), "heavy"],
    ["architecture redesign", project("redesign the architecture of the payment service so it scales; consider performance and security"), "heavy"],
    ["security audit", project("review the authentication code for security vulnerabilities and fix them"), "heavy"],
    ["concurrency + code", project(`find the deadlock in this concurrent queue\n${CODE}`), "heavy"],
    ["memory leak + trace", project(`there is a memory leak in production:\n${TRACE}`), "heavy"],
    ["think hard intent", chat("think hard: is this approach correct?"), "heavy"],
    ["step by step intent", chat("walk me through it step by step"), "heavy"],
    ["large project with hard words", project("optimize the query performance across the codebase", { fileCount: 900 }), "heavy"],
  ])("%s → %s", (_name, input, tier) => {
    const r = scoreDifficulty(input, cfg);
    expect({ tier: r.tier, score: r.score, signals: r.signals.map((s) => s.id) }).toMatchObject({ tier });
  });

  it("explains every point it gives (signals add up to the score)", () => {
    const r = scoreDifficulty(project(`Payments sometimes go out twice. Here's the trace:\n${TRACE}\nfix the race condition`), cfg);
    expect(r.signals.reduce((n, s) => n + s.points, 0)).toBe(r.score);
    expect(r.signals.map((s) => s.id)).toEqual(expect.arrayContaining(["project", "error_trace", "hard_words"]));
    expect(r.signals.find((s) => s.id === "hard_words")!.label).toContain('"race condition"');
    expect(r.workType).toBe("bug fix");
  });

  it("code inside ``` fences is not scanned for words (a variable named `security` is not a hard word)", () => {
    const r = scoreDifficulty(chat("why is this slow?\n```js\nconst security = migrate(performance);\n```"), cfg);
    expect(r.signals.find((s) => s.id === "hard_words")).toBeUndefined();
    expect(r.signals.find((s) => s.id === "code")).toBeDefined();
  });

  it("whole words only: 'this' does not match 'hi', 'prove' does not match 'improve'", () => {
    expect(scoreDifficulty(chat("this one"), cfg).signals.find((s) => s.id === "light_words")).toBeUndefined();
    expect(scoreDifficulty(chat("improve the wording of my email to the landlord"), cfg).signals.find((s) => s.id === "hard_words")).toBeUndefined();
  });
});

describe("unsure: only when no CONTENT signal fired", () => {
  it.each([
    ["Tell me about the Roman empire", chat("Tell me about the Roman empire")],
    ["Is this lock queue correct? (no hard word)", chat("Is my queue correct")],
    ["Bump version (project)", project("Bump version")],
    ["long but neutral", chat("Tell me a story about a dragon who likes gardening and lives near the sea with her friends")],
  ])("%s → unsure", (_n, input) => {
    expect(scoreDifficulty(input, cfg).unsure).toBe(true);
  });

  it.each([
    ["greeting", chat("hi")],
    ["code", chat(CODE)],
    ["trace", chat(TRACE)],
    ["hard word", chat("explain concurrency")],
    ["task category (fix)", project("fix the login")],
    ["intent", chat("think hard about dragons")],
    ["attachment", chat("what is in here", { hasAttachment: true })],
  ])("%s → not unsure", (_n, input) => {
    expect(scoreDifficulty(input, cfg).unsure).toBe(false);
  });
});

describe("config", () => {
  it("missing keys fall back to the built-in defaults; thresholds are configurable", () => {
    const c = loadDifficultyConfig({ thresholds: { heavy: 3 } });
    expect(c.thresholds).toEqual({ standard: DEFAULT_DIFFICULTY.thresholds.standard, heavy: 3 });
    expect(c.points).toEqual(DEFAULT_DIFFICULTY.points);
    expect(scoreDifficulty(project("Fix the bug in the discount calculation"), c).tier).toBe("standard");
    expect(scoreDifficulty(project("fix the deadlock"), c).tier).toBe("heavy"); // 2 + 2 = 4 ≥ 3
  });
});
