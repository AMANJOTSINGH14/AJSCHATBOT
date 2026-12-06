import { estimateMessagesTokens, estimateTextTokens } from "../chatContext";
import { ProviderError, type CallOptions, type ModelProvider, type ModelRequest, type ModelResponse } from "../types";

// Deterministic stand-in for a model writing the chat summary (Milestone 10). Used for
// scripted mock models and in tests: no network, $0. It is extractive: every user message
// and AJS reply becomes one line (oldest first), and when over the word limit the OLDEST
// lines are dropped first, so later corrections and decisions survive. It also behaves like a
// provider with a context window: larger requests are rejected as "too long".
// Milestone 12: it also keeps "Current decisions" and "Open questions" by fixed rules, standing in
// for what a real model is instructed to do (see summaryInstructions()).

export class MockSummarizer implements ModelProvider {
  readonly provider = "mock";
  readonly received: ModelRequest[] = [];

  constructor(
    readonly modelId = "mock-summarizer",
    /** Reject requests above this many (estimated) input tokens, like a real context window. */
    private readonly maxInputTokens = Number.POSITIVE_INFINITY,
    /** Test hook: fail or misbehave on chosen calls. */
    private readonly behave?: (call: number, request: ModelRequest) => ModelResponse | Error | undefined,
  ) {}

  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    this.received.push(structuredClone(request));
    if (options?.signal?.aborted) throw new Error("aborted");
    const inputTokens = estimateMessagesTokens(request.messages);
    if (inputTokens > this.maxInputTokens) {
      throw new ProviderError(`prompt is too long: ${inputTokens} tokens > ${this.maxInputTokens} maximum`, "context_overflow", 400);
    }
    const custom = this.behave?.(this.received.length, request);
    if (custom instanceof Error) throw custom;
    if (custom) return custom;
    const text = mockSummary(request);
    return { text, toolCalls: [], usage: { inputTokens, outputTokens: estimateTextTokens(text), inputSource: "estimate" } };
  }
}

const LOG_HEADER = "## Conversation so far (mock summary; oldest first, later user decisions replace earlier ones)";
const DECISIONS_HEADER = "## Current decisions (user)";
const QUESTIONS_HEADER = "## Open questions";
const DECISION_VERBS = /^(use|keep|add|store|deploy|build|write|make|choose|go|prefer|switch|run|call|name|target|support|drop|remove|ship|host)\b/i;
const CORRECTION = /^(actually|instead|correction|no|wait|change of plan|scratch that)\b[,:]?\s*/i;

/** Lines under one "## " heading of a summary. */
function sectionLines(text: string, header: string): string[] {
  const start = text.indexOf(header);
  if (start < 0) return [];
  const rest = text.slice(start + header.length);
  const end = rest.search(/\n## /);
  return (end < 0 ? rest : rest.slice(0, end))
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2));
}

/**
 * An imperative user sentence ("Use PostgreSQL and keep daily backups") is a decision made of
 * clauses; a later clause with the same verb replaces only that clause ("Actually, use SQLite" →
 * "Use SQLite", while "Keep daily backups" stays). A question is never a decision: it goes to the
 * open questions, and the current decision stays.
 */
function applyUserMessage(text: string, decisions: string[], questions: string[]): void {
  for (const raw of text.split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = raw.trim();
    if (!sentence) continue;
    if (sentence.endsWith("?")) {
      if (!questions.includes(sentence)) questions.push(sentence);
      continue;
    }
    const body = sentence.replace(CORRECTION, "").replace(/^decision:\s*/i, "").replace(/[.!]+$/, "");
    const clauses = body
      .split(/\s*(?:;|,? and )\s*/i)
      .map((c) => c.trim())
      .filter(Boolean);
    if (!clauses.length || !DECISION_VERBS.test(clauses[0])) continue;
    for (const clause of clauses) {
      const verb = clause.split(/\s+/)[0].toLowerCase();
      const at = decisions.findIndex((d) => d.split(/\s+/)[0].toLowerCase() === verb);
      const decided = clause[0].toUpperCase() + clause.slice(1);
      if (at >= 0) decisions[at] = decided;
      else decisions.push(decided);
      // A decision answers an open question about the same thing.
      const object = clause.toLowerCase().split(/\s+/).slice(1).join(" ");
      for (let q = questions.length - 1; q >= 0; q--) if (object && questions[q].toLowerCase().includes(object)) questions.splice(q, 1);
    }
  }
}

/** The deterministic summary for a summary request (see chatContext.summaryRequest). */
export function mockSummary(request: ModelRequest): string {
  const system = request.messages.find((m) => m.role === "system")?.content ?? "";
  const user = request.messages.find((m) => m.role === "user")?.content ?? "";
  const words = Number(/at most (\d+) words/i.exec(system)?.[1] ?? 200);
  const previous = /<<<summary\n([\s\S]*?)\nsummary>>>/.exec(user)?.[1] ?? "";
  const decisions = sectionLines(previous, DECISIONS_HEADER);
  const questions = sectionLines(previous, QUESTIONS_HEADER);
  // The running log: the previous summary's log section (or, for older summaries, all its "- " lines).
  const lines = (previous.includes(LOG_HEADER) ? sectionLines(previous, LOG_HEADER) : previous.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2))).map((l) => `- ${l}`);
  const body = user.slice(user.indexOf("NEW MESSAGES TO MERGE"));
  const items = [...body.matchAll(/<<<([^>\n]+)>>>\n([\s\S]*?)(?=\n<<<[^>\n]+>>>\n|$)/g)];
  const one = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);
  for (const [, label, text] of items) {
    const userText = /USER:\n([\s\S]*?)(?:\nAJS:\n|$)/.exec(text)?.[1];
    const reply = /\nAJS:\n([\s\S]*)$/.exec(text)?.[1];
    if (userText !== undefined || reply !== undefined) {
      if (userText?.trim()) {
        lines.push(`- (${label}) User: ${one(userText, 160)}`);
        applyUserMessage(userText, decisions, questions);
      }
      if (reply?.trim()) lines.push(`- (${label}) AJS suggested: ${one(reply, 100)}`);
    } else if (text.trim()) {
      // A continuation part, an earlier summary being condensed, or imported context (exported Markdown).
      for (const m of text.matchAll(/^#{2,4} Message \d+ · User\n+([\s\S]*?)(?=\n#{2,4} |$)/gm)) applyUserMessage(m[1], decisions, questions);
      for (const d of sectionLines(text, DECISIONS_HEADER)) if (!decisions.includes(d)) decisions.push(d);
      for (const q of sectionLines(text, QUESTIONS_HEADER)) if (!questions.includes(q)) questions.push(q);
      const logPart = text.includes("## ") ? sectionLines(text, LOG_HEADER) : text.split("\n").filter((x) => x.trim()).map((l) => l.replace(/^- /, ""));
      for (const l of logPart) lines.push(/^\(/.test(l) ? `- ${l}` : `- (${label}) ${one(l, 160)}`);
    }
  }
  const head = [...(decisions.length ? [DECISIONS_HEADER, ...decisions.map((d) => `- ${d}`)] : []), ...(questions.length ? [QUESTIONS_HEADER, ...questions.map((q) => `- ${q}`)] : [])];
  const render = () => [...head, LOG_HEADER, ...lines].join("\n");
  const count = () => render().split(/\s+/).length;
  // Over the limit: drop the oldest ORDINARY log lines first; user decisions and corrections are kept longest.
  const key = /\b(decision|decided|decide|correction|instead|actually|must|never|always|don't|do not|rule)\b/i;
  while (lines.length > 1 && count() > words) {
    const i = lines.findIndex((l) => !(/\) User: /.test(l) && key.test(l)));
    lines.splice(i >= 0 ? i : 0, 1);
  }
  if (count() > words && lines.length) lines[0] = lines[0].split(/\s+/).slice(0, Math.max(5, words - 15)).join(" ");
  return render();
}
