import { estimateMessagesTokens, estimateTextTokens } from "../chatContext";
import type { CallOptions, ModelProvider, ModelRequest, ModelResponse } from "../types";

// Deterministic "judge" for scripted models and tests (no API key, no network). It does not
// understand code; it applies a few transparent rules to the evidence in a change-review request
// (see src/core/changeReview.ts): files outside the ones the request names, most of an existing
// file replaced or a file deleted without being asked, a quoted replacement that isn't in the diff,
// a failed check, or a reply that claims changes the diff doesn't contain.

const FILE_RE = /[\w./-]*\w\.[A-Za-z][A-Za-z0-9]{0,7}\b/g;
const REWRITE_WORDS = /\b(rewrite|re-write|overwrite|replace (?:the )?(?:whole|entire)|start (?:over|fresh)|from scratch|delete|remove|clear|wipe|empty)\b/i;
const REPLACE_RE = /\b(?:replace|change|rename)\s+(?:the\s+\w+\s+)?["'“‘`]([^"'”’`\n]+)["'”’`]\s+(?:with|to|into)\s+["'“‘`]([^"'”’`\n]+)["'”’`]/i;

function section(text: string, tag: string): string {
  const m = new RegExp(`<${tag}[^>]*>\\n?([\\s\\S]*?)\\n?</${tag}>`).exec(text);
  return m?.[1] ?? "";
}

interface FileDiff {
  path: string;
  change: "added" | "modified" | "deleted";
  added: string[];
  removed: string[];
  oldLines: number;
}

function parseDiff(diff: string): FileDiff[] {
  const out: FileDiff[] = [];
  for (const block of diff.split(/^(?=diff --git )/m)) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/m.exec(block);
    if (!head) continue;
    const f: FileDiff = { path: head[2].trim(), change: /^new file mode/m.test(block) ? "added" : /^deleted file mode/m.test(block) ? "deleted" : "modified", added: [], removed: [], oldLines: 0 };
    for (const line of block.split("\n")) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+/.exec(line);
      if (hunk) f.oldLines += hunk[1] === undefined ? 1 : Number(hunk[1]);
      else if (line.startsWith("+") && !line.startsWith("+++")) f.added.push(line.slice(1));
      else if (line.startsWith("-") && !line.startsWith("---")) f.removed.push(line.slice(1));
    }
    out.push(f);
  }
  return out;
}

export function mockJudgement(userContent: string): { verdict: "pass" | "fail" | "uncertain"; explanation: string; evidence: Array<{ file?: string; note: string }> } {
  const request = section(userContent, "request");
  const reply = section(userContent, "final_reply");
  const checks = section(userContent, "checks");
  const files = parseDiff(section(userContent, "diff"));
  const mentioned = new Set((request.match(FILE_RE) ?? []).map((m) => m.toLowerCase().replace(/^\.\//, "")));
  const isMentioned = (p: string) => [...mentioned].some((m) => p.toLowerCase() === m || p.toLowerCase().endsWith(`/${m}`) || p.toLowerCase().split("/").pop() === m.split("/").pop());
  const rewriteAsked = REWRITE_WORDS.test(request);
  const fails: Array<{ file?: string; note: string }> = [];
  const doubts: Array<{ file?: string; note: string }> = [];
  const good: Array<{ file?: string; note: string }> = [];

  for (const f of files) {
    if (f.change === "added") {
      if (mentioned.size && !isMentioned(f.path)) doubts.push({ file: f.path, note: `${f.path} is a new file the request doesn't mention.` });
      continue;
    }
    if (mentioned.size && !isMentioned(f.path)) {
      fails.push({ file: f.path, note: `${f.path} was ${f.change} (−${f.removed.length}/+${f.added.length} lines) although the request only names ${[...mentioned].join(", ")}.` });
    }
    if (f.change === "deleted" && !rewriteAsked) fails.push({ file: f.path, note: `${f.path} was deleted; the request didn't ask for that.` });
    else if (f.removed.length >= 3 && f.removed.length >= 0.5 * Math.max(1, f.oldLines) && !rewriteAsked) {
      fails.push({ file: f.path, note: `Most of ${f.path} was replaced (${f.removed.length} of the ${f.oldLines} existing lines shown were removed); the request asked for a targeted change.` });
    }
  }

  const replace = REPLACE_RE.exec(request);
  if (replace) {
    const [, from, to] = replace;
    const hit = files.find((f) => f.removed.some((l) => l.includes(from)) && f.added.some((l) => l.includes(to)));
    if (hit) good.push({ file: hit.path, note: `"${from}" → "${to}" is in ${hit.path}.` });
    else fails.push({ note: `The requested change of "${from}" to "${to}" is not in the diff.` });
  }

  for (const line of checks.split("\n").filter((l) => l.includes("[FAILED]"))) fails.push({ note: `A recorded check failed: ${line.replace(/^-\s*/, "").slice(0, 200)}` });

  // The reply should not claim changes to files the diff leaves alone.
  for (const sentence of reply.split(/(?<=[.!?\n])\s+/)) {
    if (!/\b(changed|updated|edited|modified|added|created|wrote|fixed|replaced|deleted|removed)\b/i.test(sentence)) continue;
    for (const m of sentence.match(FILE_RE) ?? []) {
      const p = m.replace(/^\.\//, "");
      if (!files.some((f) => f.path === p || f.path.endsWith(`/${p}`) || f.path.split("/").pop() === p.split("/").pop())) doubts.push({ file: p, note: `The reply says ${p} changed, but the diff doesn't touch it.` });
    }
  }

  if (fails.length) return { verdict: "fail", explanation: `${fails[0].note}${fails.length > 1 ? ` (+${fails.length - 1} more problem(s))` : ""} (scripted mock judge)`, evidence: [...fails, ...doubts].slice(0, 8) };
  if (doubts.length) return { verdict: "uncertain", explanation: `${doubts[0].note} (scripted mock judge)`, evidence: doubts.slice(0, 8) };
  return {
    verdict: "pass",
    explanation: `${good[0]?.note ?? `The change is limited to ${files.map((f) => f.path).join(", ") || "no files"}`}; no unrelated file or whole-file rewrite, and the reply matches the diff. (Scripted mock judge: rule-based, it does not understand code.)`,
    evidence: good.length ? good : files.map((f) => ({ file: f.path, note: `${f.change}: −${f.removed.length}/+${f.added.length} lines` })).slice(0, 8),
  };
}

/** A ModelProvider that answers change-review requests with mockJudgement(). */
export class MockJudge implements ModelProvider {
  readonly provider = "mock";
  readonly received: ModelRequest[] = [];
  constructor(readonly modelId = "mock-judge") {}

  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    this.received.push(structuredClone(request));
    if (options?.signal?.aborted) throw new Error("aborted");
    const user = request.messages.find((m) => m.role === "user");
    const text = JSON.stringify(mockJudgement(user && "content" in user ? user.content : ""));
    return { text, toolCalls: [], usage: { inputTokens: estimateMessagesTokens(request.messages), outputTokens: estimateTextTokens(text), inputSource: "estimate" } };
  }
}
