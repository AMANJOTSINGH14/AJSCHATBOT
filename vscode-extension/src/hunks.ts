import { diffArrays } from "diff";

// Milestone 19: "Apply part…": the agent's change to one text file, split into blocks (hunks) you
// can apply one by one. Pure functions (unit-tested without VS Code). Lines keep their own ending,
// so a file without a final newline needs no special case. Texts are compared with LF line endings;
// the caller converts the result back to the document's own line endings.

export interface Hunk {
  index: number;
  /** 1-based line in the turn's version where the block starts (for a pure insertion: the line it goes before). */
  line: number;
  removed: string[];
  added: string[];
}

const lf = (s: string) => s.replace(/\r\n/g, "\n");
const lines = (s: string): string[] => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];

type Part = { kind: "same"; lines: string[] } | { kind: "change"; hunk: Hunk };

function parts(base: string, agent: string): Part[] {
  const out: Part[] = [];
  let line = 1;
  let pending: Hunk | null = null;
  const flush = () => {
    if (pending) out.push({ kind: "change", hunk: pending });
    pending = null;
  };
  for (const c of diffArrays(lines(lf(base)), lines(lf(agent)))) {
    if (!c.added && !c.removed) {
      flush();
      out.push({ kind: "same", lines: c.value });
      line += c.value.length;
      continue;
    }
    pending ??= { index: 0, line, removed: [], added: [] };
    if (c.removed) {
      pending.removed.push(...c.value);
      line += c.value.length;
    } else pending.added.push(...c.value);
  }
  flush();
  let i = 0;
  for (const p of out) if (p.kind === "change") p.hunk.index = i++;
  return out;
}

/** The blocks that differ between the turn's version (base) and the agent's version. */
export function hunksOf(base: string, agent: string): Hunk[] {
  return parts(base, agent).flatMap((p) => (p.kind === "change" ? [p.hunk] : []));
}

/** The turn's version with only the chosen blocks applied (LF line endings). */
export function applyHunks(base: string, agent: string, chosen: Iterable<number>): string {
  const take = new Set(chosen);
  return parts(base, agent)
    .map((p) => (p.kind === "same" ? p.lines.join("") : (take.has(p.hunk.index) ? p.hunk.added : p.hunk.removed).join("")))
    .join("");
}

/** One line for a picker: where, how many lines, and the first changed line. */
export function describeHunk(h: Hunk): { label: string; detail: string } {
  const span = h.removed.length ? `lines ${h.line}–${h.line + h.removed.length - 1}` : `before line ${h.line}`;
  const first = (h.added[0] ?? h.removed[0] ?? "").replace(/\n$/, "").trim();
  return {
    label: `${h.removed.length && h.added.length ? "Change" : h.added.length ? "Add" : "Remove"} ${span} (−${h.removed.length} +${h.added.length})`,
    detail: `${h.added.length ? "+" : "−"} ${first.length > 90 ? `${first.slice(0, 90)}…` : first}`,
  };
}
