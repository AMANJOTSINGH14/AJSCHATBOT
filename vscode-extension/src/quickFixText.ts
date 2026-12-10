// Milestone 21: the message "Fix with Runback" sends for one reported problem. Pure (unit-tested
// without VS Code): the file, the line, the problem as VS Code reports it, and the numbered lines
// around it, so the model needs no other editor context.

export interface ProblemFacts {
  /** The file, relative to the folder ("src/a.js"). */
  rel: string;
  /** 1-based line of the problem. */
  line: number;
  severity: "error" | "warning";
  message: string;
  /** Who reported it (eslint, ts, …) and its code, if given. */
  source?: string;
  code?: string;
  /** The whole file's text as the editor has it. */
  text: string;
}

/** Lines shown around the problem (before and after). */
export const CONTEXT_LINES = 3;
const MAX_LINE_CHARS = 400;

export function quickFixMessage(p: ProblemFacts): string {
  const lines = p.text.split(/\r?\n/);
  const at = Math.min(Math.max(p.line, 1), Math.max(lines.length, 1));
  const from = Math.max(1, at - CONTEXT_LINES);
  const to = Math.min(lines.length, at + CONTEXT_LINES);
  const width = String(to).length;
  const excerpt = lines
    .slice(from - 1, to)
    .map((l, i) => {
      const n = from + i;
      const body = l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l;
      return `${n === at ? ">" : " "} ${String(n).padStart(width)} | ${body}`;
    })
    .join("\n");
  const who = [p.source, p.code].filter(Boolean).join(" ");
  const problem = p.message.replace(/\s+/g, " ").trim();
  return [
    `Fix this problem in ${p.rel}, line ${at}: ${p.severity}: ${problem}${who ? ` (${who})` : ""}.`,
    "Change only what's needed to fix it and keep everything else as it is.",
    "",
    `Lines ${from}–${to} of ${p.rel} (> marks line ${at}):`,
    "```",
    excerpt,
    "```",
  ].join("\n");
}

/** A short label for the Quick Fix menu. */
export function quickFixTitle(message: string): string {
  const one = message.replace(/\s+/g, " ").trim();
  return `Fix with Runback: ${one.length > 60 ? `${one.slice(0, 57)}…` : one}`;
}
