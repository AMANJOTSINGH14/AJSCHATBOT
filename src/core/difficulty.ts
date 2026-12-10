// Difficulty scoring for Auto routing (Milestone 15). Local and deterministic: no model is
// called. Read scoreDifficulty() first.
//
// Every signal adds or removes points; the total picks a tier (light / standard / heavy).
// The points, thresholds and word lists live in config/routing.json ("difficulty") so they
// can be tuned without code changes; DEFAULT_DIFFICULTY below is the fallback.
//
// "unsure" means none of the CONTENT signals fired (no hard/light words, no code, no error
// trace, no attachment, no explicit intent, no recognisable task category). Only then may
// Auto ask a small model to break the tie (see the worker's tie-breaker).

import { classifyTask, type Classification } from "./classify";
import type { Tier } from "./models";

export interface DifficultyInput {
  message: string;
  /** "Just chat" (no project, no tools). */
  chatOnly: boolean;
  hasAttachment?: boolean;
  /** Files in the project the run works on (0 / undefined for chats). */
  fileCount?: number;
  /** Pinned rules for this turn. */
  ruleCount?: number;
  /** Earlier turns in this chat. */
  historyTurns?: number;
  /** The previous turn of this chat failed or its checks failed. */
  previousFailed?: boolean;
  /** The user asked for Team mode. */
  team?: boolean;
  /** Milestone 21: "Fix with Runback" on one reported problem in VS Code: light work unless the message asks for depth. */
  quickFix?: boolean;
}

export interface DifficultyConfig {
  thresholds: { standard: number; heavy: number };
  points: {
    project: number;
    codeBlock: number;
    errorTrace: number;
    attachment: number;
    largeProject: number;
    longMessage: number;
    veryLongMessage: number;
    shortChatMessage: number;
    rules: number;
    team: number;
    previousFailed: number;
    longHistory: number;
    heavyWord: number;
    heavyWordCap: number;
    lightWord: number;
  };
  largeProjectFiles: number;
  longMessageWords: number;
  veryLongMessageWords: number;
  shortMessageWords: number;
  longHistoryTurns: number;
  heavyWords: string[];
  lightWords: string[];
  heavyIntent: string[];
  lightIntent: string[];
}

export const DEFAULT_DIFFICULTY: DifficultyConfig = {
  thresholds: { standard: 2, heavy: 6 },
  points: {
    project: 2,
    codeBlock: 3,
    errorTrace: 3,
    attachment: 1,
    largeProject: 2,
    longMessage: 2,
    veryLongMessage: 3,
    shortChatMessage: -1,
    rules: 1,
    team: 2,
    previousFailed: 2,
    longHistory: 1,
    heavyWord: 2,
    heavyWordCap: 4,
    lightWord: -2,
  },
  largeProjectFiles: 200,
  longMessageWords: 150,
  veryLongMessageWords: 400,
  shortMessageWords: 12,
  longHistoryTurns: 12,
  heavyWords: [
    "architecture", "architect", "redesign", "system design", "concurrency", "concurrent", "race condition",
    "deadlock", "thread-safe", "thread safe", "lock-free", "security", "vulnerability", "exploit", "authentication",
    "encryption", "migrate", "migration", "optimize", "optimise", "performance", "scalability", "scalable",
    "distributed", "algorithm", "prove", "proof", "memory leak", "root cause", "across the codebase",
    "whole codebase", "multi-file", "production", "data loss", "corruption",
  ],
  lightWords: [
    "hi", "hello", "hey", "thanks", "thank you", "what is", "what's", "define", "definition", "meaning of",
    "translate", "rephrase", "reword", "spell", "spelling", "typo", "grammar", "summarize", "summarise",
    "tldr", "synonym", "example of",
  ],
  heavyIntent: ["think hard", "think carefully", "think deeply", "be thorough", "deep dive", "take your time", "step by step"],
  lightIntent: ["quick answer", "quick question", "briefly", "short answer", "tl;dr", "one line", "in one sentence", "just tell me"],
};

export interface DifficultySignal {
  id: string;
  label: string;
  points: number;
  /** Content signals say something about the request itself; context signals (project size, history…) don't. */
  kind: "content" | "context";
}

export interface DifficultyResult {
  tier: Tier;
  score: number;
  signals: DifficultySignal[];
  /** The user said it explicitly ("think hard" / "quick answer"); overrides the score. */
  intent: "heavy" | "light" | null;
  /** No content signal fired: the rules can't tell. Auto may ask a small model (tie-breaker). */
  unsure: boolean;
  /** What kind of work this looks like (shown on the routing badge). */
  workType: string;
  classification: Classification;
}

export function loadDifficultyConfig(raw: unknown): DifficultyConfig {
  const r = (raw ?? {}) as Partial<DifficultyConfig>;
  return {
    ...DEFAULT_DIFFICULTY,
    ...r,
    thresholds: { ...DEFAULT_DIFFICULTY.thresholds, ...(r.thresholds ?? {}) },
    points: { ...DEFAULT_DIFFICULTY.points, ...(r.points ?? {}) },
  };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole-word / whole-phrase matches, case-insensitive. */
function matches(text: string, phrases: string[]): string[] {
  const found: string[] = [];
  for (const p of phrases) {
    const re = new RegExp(`(^|[^a-z0-9])${escape(p.toLowerCase())}($|[^a-z0-9])`);
    if (re.test(text)) found.push(p);
  }
  return found;
}

const CODE_FENCE = /```[\s\S]*?```/g;
/** Typical stack-trace / error-output lines in common languages. */
const TRACE_PATTERNS = [
  /^\s+at\s+\S+.*\(?[\w./\\-]+:\d+(:\d+)?\)?\s*$/m, // JS/Java: "    at foo (file.js:12:5)"
  /Traceback \(most recent call last\)/, // Python
  /^\s*File "[^"]+", line \d+/m, // Python frame
  /\b[A-Z][A-Za-z]*(Error|Exception)\b[:(]/, // TypeError: …, NullPointerException(
  /\bpanic: /, // Go
  /\bsegmentation fault\b/i,
  /^error(\[E\d+\])?: /m, // Rust / compilers
  /\bERR!|npm ERR!/,
];

export function scoreDifficulty(input: DifficultyInput, config: DifficultyConfig = DEFAULT_DIFFICULTY): DifficultyResult {
  const P = config.points;
  const signals: DifficultySignal[] = [];
  const add = (id: string, label: string, points: number, kind: DifficultySignal["kind"]) => {
    if (points !== 0) signals.push({ id, label, points, kind });
  };
  const raw = input.message ?? "";
  const codeBlocks = raw.match(CODE_FENCE) ?? [];
  const prose = raw.replace(CODE_FENCE, " ");
  const text = prose.toLowerCase();
  const words = (prose.match(/\S+/g) ?? []).length;

  // ---- context ------------------------------------------------------------------
  if (!input.chatOnly) add("project", "works on a project (files, tools, checks)", P.project, "context");
  if ((input.fileCount ?? 0) >= config.largeProjectFiles) add("large_project", `large project (${input.fileCount} files)`, P.largeProject, "context");
  if ((input.ruleCount ?? 0) >= 2) add("rules", `${input.ruleCount} pinned rules`, P.rules, "context");
  if (input.team) add("team", "Team mode (planner, coder, tests, reviewer)", P.team, "context");
  if (input.previousFailed) add("previous_failed", "the previous turn failed", P.previousFailed, "context");
  if ((input.historyTurns ?? 0) >= config.longHistoryTurns) add("long_history", `long chat (${input.historyTurns} earlier turns)`, P.longHistory, "context");
  if (words >= config.veryLongMessageWords) add("very_long", `very long message (${words} words)`, P.veryLongMessage, "context");
  else if (words >= config.longMessageWords) add("long", `long message (${words} words)`, P.longMessage, "context");

  // ---- content ------------------------------------------------------------------
  if (codeBlocks.length) add("code", `contains code (${codeBlocks.length} block${codeBlocks.length > 1 ? "s" : ""})`, P.codeBlock, "content");
  if (TRACE_PATTERNS.some((re) => re.test(raw))) add("error_trace", "contains an error message or stack trace", P.errorTrace, "content");
  if (input.hasAttachment) add("attachment", "has an image or PDF attached", P.attachment, "content");
  const heavy = matches(text, config.heavyWords);
  if (heavy.length) add("hard_words", `hard-work words: ${heavy.map((w) => `"${w}"`).join(", ")}`, Math.min(P.heavyWordCap, heavy.length * P.heavyWord), "content");
  const light = matches(text, config.lightWords);
  if (light.length) add("light_words", `light-work words: ${light.map((w) => `"${w}"`).join(", ")}`, P.lightWord, "content");

  const heavyIntent = matches(text, config.heavyIntent);
  const lightIntent = matches(text, config.lightIntent);
  const intent: DifficultyResult["intent"] = heavyIntent.length ? "heavy" : lightIntent.length || input.quickFix ? "light" : null;
  if (heavyIntent.length) signals.push({ id: "intent", label: `you asked for depth: "${heavyIntent[0]}"`, points: 0, kind: "content" });
  else if (lightIntent.length) signals.push({ id: "intent", label: `you asked for a quick answer: "${lightIntent[0]}"`, points: 0, kind: "content" });
  else if (input.quickFix) signals.push({ id: "quick_fix", label: "a quick fix of one reported problem (Fix with Runback)", points: 0, kind: "content" });

  // A short chat message counts as lighter only when nothing else pointed upward
  // (a short "how do I do this migration?" or "still broken" after a failure is not light work).
  if (input.chatOnly && words < config.shortMessageWords && !signals.some((s) => s.points > 0)) {
    add("short", `short message (${words} words)`, P.shortChatMessage, "context");
  }

  const classification = classifyTask(prose);
  const score = signals.reduce((n, s) => n + s.points, 0);
  const byScore: Tier = score >= config.thresholds.heavy ? "heavy" : score >= config.thresholds.standard ? "standard" : "light";
  const tier: Tier = intent ?? byScore;
  const unsure = !signals.some((s) => s.kind === "content") && classification.category === "other";
  const workType = classification.category !== "other" ? classification.label : input.chatOnly ? "conversation" : "general project work";
  return { tier, score, signals, intent, unsure, workType, classification };
}

export function tierIndex(t: Tier): number {
  return t === "light" ? 0 : t === "standard" ? 1 : 2;
}
export function tierAt(i: number): Tier {
  return i <= 0 ? "light" : i === 1 ? "standard" : "heavy";
}
