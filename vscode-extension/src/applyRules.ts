// Milestone 17: the Apply contract, as a pure function (unit-tested without VS Code).
//
// Every decision compares YOUR file now (the open editor's text, unsaved edits included, or the file
// on disk) with the turn's frozen starting version (baseKey) and the agent's version (agentKey).
// Content keys treat CRLF and LF as equal (see src/core/contentKey.ts). Nothing is ever merged.

export type ChangeKind = "added" | "modified" | "deleted";

export interface FileFacts {
  path: string;
  change: ChangeKind;
  binary: boolean;
  /** null = the file didn't exist when the turn started (the agent created it). */
  baseKey: string | null;
  /** null = the agent deleted it. */
  agentKey: string | null;
  /** Your version now: null = no such file (on disk or open). */
  currentKey: string | null;
  /** The file is open in an editor with unsaved changes. */
  dirty: boolean;
  /** The agent's version decodes as UTF-8 text (only then can it go into a text edit). */
  agentIsUtf8: boolean;
}

export type Decision =
  | { action: "text_edit" }
  | { action: "create" }
  | { action: "delete" }
  | { action: "already_applied" }
  | { action: "conflict"; reason: string }
  | { action: "not_applied"; reason: string };

export function decide(f: FileFacts): Decision {
  if (f.currentKey === f.agentKey) return { action: "already_applied" };
  if (f.binary || (f.agentKey !== null && !f.agentIsUtf8)) {
    return { action: "not_applied", reason: f.binary ? "Binary file: Runback never applies binary files; copy it yourself if you want it." : "Not UTF-8 text: Runback only applies UTF-8 text files." };
  }
  switch (f.change) {
    case "modified":
      if (f.currentKey === f.baseKey) return { action: "text_edit" };
      if (f.currentKey === null) return { action: "conflict", reason: "You deleted this file after the turn started." };
      return { action: "conflict", reason: f.dirty ? "You have unsaved edits in this file that the agent didn't see." : "You changed this file after the turn started." };
    case "added":
      if (f.currentKey === null) return { action: "create" };
      return { action: "conflict", reason: "A file with this name now exists in your folder." };
    case "deleted":
      if (f.dirty) return { action: "conflict", reason: "This file is open with unsaved edits." };
      if (f.currentKey === f.baseKey) return { action: "delete" };
      return { action: "conflict", reason: "You changed this file after the turn started." };
  }
}

export interface PlanItem {
  path: string;
  decision: Decision;
}

/** Order: all text edits first (one all-or-nothing edit), then creates, then deletes; the rest is reported. */
export function plan(files: FileFacts[]): { textEdits: string[]; creates: string[]; deletes: string[]; already: string[]; conflicts: PlanItem[]; notApplied: PlanItem[] } {
  const out = { textEdits: [] as string[], creates: [] as string[], deletes: [] as string[], already: [] as string[], conflicts: [] as PlanItem[], notApplied: [] as PlanItem[] };
  for (const f of files) {
    const d = decide(f);
    if (d.action === "text_edit") out.textEdits.push(f.path);
    else if (d.action === "create") out.creates.push(f.path);
    else if (d.action === "delete") out.deletes.push(f.path);
    else if (d.action === "already_applied") out.already.push(f.path);
    else if (d.action === "conflict") out.conflicts.push({ path: f.path, decision: d });
    else out.notApplied.push({ path: f.path, decision: d });
  }
  return out;
}

/** True when the bytes are valid UTF-8. */
export function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The agent's text in the document's own line endings, as ONE replacement of only the part that
 * differs, so your cursor, folds and scroll position elsewhere in the file stay put.
 * Never splits a CRLF pair or a surrogate pair. null when nothing differs.
 */
export function smallestEdit(current: string, agent: string, eol: "lf" | "crlf"): { start: number; end: number; text: string } | null {
  let next = agent.replace(/\r\n/g, "\n");
  if (eol === "crlf") next = next.replace(/\n/g, "\r\n");
  if (next === current) return null;
  const min = Math.min(current.length, next.length);
  let p = 0;
  while (p < min && current.charCodeAt(p) === next.charCodeAt(p)) p++;
  if (p > 0 && (current[p - 1] === "\r" || isHigh(current.charCodeAt(p - 1)))) p--;
  let s = 0;
  while (s < min - p && current.charCodeAt(current.length - 1 - s) === next.charCodeAt(next.length - 1 - s)) s++;
  const first = current.length - s; // first index of the shared ending
  if (s > 0 && ((current[first] === "\n" && current[first - 1] === "\r") || isLow(current.charCodeAt(first)))) s--;
  return { start: p, end: current.length - s, text: next.slice(p, next.length - s) };
}
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Rough token estimate, the same rule the engine uses (~3.5 characters per token). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}
