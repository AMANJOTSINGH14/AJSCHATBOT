import fs from "node:fs";
import path from "node:path";
import type { PreToolHook } from "./hooks";
import { normaliseRelPath } from "./paths";
import { isFileWrite } from "./tools";
import type { ToolCall } from "./types";
import { hashFile, walkFiles } from "./workspace";

// The pinned constraint ledger. Read buildLedger() and constraintHook() first.
//
// Rules the user states ("Do not edit legacy/.") are extracted locally, kept in
// their exact original wording with their source, and stored OUTSIDE the
// conversation. They are re-inserted into every model request (including after
// a context rollover) from the ledger itself, never from a summary, and they are
// enforced by the harness on every write path:
//   - write_file / edit_file      → denied by a pre-tool hook (attempt recorded)
//   - commands (generated code)   → protected paths are mounted read-only in the
//                                    sandbox, and any change that still appears is
//                                    reverted from the baseline (and recorded)
// Rules that name no file or folder can't be enforced mechanically; they are
// labelled "advisory" and shown to the model, and the UI says so.

export interface Constraint {
  /** Stable id shown in the UI and in denial messages, e.g. "K1". */
  id: string;
  /** Exact original wording, unchanged. */
  text: string;
  /** "lock": a file or folder locked for the agent in VS Code (Milestone 20), added fresh to every turn. */
  source: "task" | "rules" | "lock";
  /** no_write: no file at these paths may be created, changed or deleted. */
  kind: "no_write" | "advisory";
  /** Normalised paths; directories end with "/". */
  paths: string[];
  /** How the harness interprets the rule, in plain words. */
  interpreted: string;
  enforcement: "enforced" | "advisory";
  /** Ambiguities or limits the user should know about. */
  notes: string[];
}

export interface BlockedAttempt {
  constraintId: string;
  /** "tool": a write_file/edit_file call was denied. "command": a subprocess change was reverted. "mount": a subprocess write hit the read-only mount. */
  via: "tool" | "command" | "mount";
  tool: string;
  callId: string;
  paths: string[];
  detail: string;
}

// "(?:[^.!?\n]|\.(?=\S))*?" = within one sentence; a dot inside a path ("src/a.js") doesn't end it.
const PROHIBITION =
  /\b(do not|don't|dont|never|must not|mustn't|should not|shouldn't|may not|cannot|can't|no)\b(?:[^.!?\n]|\.(?=\S))*?\b(edit|edits|editing|modify|modifying|change|changes|changing|touch|touching|write|writing|alter|delete|remove|rename|overwrite|create|add|put)\b/i;
const KEEP = /\b(leave|keep)\b(?:[^.!?\n]|\.(?=\S))*?\b(unchanged|untouched|alone|as is|as-is|intact|unmodified)\b/i;
const READ_ONLY = /\bread[- ]only\b/i;
const OBLIGATION = /\b(must|should|never|always|only|avoid|without|do not|don't|keep|leave|preserve|compatib\w*)\b/i;
const EXCEPTION = /\b(unless|except|other than|apart from)\b/i;
const READ_RESTRICTION = /\b(do not|don't|never)\b(?:[^.!?\n]|\.(?=\S))*?\b(read|open|look at|view|access)\b/i;
const PATH_TOKEN = /(?:^|[\s"'`(\[])((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]*)*\/?)(?=$|[\s"'`)\],;:!?]|\.(?:\s|$))/g;

/** Split text into sentences, keeping each sentence's exact wording (including its final punctuation). */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    // A sentence ends at . ! or ? followed by whitespace or the end of the line,
    // so "legacy/." and "src/a.js" stay intact.
    let buf = "";
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      buf += ch;
      const next = line[i + 1];
      if (/[.!?]/.test(ch) && (next === undefined || /\s/.test(next))) {
        if (buf.trim()) out.push(buf.trim());
        buf = "";
      }
    }
    if (buf.trim()) out.push(buf.trim());
  }
  return out.map((s) => s.replace(/^[-*•]\s+|^\d+[.)]\s+/, "")).filter((s) => s.length > 0);
}

/** Path-like tokens in a sentence: contain a slash, or look like a file name with an extension. */
export function pathTokens(sentence: string): string[] {
  const found = new Set<string>();
  for (const m of sentence.matchAll(PATH_TOKEN)) {
    let t = m[1].replace(/[.,;:]+$/, (s) => (s.startsWith("/") ? s : ""));
    t = t.replace(/^\.\//, "");
    if (!t || t === "/" || t.startsWith("../") || t.startsWith("/")) continue;
    const isDir = t.endsWith("/");
    const hasSlash = t.includes("/");
    const looksLikeFile = /^[\w@-][\w@.-]*\.[A-Za-z0-9]{1,8}$/.test(t.split("/").pop() ?? "");
    if (!isDir && !hasSlash && !looksLikeFile) continue;
    if (/^(e\.g|i\.e|etc|vs|a\.m|p\.m)\.?$/i.test(t)) continue;
    if (/^https?:/i.test(t)) continue;
    found.add(t);
  }
  return [...found];
}

function normaliseRulePath(token: string, workspaceRoot: string | null): string {
  const isDir = token.endsWith("/");
  const p = normaliseRelPath(token.replace(/\/+$/, ""));
  if (isDir) return `${p}/`;
  if (workspaceRoot) {
    try {
      if (fs.statSync(path.join(workspaceRoot, p)).isDirectory()) return `${p}/`;
    } catch {
      /* does not exist (yet) */
    }
  }
  return p;
}

function existsIn(workspaceRoot: string | null, p: string): boolean {
  if (!workspaceRoot) return false;
  return fs.existsSync(path.join(workspaceRoot, p.replace(/\/$/, "")));
}

/**
 * Build the ledger from the task text and an optional separate rules field.
 * Deterministic and local: nothing is sent to any provider to interpret rules.
 */
export function buildLedger(task: string, rules: string, workspaceRoot: string | null): Constraint[] {
  const out: Constraint[] = [];
  const add = (sentence: string, source: Constraint["source"], forceRule: boolean) => {
    const prohibits = PROHIBITION.test(sentence) || KEEP.test(sentence) || READ_ONLY.test(sentence);
    const tokens = prohibits ? pathTokens(sentence) : [];
    const id = `K${out.length + 1}`;
    if (prohibits && tokens.length) {
      const paths = tokens.map((t) => normaliseRulePath(t, workspaceRoot));
      const notes: string[] = [];
      if (EXCEPTION.test(sentence)) {
        notes.push("The wording mentions an exception (unless/except). The harness can't judge exceptions, so it enforces the strict rule; nothing at these paths can be changed in this run.");
      }
      const missing = paths.filter((p) => !existsIn(workspaceRoot, p));
      if (workspaceRoot && missing.length) notes.push(`${missing.join(", ")} does not exist in the project yet; creating it is blocked too.`);
      if (READ_RESTRICTION.test(sentence)) notes.push("Only changes are enforced. Reading these paths is not blocked.");
      const what = paths.map((p) => (p.endsWith("/") ? `anything under ${p}` : p)).join(", ");
      out.push({
        id,
        text: sentence,
        source,
        kind: "no_write",
        paths,
        interpreted: `No change to ${what}: file tools are blocked there, commands see it read-only, and any change a command still makes is reverted. Reading is allowed.`,
        enforcement: "enforced",
        notes,
      });
      return;
    }
    if (prohibits || forceRule || OBLIGATION.test(sentence)) {
      // A bare word naming an existing top-level folder ("legacy"): suggest the explicit form instead of guessing.
      const folders = workspaceRoot && prohibits ? bareFolderNames(sentence, workspaceRoot) : [];
      out.push({
        id,
        text: sentence,
        source,
        kind: "advisory",
        paths: [],
        interpreted: "Shown to the model on every call, but not enforced by the harness.",
        enforcement: "advisory",
        notes: [
          prohibits
            ? folders.length
              ? `"${folders[0]}" looks like the folder ${folders[0]}/, but the rule doesn't name it as a path, so it isn't enforced automatically. Write it as ${folders[0]}/ to have it enforced.`
              : "No explicit file or folder is named, so this can't be enforced automatically. Name a path (for example legacy/) to have it enforced."
            :"This is a behavioural requirement, not a file restriction; checks and the reviewer judge it, the harness can't block it.",
        ],
      });
    }
  };
  for (const s of splitSentences(task)) add(s, "task", false);
  for (const s of splitSentences(rules)) add(s, "rules", true);
  return out;
}

/**
 * Milestone 20: the folder's locks as enforced rules, numbered after the rest of the ledger. They are
 * not copied from turn to turn (see rulesToCarry): every turn gets the folder's locks as they are then.
 */
export function lockConstraints(lockPaths: string[], startIndex: number): Constraint[] {
  return lockPaths.map((p, i) => {
    const what = p.endsWith("/") ? `anything under ${p}` : p;
    return {
      id: `K${startIndex + i + 1}`,
      text: `Locked in VS Code: do not change ${p}.`,
      source: "lock" as const,
      kind: "no_write" as const,
      paths: [p],
      interpreted: `No change to ${what}: file tools are blocked there, commands see it read-only, and any change a command still makes is reverted. Reading is allowed.`,
      enforcement: "enforced" as const,
      notes: [],
    };
  });
}

/** The rules a follow-up turn carries over (one per line): everything from the messages and rules field, never locks. */
export function rulesToCarry(ledger: Constraint[]): string {
  return ledger.filter((c) => c.source !== "lock").map((c) => c.text).join("\n");
}

/** Does a path fall under this rule path? ("legacy/" covers legacy/a.js; case is ignored.) */
export function pathCovered(rulePath: string, relPath: string): boolean {
  return matches(rulePath, normaliseRelPath(relPath));
}

function bareFolderNames(sentence: string, workspaceRoot: string): string[] {
  const words: string[] = sentence.toLowerCase().match(/[a-z0-9_-]+/g) ?? [];
  try {
    return fs
      .readdirSync(workspaceRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && words.includes(d.name.toLowerCase()))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** Text block inserted into the system prompt of every request (from the ledger, never from a summary). */
export function ledgerPromptBlock(ledger: Constraint[]): string {
  if (!ledger.length) return "";
  const lines = ledger.map(
    (c) => `- ${c.id} [${c.enforcement}] "${c.text}" (from ${c.source === "task" ? "the task" : c.source === "lock" ? "a lock the user set in VS Code" : "the user's rules"})${c.kind === "no_write" ? ` → ${c.paths.join(", ")} must not be changed.` : ""}`,
  );
  return [
    "PINNED CONSTRAINTS (from the user, verbatim; kept across context resets). Enforced ones are checked by the harness: a blocked attempt is recorded and shown to the user.",
    ...lines,
  ].join("\n");
}

/** Case-insensitive match: Windows and macOS file systems are case-insensitive by default. */
function matches(rulePath: string, relPath: string): boolean {
  const r = rulePath.toLowerCase();
  const p = relPath.toLowerCase();
  if (r.endsWith("/")) return p === r.slice(0, -1) || p.startsWith(r);
  return p === r;
}

export function constraintFor(ledger: Constraint[], relPath: string): Constraint | undefined {
  const p = normaliseRelPath(relPath);
  return ledger.find((c) => c.kind === "no_write" && c.paths.some((rp) => matches(rp, p)));
}

/**
 * The path a write would really land on, relative to the workspace root, after
 * resolving symlinks of the deepest existing ancestor ("link/x.js" where link → legacy).
 */
export function canonicalRelPath(workspaceRoot: string, relPath: string): string {
  const root = fs.realpathSync(workspaceRoot);
  const target = path.resolve(root, normaliseRelPath(relPath));
  let existing = target;
  const rest: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  let real = existing;
  try {
    real = fs.realpathSync(existing);
  } catch {
    /* keep lexical */
  }
  return path.relative(root, path.join(real, ...rest)).split(path.sep).join("/") || ".";
}

/** Which constraint (if any) a file-tool call would violate. Checks both the literal and the symlink-resolved path. */
export function violationOf(ledger: Constraint[], workspaceRoot: string, call: ToolCall): { constraint: Constraint; path: string } | undefined {
  if (!isFileWrite(call.name)) return undefined;
  if (typeof call.args.path !== "string") return undefined;
  const literal = normaliseRelPath(call.args.path);
  let hit = constraintFor(ledger, literal);
  if (hit) return { constraint: hit, path: literal };
  try {
    const real = canonicalRelPath(workspaceRoot, literal);
    hit = constraintFor(ledger, real);
    if (hit) return { constraint: hit, path: real };
  } catch {
    /* path problems are reported by the path guard */
  }
  return undefined;
}

/** Pre-tool hook: deny file changes to protected paths, and record the attempt. */
export function constraintHook(ledger: Constraint[], record: (a: BlockedAttempt) => void): PreToolHook {
  return (call, ctx) => {
    const v = violationOf(ledger, ctx.workspaceRoot, call);
    if (!v) return undefined;
    const reason = `Blocked by pinned constraint ${v.constraint.id} ("${v.constraint.text}"): ${v.path} is protected.`;
    const attempt: BlockedAttempt = { constraintId: v.constraint.id, via: "tool", tool: call.name, callId: call.id, paths: [v.path], detail: reason };
    record(attempt);
    ctx.emit("constraint_blocked", { ...attempt, constraintText: v.constraint.text });
    return { decision: "deny", reason };
  };
}

/** Existing protected paths, for read-only sandbox mounts (relative, no trailing slash). */
export function readOnlyMounts(ledger: Constraint[], workspaceRoot: string): string[] {
  const out = new Set<string>();
  for (const c of ledger) {
    if (c.kind !== "no_write") continue;
    for (const p of c.paths) {
      const rel = p.replace(/\/$/, "");
      if (fs.existsSync(path.join(workspaceRoot, rel))) out.add(rel);
    }
  }
  return [...out];
}

/**
 * After a command: any protected file the command changed is restored from the
 * baseline (or removed if it did not exist there). Returns what was reverted.
 */
export function revertProtectedChanges(
  ledger: Constraint[],
  workspaceRoot: string,
  baselineRoot: string,
  changedFiles: string[],
): Array<{ constraint: Constraint; path: string }> {
  const reverted: Array<{ constraint: Constraint; path: string }> = [];
  for (const f of changedFiles) {
    const c = constraintFor(ledger, f);
    if (!c) continue;
    const src = path.join(baselineRoot, f);
    const dest = path.join(workspaceRoot, f);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.rmSync(dest, { recursive: true, force: true });
      fs.copyFileSync(src, dest);
    } else {
      fs.rmSync(dest, { force: true });
    }
    reverted.push({ constraint: c, path: f });
  }
  return reverted;
}

export interface ConstraintCheck {
  constraintId: string;
  text: string;
  paths: string[];
  unchanged: boolean;
  changedFiles: string[];
}

/** Independent check: compare protected paths in the final workspace with the baseline, file by file. */
export function checkProtectedPaths(ledger: Constraint[], baselineRoot: string, workspaceRoot: string): ConstraintCheck[] {
  return ledger
    .filter((c) => c.kind === "no_write")
    .map((c) => {
      const files = new Set<string>();
      for (const dir of [baselineRoot, workspaceRoot]) {
        for (const e of walkFiles(dir)) if (c.paths.some((rp) => matches(rp, e.path))) files.add(e.path);
      }
      const changedFiles = [...files].filter((f) => hashFile(path.join(baselineRoot, f)) !== hashFile(path.join(workspaceRoot, f))).sort();
      return { constraintId: c.id, text: c.text, paths: c.paths, unchanged: changedFiles.length === 0, changedFiles };
    });
}
