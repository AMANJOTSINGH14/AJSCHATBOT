import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { contentKey, isBinaryContent } from "./contentKey";
import { SOURCE_LIMITS, walkFiles } from "./workspace";

// Milestone 17: chats from the VS Code extension work on a LIVE folder (the one open in VS Code).
// Every turn starts from a frozen snapshot of the folder's SAVED files: the turn's baseline and
// workspace are fresh copies, and the baseline is never changed afterwards (so what was tested
// and what changed always point at fixed versions).
//
// Which files: in a Git repository, exactly what `git ls-files --cached --others --exclude-standard`
// lists (tracked + untracked, minus .gitignore'd: .env, dist/, …); otherwise every file, as for
// other sources. `.git` and `node_modules` are always skipped, symlinks are never followed or copied.
//
// Carry-forward: a change the agent made in the previous turn that you neither applied nor discarded
// goes into the new turn ONLY if you did not touch that file since; otherwise it is dropped and
// reported. Nothing is ever merged.

const ALWAYS_SKIP = new Set([".git", "node_modules"]);

export interface FolderListing {
  /** Relative paths with "/" separators, sorted. Regular files only. */
  files: string[];
  bytes: number;
  /** True when Git decided which files belong to the project. */
  git: boolean;
  /** Symlinks found and left out. */
  skippedLinks: string[];
}

export interface ListOptions {
  /** Absolute folders whose contents never belong to a snapshot (AJS's own data directory). */
  exclude?: string[];
}

function gitFiles(folder: string): string[] | null {
  try {
    const out = execFileSync("git", ["-C", folder, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      timeout: 60_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 256 * 1024 * 1024,
    });
    return out.toString("utf8").split("\0").filter(Boolean);
  } catch {
    return null; // not a Git repository (or Git isn't installed)
  }
}

function excludedBy(folder: string, exclude: string[] | undefined): (rel: string) => boolean {
  const roots = (exclude ?? []).map((d) => path.relative(folder, d)).filter((r) => r && !r.startsWith("..") && !path.isAbsolute(r)).map((r) => r.split(path.sep).join("/"));
  return (rel) => rel.split("/").some((s) => ALWAYS_SKIP.has(s)) || roots.some((r) => rel === r || rel.startsWith(`${r}/`));
}

/** The folder's project files, the same way every snapshot of it is taken. Throws above the app's size limits. */
export function listFolderFiles(folder: string, opts: ListOptions = {}): FolderListing {
  const skip = excludedBy(folder, opts.exclude);
  const fromGit = gitFiles(folder);
  const candidates = fromGit ?? walkFiles(folder).map((e) => e.path);
  const files: string[] = [];
  const skippedLinks: string[] = [];
  let bytes = 0;
  for (const rel of candidates) {
    if (skip(rel)) continue;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(folder, ...rel.split("/")));
    } catch {
      continue; // tracked by Git but deleted in the folder
    }
    if (st.isSymbolicLink()) {
      skippedLinks.push(rel);
      continue;
    }
    if (!st.isFile()) continue; // e.g. a submodule
    files.push(rel);
    bytes += st.size;
    if (files.length > SOURCE_LIMITS.maxFiles) throw new Error(`The folder has more than ${SOURCE_LIMITS.maxFiles} project files.`);
    if (bytes > SOURCE_LIMITS.maxBytes) throw new Error(`The folder's project files are larger than ${SOURCE_LIMITS.maxBytes / 1e6} MB.`);
  }
  files.sort();
  return { files, bytes, git: fromGit !== null, skippedLinks };
}

/**
 * Paths (relative, "/") that do NOT belong to the project by the folder's own rules: Git's ignore
 * rules in a repository, plus `.git`, `node_modules` and the excluded folders everywhere.
 * Used for files the agent created, e.g. `coverage/` after running the tests.
 */
export function ignoredPaths(folder: string, rels: string[], git: boolean, opts: ListOptions = {}): Set<string> {
  const skip = excludedBy(folder, opts.exclude);
  const out = new Set(rels.filter(skip));
  const rest = rels.filter((r) => !out.has(r));
  if (!git || !rest.length) return out;
  try {
    const res = execFileSync("git", ["-C", folder, "check-ignore", "-z", "--stdin"], {
      input: rest.join("\0"),
      timeout: 60_000,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
    for (const p of res.toString("utf8").split("\0").filter(Boolean)) out.add(p);
  } catch (err) {
    // Exit code 1 = none of them is ignored. Anything else: treat nothing as ignored (never hide a change).
    const status = (err as { status?: number }).status;
    if (status !== 1) return out;
  }
  return out;
}

function copyListed(folder: string, files: string[], dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  const made = new Set<string>([dest]);
  for (const rel of files) {
    const target = path.join(dest, ...rel.split("/"));
    const dir = path.dirname(target);
    if (!made.has(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      made.add(dir);
    }
    fs.copyFileSync(path.join(folder, ...rel.split("/")), target);
  }
}

/** Content key of a regular file, or null when it doesn't exist / isn't a regular file. */
export function fileKey(file: string): string | null {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return null;
    return contentKey(fs.readFileSync(file));
  } catch {
    return null;
  }
}

/** path → content key for every regular file under dir (`.git`, `node_modules`, symlinks skipped). */
export function keysOf(dir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!fs.existsSync(dir)) return map;
  for (const e of walkFiles(dir)) {
    if (e.kind !== "file") continue;
    const k = fileKey(path.join(dir, ...e.path.split("/")));
    if (k) map.set(e.path, k);
  }
  return map;
}

export interface AgentChange {
  path: string;
  change: "added" | "modified" | "deleted";
  /** Content key in the turn's baseline (null = the agent created the file). */
  baseKey: string | null;
  /** Content key in the agent's workspace (null = the agent deleted the file). */
  agentKey: string | null;
}

/** What the agent changed in a turn (workspace vs. that turn's frozen baseline), excluding files that don't belong to the project. */
export function agentChanges(baseline: string, workspace: string, folder: string, git: boolean, opts: ListOptions = {}): AgentChange[] {
  const before = keysOf(baseline);
  const after = keysOf(workspace);
  const changed: AgentChange[] = [];
  for (const p of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const b = before.get(p) ?? null;
    const a = after.get(p) ?? null;
    if (a === b) continue;
    changed.push({ path: p, change: b === null ? "added" : a === null ? "deleted" : "modified", baseKey: b, agentKey: a });
  }
  // A file the agent created where the project's rules say it doesn't belong (coverage/, dist/, …) is not offered.
  const added = changed.filter((c) => c.change === "added").map((c) => c.path);
  const ignored = ignoredPaths(folder, added, git, opts);
  // Also the working copy's own .gitignore files (e.g. the one `cargo init` writes for target/),
  // and caches that are never source code.
  for (const p of ignoredInWorkspace(workspace, added.filter((p) => !ignored.has(p)), [...after.keys()])) ignored.add(p);
  return changed.filter((c) => !ignored.has(c.path));
}

/** Folders that are always build caches / environments, never project files. */
const CACHE_DIRS = new Set(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv"]);

/**
 * Which of `rels` the working copy's .gitignore files exclude. Uses Git's own matcher with an empty
 * repository outside the working copy (so it works for folders that aren't Git repositories).
 * Without Git, or on any error, nothing extra is hidden (never hide a change by guessing).
 */
export function ignoredInWorkspace(workspace: string, rels: string[], allFiles: string[]): Set<string> {
  const out = new Set(rels.filter((r) => r.split("/").some((s) => CACHE_DIRS.has(s))));
  const rest = rels.filter((r) => !out.has(r));
  if (!rest.length || !allFiles.some((f) => f === ".gitignore" || f.endsWith("/.gitignore"))) return out;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rb-ignore-"));
  try {
    execFileSync("git", ["init", "-q", tmp], { timeout: 30_000, windowsHide: true, stdio: "ignore" });
    const res = execFileSync("git", ["--git-dir", path.join(tmp, ".git"), "--work-tree", workspace, "check-ignore", "-z", "--stdin"], {
      input: rest.join("\0"),
      timeout: 60_000,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
    for (const p of res.toString("utf8").split("\0").filter(Boolean)) out.add(p);
  } catch {
    // Exit code 1 = none ignored; no Git or another error = hide nothing more.
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

export interface DroppedChange {
  path: string;
  reason: string;
}

export interface EditorSnapshotResult {
  at: string;
  files: number;
  bytes: number;
  ms: number;
  git: boolean;
  /** Unapplied agent changes from the previous turn that this turn continues from. */
  carried: string[];
  /** Unapplied agent changes NOT continued because you changed the file since (never merged). */
  dropped: DroppedChange[];
  /** The agent's previous change is already in your folder. */
  alreadyApplied: string[];
  /** You discarded these: not continued. */
  discarded: string[];
  skippedLinks: string[];
  /** Which turn the carried changes came from. */
  fromRunId?: string;
}

export interface SnapshotInput {
  folder: string;
  baseline: string;
  workspace: string;
  /** The chat's latest turn in which the agent worked (its frozen baseline + its workspace). */
  previous?: { runId: string; baseline: string; workspace: string };
  /** Paths the user discarded from that previous turn. */
  discarded?: Set<string>;
  exclude?: string[];
}

/** Take a turn's frozen snapshot of the folder's saved files and carry the agent's unapplied changes forward where it is safe. */
export function takeTurnSnapshot(input: SnapshotInput): EditorSnapshotResult {
  const started = Date.now();
  const listing = listFolderFiles(input.folder, { exclude: input.exclude });
  for (const dir of [input.baseline, input.workspace]) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    copyListed(input.folder, listing.files, dir);
  }
  const result: EditorSnapshotResult = {
    at: new Date().toISOString(),
    files: listing.files.length,
    bytes: listing.bytes,
    ms: 0,
    git: listing.git,
    carried: [],
    dropped: [],
    alreadyApplied: [],
    discarded: [],
    skippedLinks: listing.skippedLinks,
    fromRunId: input.previous?.runId,
  };
  if (input.previous && fs.existsSync(input.previous.workspace)) {
    const inFolder = new Set(listing.files);
    for (const c of agentChanges(input.previous.baseline, input.previous.workspace, input.folder, listing.git, { exclude: input.exclude })) {
      if (input.discarded?.has(c.path)) {
        result.discarded.push(c.path);
        continue;
      }
      const yours = inFolder.has(c.path) ? fileKey(path.join(input.folder, ...c.path.split("/"))) : null;
      if (yours === c.agentKey) {
        result.alreadyApplied.push(c.path);
        continue;
      }
      if (yours !== c.baseKey) {
        result.dropped.push({
          path: c.path,
          reason:
            yours === null ? "you deleted this file after the agent changed it"
            : c.baseKey === null ? "a different file with this name now exists in your folder"
            : "you changed this file after the agent's turn",
        });
        continue;
      }
      const target = path.join(input.workspace, ...c.path.split("/"));
      if (c.agentKey === null) fs.rmSync(target, { force: true });
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(input.previous.workspace, ...c.path.split("/")), target);
      }
      result.carried.push(c.path);
    }
  }
  result.ms = Date.now() - started;
  return result;
}

// ---- What was tested ----

export interface TestedRecord {
  at: string;
  /** "after the agent", "after repair", or "your saved files" (Re-run checks). */
  label: string;
  /** Whose files the checks ran on. */
  kind: "agent" | "yours";
  verdict: string;
  checks: Array<{ label: string; status: string; command?: string }>;
  /** path → content key of every project file at the moment the checks ran. */
  files: Record<string, string>;
}

/** Fingerprint of the project files in dir (files that don't belong to the project by the folder's rules are left out). */
export function fingerprint(dir: string, folder: string, git: boolean, opts: ListOptions = {}): Record<string, string> {
  const keys = keysOf(dir);
  const ignored = ignoredPaths(folder, [...keys.keys()], git, opts);
  const out: Record<string, string> = {};
  for (const [p, k] of keys) if (!ignored.has(p)) out[p] = k;
  return out;
}

export interface TestedComparison {
  match: boolean;
  /** In both, different content. */
  differ: string[];
  /** In your folder only. */
  onlyYours: string[];
  /** In the tested files only (e.g. you didn't apply a new file, or deleted one). */
  onlyTested: string[];
}

/**
 * Compare the folder's project files now with a tested fingerprint. `overrides` are content keys of
 * unsaved editors the caller chose to include (null = treat as absent); the extension does NOT send
 * them by default, it names unsaved files instead.
 */
export function compareWithTested(folder: string, tested: Record<string, string>, opts: ListOptions & { overrides?: Record<string, string | null> } = {}): TestedComparison {
  const listing = listFolderFiles(folder, opts);
  const yours = new Map<string, string>();
  for (const rel of listing.files) {
    const k = fileKey(path.join(folder, ...rel.split("/")));
    if (k) yours.set(rel, k);
  }
  for (const [p, k] of Object.entries(opts.overrides ?? {})) {
    if (k === null) yours.delete(p);
    else yours.set(p, k);
  }
  const differ: string[] = [];
  const onlyYours: string[] = [];
  const onlyTested: string[] = [];
  for (const [p, k] of yours) {
    if (!(p in tested)) onlyYours.push(p);
    else if (tested[p] !== k) differ.push(p);
  }
  for (const p of Object.keys(tested)) if (!yours.has(p)) onlyTested.push(p);
  return { match: !differ.length && !onlyYours.length && !onlyTested.length, differ: differ.sort(), onlyYours: onlyYours.sort(), onlyTested: onlyTested.sort() };
}

/** A file's state relative to a change: still the turn's version, already the agent's, something else, or missing. */
export function diskState(file: string, change: AgentChange): "base" | "agent" | "other" {
  const k = fileKey(file);
  if (k === change.agentKey) return "agent";
  if (k === change.baseKey) return "base";
  return "other";
}

/** Binary or not, by the same rule as the rest of the app. */
export function isBinaryFile(file: string): boolean {
  try {
    return isBinaryContent(fs.readFileSync(file));
  } catch {
    return false;
  }
}
