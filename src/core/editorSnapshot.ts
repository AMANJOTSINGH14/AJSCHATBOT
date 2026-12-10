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
  const { stats: _stats, ...listing } = scanFolder(folder, opts);
  return listing;
}

/** listFolderFiles plus each file's stat (taken once, before anything is copied). */
function scanFolder(folder: string, opts: ListOptions): FolderListing & { stats: Map<string, StatRecord> } {
  const skip = excludedBy(folder, opts.exclude);
  const fromGit = gitFiles(folder);
  const candidates = fromGit ?? walkFiles(folder).map((e) => e.path);
  const files: string[] = [];
  const stats = new Map<string, StatRecord>();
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
    stats.set(rel, statRecord(st));
    bytes += st.size;
    if (files.length > SOURCE_LIMITS.maxFiles) throw new Error(`The folder has more than ${SOURCE_LIMITS.maxFiles} project files.`);
    if (bytes > SOURCE_LIMITS.maxBytes) throw new Error(`The folder's project files are larger than ${SOURCE_LIMITS.maxBytes / 1e6} MB.`);
  }
  files.sort();
  return { files, bytes, git: fromGit !== null, skippedLinks, stats };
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

// ---- Milestone 18: manifests, so files are hashed (and copied) only when they changed ----
//
// Next to every turn's baseline and workspace: `<dir>.manifest.json` = path → content key + stat.
// - Baseline: the stat of YOUR file when it was copied. Nothing writes to a baseline after its
//   snapshot, so its keys are read straight from the manifest. The next snapshot links (instead of
//   copying) every file whose stat is still exactly the same and was not modified close to that
//   snapshot (a "racy" timestamp could hide a save in the same tick, as in Git).
// - Workspace: the stat of the workspace file itself, re-checked on every use: a file is re-hashed
//   only when its size, times or file id changed.

export interface StatRecord {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

export interface ManifestEntry extends StatRecord {
  key: string;
}

export interface Manifest {
  version: 1;
  kind: "baseline" | "workspace";
  /** When it was written (ms). */
  at: number;
  files: Record<string, ManifestEntry>;
  /**
   * Milestone 25: a finished turn's workspace whose unchanged files were linked to its baseline
   * (src/core/compactTurn.ts). Nothing writes to it any more, so, like a baseline's, its keys are
   * read straight from the manifest (a later link to the same file changes its change time).
   */
  final?: boolean;
}

/** A timestamp this close to a manifest's time can't prove the file was unchanged since. */
export const RACY_MS = 2000;
/** Files copied/linked at the same time. */
const SNAPSHOT_CONCURRENCY = 16;

export function statRecord(st: fs.Stats): StatRecord {
  return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
}

function sameStat(a: StatRecord, b: StatRecord): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
}

export function manifestPath(dir: string): string {
  return `${path.resolve(dir)}.manifest.json`;
}

export function readManifest(dir: string, kind?: Manifest["kind"]): Manifest | null {
  try {
    const m = JSON.parse(fs.readFileSync(manifestPath(dir), "utf8")) as Manifest;
    if (m?.version !== 1 || (kind && m.kind !== kind) || typeof m.at !== "number" || !m.files || typeof m.files !== "object") return null;
    return m;
  } catch {
    return null;
  }
}

export function writeManifest(dir: string, m: Manifest): void {
  const file = manifestPath(dir);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(m));
  fs.renameSync(`${file}.tmp`, file);
}

function removeManifest(dir: string): void {
  fs.rmSync(manifestPath(dir), { force: true });
}

/** Key from a manifest entry if the file on disk provably still has that content, else null. */
function knownKey(entry: ManifestEntry | undefined, now: StatRecord, manifestAt: number, own: "baseline-source" | "workspace", racyMs = RACY_MS): string | null {
  if (!entry || !sameStat(entry, now)) return null;
  // A workspace file's change time is when Runback copied it; only its modification time can be racy.
  const settled = own === "workspace" ? entry.mtimeMs < manifestAt - racyMs : entry.mtimeMs < manifestAt - racyMs && entry.ctimeMs < manifestAt - racyMs;
  return settled ? entry.key : null;
}

/** Run fn over items, `limit` at a time; stops starting new ones after the first error and rethrows it. */
async function inParallel<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: { err: unknown } | null = null;
  const lane = async () => {
    while (!failed && next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (err) {
        failed ??= { err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failed) throw (failed as { err: unknown }).err;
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

/**
 * path → content key for every regular file under dir (`.git`, `node_modules`, symlinks skipped).
 * A baseline's keys come from its manifest (it is frozen), and so do a finished turn's compacted
 * workspace's (Milestone 25); a workspace's files are re-hashed only when their stat changed since
 * the manifest. Without a manifest, every file is hashed.
 */
export function keysOf(dir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!fs.existsSync(dir)) return map;
  const manifest = readManifest(dir);
  if (manifest?.kind === "baseline" || (manifest?.kind === "workspace" && manifest.final === true)) {
    for (const [p, e] of Object.entries(manifest.files)) map.set(p, e.key);
    return map;
  }
  for (const e of walkFiles(dir)) {
    if (e.kind !== "file") continue;
    const file = path.join(dir, ...e.path.split("/"));
    let k: string | null = null;
    if (manifest) {
      try {
        k = knownKey(manifest.files[e.path], statRecord(fs.lstatSync(file)), manifest.at, "workspace");
      } catch {
        k = null;
      }
    }
    k ??= fileKey(file);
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
  /** Milestone 18: baseline files shared with an earlier baseline (unchanged since), and files copied. */
  linked?: number;
  copied?: number;
  /** Milestone 19: an alternative's snapshot: the same starting files as this turn. */
  forkOf?: string;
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
  /** Milestone 18: an earlier baseline of the same folder (with its manifest) to link unchanged files from. */
  linkFrom?: string;
  /** Tests only: how close to a snapshot a timestamp counts as racy (default RACY_MS). */
  racyMs?: number;
  /** Milestone 20: why a path may not receive the agent's changes (a lock or a rule), or null. Such changes aren't carried. */
  protectedBy?: (rel: string) => string | null;
}

/** Make every directory the listed files need, under each root. */
function makeDirs(roots: string[], files: string[]): void {
  const dirs = new Set<string>();
  for (const rel of files) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  for (const root of roots) {
    fs.mkdirSync(root, { recursive: true });
    for (const d of [...dirs].sort()) fs.mkdirSync(path.join(root, ...d.split("/")), { recursive: true });
  }
}

/**
 * Build the turn's frozen baseline and its workspace from the folder's saved files.
 * Baseline: a hard link to `linkFrom`'s file when your file is provably unchanged since that
 * snapshot, else a copy (read once, hashed, written). Workspace: always a real copy OF THE BASELINE
 * (so the two start identical even if you save meanwhile), with your file's modification time.
 */
async function buildSnapshot(input: SnapshotInput, listing: FolderListing & { stats: Map<string, StatRecord> }): Promise<{ linked: number; copied: number; baseFiles: Record<string, ManifestEntry>; wsFiles: Record<string, ManifestEntry> }> {
  const prev = input.linkFrom && path.resolve(input.linkFrom) !== path.resolve(input.baseline) && fs.existsSync(input.linkFrom) ? readManifest(input.linkFrom, "baseline") : null;
  makeDirs([input.baseline, input.workspace], listing.files);
  const baseFiles: Record<string, ManifestEntry> = {};
  const wsFiles: Record<string, ManifestEntry> = {};
  let linked = 0;
  let copied = 0;
  await inParallel(listing.files, SNAPSHOT_CONCURRENCY, async (rel) => {
    const parts = rel.split("/");
    const src = listing.stats.get(rel)!;
    const b = path.join(input.baseline, ...parts);
    const w = path.join(input.workspace, ...parts);
    let key = prev ? knownKey(prev.files[rel], src, prev.at, "baseline-source", input.racyMs) : null;
    if (key !== null) {
      try {
        await fs.promises.link(path.join(input.linkFrom!, ...parts), b);
        linked++;
      } catch {
        key = null; // another drive, the link limit, a missing file: copy instead
      }
    }
    if (key === null) {
      const buf = await fs.promises.readFile(path.join(input.folder, ...parts));
      key = contentKey(buf);
      await fs.promises.writeFile(b, buf);
      copied++;
    }
    baseFiles[rel] = { ...src, key };
    await fs.promises.copyFile(b, w);
    // Your file's modification time, so a later write by the agent always shows up as a new time.
    await fs.promises.utimes(w, src.mtimeMs / 1000, src.mtimeMs / 1000).catch(() => undefined);
    wsFiles[rel] = { ...statRecord(await fs.promises.lstat(w)), key };
  });
  return { linked, copied, baseFiles, wsFiles };
}

/** Take a turn's frozen snapshot of the folder's saved files and carry the agent's unapplied changes forward where it is safe. */
export async function takeTurnSnapshot(input: SnapshotInput): Promise<EditorSnapshotResult> {
  const started = Date.now();
  const listing = scanFolder(input.folder, { exclude: input.exclude });
  for (const dir of [input.baseline, input.workspace]) {
    removeManifest(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  const built = await buildSnapshot(input, listing);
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
    linked: built.linked,
    copied: built.copied,
  };
  if (input.previous && fs.existsSync(input.previous.workspace)) {
    const inFolder = new Set(listing.files);
    for (const c of agentChanges(input.previous.baseline, input.previous.workspace, input.folder, listing.git, { exclude: input.exclude })) {
      if (input.discarded?.has(c.path)) {
        result.discarded.push(c.path);
        continue;
      }
      const shield = input.protectedBy?.(c.path);
      if (shield) {
        result.dropped.push({ path: c.path, reason: shield });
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
      if (c.agentKey === null) {
        fs.rmSync(target, { force: true });
        delete built.wsFiles[c.path];
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(input.previous.workspace, ...c.path.split("/")), target);
        built.wsFiles[c.path] = { ...statRecord(fs.lstatSync(target)), key: c.agentKey };
      }
      result.carried.push(c.path);
    }
  }
  const at = Date.now();
  writeManifest(input.baseline, { version: 1, kind: "baseline", at, files: built.baseFiles });
  writeManifest(input.workspace, { version: 1, kind: "workspace", at, files: built.wsFiles });
  result.ms = Date.now() - started;
  return result;
}

// ---- Milestone 19: an alternative of a turn starts exactly where that turn started ----

export interface ForkInput {
  /** The original turn: its frozen baseline (with manifest) and its snapshot record. */
  original: { runId: string; baseline: string; snapshot: EditorSnapshotResult };
  /** Where the original turn's carried changes came from (the earlier agent turn's workspace), if any. */
  carriedFrom?: string;
  baseline: string;
  workspace: string;
  /** Milestone 20: as in SnapshotInput: a carried change to a protected path is left out (and listed as dropped). */
  protectedBy?: (rel: string) => string | null;
}

/**
 * The alternative's baseline = the original turn's frozen baseline (every file linked, never read
 * from your folder, which may have changed since); its workspace = a copy of that plus the same
 * changes the original turn carried forward. Throws if the original's baseline has no manifest
 * (turns made before Milestone 18 can't be forked exactly).
 */
export async function forkTurnSnapshot(input: ForkInput): Promise<EditorSnapshotResult> {
  const started = Date.now();
  const prev = readManifest(input.original.baseline, "baseline");
  if (!prev) throw new Error("That turn was made before Runback kept snapshot manifests, so its exact starting files can't be reproduced.");
  for (const dir of [input.baseline, input.workspace]) {
    removeManifest(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  const files = Object.keys(prev.files).sort();
  makeDirs([input.baseline, input.workspace], files);
  const baseFiles: Record<string, ManifestEntry> = {};
  const wsFiles: Record<string, ManifestEntry> = {};
  let linked = 0;
  let copied = 0;
  await inParallel(files, SNAPSHOT_CONCURRENCY, async (rel) => {
    const parts = rel.split("/");
    const from = path.join(input.original.baseline, ...parts);
    const b = path.join(input.baseline, ...parts);
    const w = path.join(input.workspace, ...parts);
    const entry = prev.files[rel];
    try {
      await fs.promises.link(from, b);
      linked++;
    } catch {
      await fs.promises.copyFile(from, b);
      copied++;
    }
    baseFiles[rel] = { ...entry };
    await fs.promises.copyFile(b, w);
    await fs.promises.utimes(w, entry.mtimeMs / 1000, entry.mtimeMs / 1000).catch(() => undefined);
    wsFiles[rel] = { ...statRecord(await fs.promises.lstat(w)), key: entry.key };
  });
  const carried: string[] = [];
  const dropped = [...(input.original.snapshot.dropped ?? [])];
  for (const rel of input.original.snapshot.carried ?? []) {
    const shield = input.protectedBy?.(rel);
    if (shield) {
      dropped.push({ path: rel, reason: shield });
      continue;
    }
    const target = path.join(input.workspace, ...rel.split("/"));
    const src = input.carriedFrom ? path.join(input.carriedFrom, ...rel.split("/")) : null;
    const key = src ? fileKey(src) : null;
    if (key === null) {
      fs.rmSync(target, { force: true });
      delete wsFiles[rel];
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(src!, target);
      wsFiles[rel] = { ...statRecord(fs.lstatSync(target)), key };
    }
    carried.push(rel);
  }
  const at = Date.now();
  writeManifest(input.baseline, { version: 1, kind: "baseline", at: prev.at, files: baseFiles });
  writeManifest(input.workspace, { version: 1, kind: "workspace", at, files: wsFiles });
  return {
    ...input.original.snapshot,
    at: new Date().toISOString(),
    ms: Date.now() - started,
    carried,
    dropped,
    linked,
    copied,
    forkOf: input.original.runId,
  };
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
export function compareWithTested(folder: string, tested: Record<string, string>, opts: ListOptions & { overrides?: Record<string, string | null>; knownFrom?: string } = {}): TestedComparison {
  const listing = scanFolder(folder, opts);
  // Milestone 18: a file still exactly as the latest snapshot copied it isn't read again.
  const known = opts.knownFrom ? readManifest(opts.knownFrom, "baseline") : null;
  const yours = new Map<string, string>();
  for (const rel of listing.files) {
    const k = (known && knownKey(known.files[rel], listing.stats.get(rel)!, known.at, "baseline-source")) || fileKey(path.join(folder, ...rel.split("/")));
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
