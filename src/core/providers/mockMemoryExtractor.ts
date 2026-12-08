import { categorize, isNearDuplicate, words } from "../memory";
import type { CallOptions, ModelProvider, ModelRequest, ModelResponse } from "../types";

// Milestone 16: a deterministic memory extractor for scripted models and tests (no key, no network, $0).
// It understands only a few plain first-person patterns, answers in the same strict JSON contract as a real
// model (ADD / UPDATE(id) / DELETE(id) / NOOP), and never saves temporary task details.

const PATTERNS: { re: RegExp; text: (m: RegExpMatchArray) => string }[] = [
  { re: /\bmy name is ([A-Z][\p{L}'-]+)/u, text: (m) => `Name is ${m[1]}` },
  { re: /\bcall me ([A-Z][\p{L}'-]+)/u, text: (m) => `Likes to be called ${m[1]}` },
  { re: /\b(?:i am|i'm|im) (?:a |an )?(vegetarian|vegan|student|beginner|developer|software engineer|engineer|teacher|designer)\b/i, text: (m) => `Is ${/^[aeiou]/i.test(m[1]) ? "an" : "a"} ${m[1].toLowerCase()}` },
  { re: /\b(?:i )?(?:switched|moved)(?: my [\w\s]{1,30}?)? to ([\w.+#-]+(?: (?!permanently\b|for\b|now\b|instead\b)[\w.+#-]+)?)/i, text: (m) => `Uses ${m[1]} now` },
  { re: /\bi (?:prefer|like|love|enjoy) ([^.,!?\n]{2,50})/i, text: (m) => `Likes ${m[1].trim()}` },
  { re: /\bi (?:use|work with|code in|write) ([^.,!?\n]{2,40})/i, text: (m) => `Uses ${m[1].trim()}` },
  { re: /\b(?:keep|make) (?:your )?(?:answers?|replies|responses) (short|brief|concise|detailed|simple)\b/i, text: (m) => `Wants ${m[1].toLowerCase()} answers` },
  { re: /\bi(?:'m| am) learning ([^.,!?\n]{2,40})/i, text: (m) => `Is learning ${m[1].trim()}` },
];
// Task chatter never becomes memory.
const TEMPORARY = /\b(right now|currently debugging|this (bug|file|error|function)|stuck (on|debugging)|today|at the moment)\b/i;

function section(text: string, tag: string): string {
  return new RegExp(`<${tag}>\\n?([\\s\\S]*?)\\n?</${tag}>`).exec(text)?.[1] ?? "";
}

export class MockMemoryExtractor implements ModelProvider {
  readonly provider = "mock";
  constructor(readonly modelId = "mock-memory-extractor") {}

  async complete(request: ModelRequest, _options?: CallOptions): Promise<ModelResponse> {
    const user = request.messages.find((m) => m.role === "user");
    const body = user && "content" in user ? String(user.content) : "";
    const message = section(body, "message");
    const entries = [...body.matchAll(/^(\d+) \[(\w+)\] (.+)$/gm)].map((m) => ({ id: Number(m[1]), category: m[2], text: m[3] }));
    const leave = new Set((/Entries ([\d, ]+) were just saved/.exec(body)?.[1] ?? "").split(/[,\s]+/).filter(Boolean).map(Number));
    const actions: unknown[] = [];
    for (const sentence of message.split(/(?<=[.!?])\s+|\n+|,\s*(?:btw|and|also)\s+/i)) {
      if (TEMPORARY.test(sentence) && !/\b(switched|moved)\b/i.test(sentence)) continue;
      for (const p of PATTERNS) {
        const m = sentence.match(p.re);
        if (!m) continue;
        const text = p.text(m);
        if (entries.some((e) => isNearDuplicate(e.text, text))) break;
        const category = categorize(text);
        // A change to something already saved in the same category (e.g. another language) is an UPDATE.
        const replaces = /\b(switched|moved)\b/i.test(sentence)
          ? entries.find((e) => !leave.has(e.id) && e.category === category && words(e.text).some((w) => /^(uses|prefers|likes)$/.test(w)))
          : undefined;
        actions.push(replaces ? { op: "UPDATE", id: replaces.id, text: `${text} (was: ${replaces.text})` } : { op: "ADD", category, text });
        break;
      }
    }
    const text = JSON.stringify({ actions: actions.length ? actions : [{ op: "NOOP" }] });
    return { text, toolCalls: [], usage: { inputTokens: Math.ceil(body.length / 3.5), outputTokens: Math.ceil(text.length / 3.5) } };
  }
}
