import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { structuredPatch } from "diff";

// Workspaces: the agent only ever touches a copy, never the user's folder.
// Each run gets   <runDir>/baseline   (frozen copy of the source at submit time)
//           and   <runDir>/workspace  (the copy the agent edits).
// Diffs compare workspace against baseline, so the user's own uncommitted
// changes are preserved and never show up as agent changes.

const SKIP_DIRS = new Set([".git", "node_modules"]);
export const SOURCE_LIMITS = { maxFiles: 20_000, maxBytes: 300 * 1024 * 1024 };

export interface FileEntry {
  path: string; // forward-slash relative path
  kind: "file" | "symlink";
}

/** List files under dir (skipping .git and node_modules). Symlinks are listed, never followed. */
export function walkFiles(dir: string, root = dir): FileEntry[] {
  const out: FileEntry[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (entry.isSymbolicLink()) out.push({ path: rel, kind: "symlink" });
    else if (entry.isDirectory()) out.push(...walkFiles(full, root));
    else if (entry.isFile()) out.push({ path: rel, kind: "file" });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

export function listFilesRecursive(dir: string): string[] {
  return walkFiles(dir).map((e) => e.path);
}

export function sha256(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Hash of a file's current contents, or "absent". Never follows symlinks. */
export function hashFile(file: string): string {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return `symlink:${fs.readlinkSync(file)}`;
    return sha256(fs.readFileSync(file));
  } catch {
    return "absent";
  }
}

/** Map of relative path → content hash for the whole workspace. */
export function snapshotHashes(dir: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of walkFiles(dir)) map.set(e.path, hashFile(path.join(dir, e.path)));
  return map;
}

export function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const all = new Set([...before.keys(), ...after.keys()]);
  return [...all].filter((p) => before.get(p) !== after.get(p)).sort();
}

export interface SourceInfo {
  files: number;
  bytes: number;
}

/** Check a source folder against size limits before copying it. */
export function inspectSource(dir: string): SourceInfo {
  let files = 0;
  let bytes = 0;
  for (const e of walkFiles(dir)) {
    files++;
    if (e.kind === "file") bytes += fs.statSync(path.join(dir, e.path)).size;
    if (files > SOURCE_LIMITS.maxFiles) throw new Error(`Source has more than ${SOURCE_LIMITS.maxFiles} files.`);
    if (bytes > SOURCE_LIMITS.maxBytes) throw new Error(`Source is larger than ${SOURCE_LIMITS.maxBytes / 1e6} MB.`);
  }
  return { files, bytes };
}

/** Copy a source folder (or nothing, for an empty start) into dest. Symlinks are copied as links, not followed. */
export function copyTree(sourceDir: string | null, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  if (!sourceDir) return;
  fs.cpSync(sourceDir, dest, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => !SKIP_DIRS.has(path.basename(src)) || src === sourceDir,
  });
}

/** Create baseline + workspace copies for a run. Returns their paths. */
export function prepareRunDirs(sourceDir: string | null, runDir: string): { baseline: string; workspace: string } {
  const baseline = path.join(runDir, "baseline");
  const workspace = path.join(runDir, "workspace");
  copyTree(sourceDir, baseline);
  copyTree(sourceDir, workspace);
  return { baseline, workspace };
}

/** Kept for Milestone 1 callers: copy a source folder into workspacesDir/runId. */
export function createWorkspace(sourceDir: string, workspacesDir: string, runId: string): string {
  const dest = path.join(workspacesDir, runId);
  copyTree(sourceDir, dest);
  return dest;
}

export interface FileChange {
  path: string;
  change: "added" | "modified" | "deleted";
  binary: boolean;
  /** Unified diff for this file (git-style headers), empty for binary files. */
  patch: string;
  before?: string;
  after?: string;
}

const MAX_DIFF_FILE_BYTES = 1024 * 1024;

/** Read a file for display/diffing without following symlinks. */
function readForDiff(file: string): { text: string; binary: boolean } | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink()) return { text: `symlink -> ${fs.readlinkSync(file)}\n`, binary: false };
  if (st.size > MAX_DIFF_FILE_BYTES) return { text: `(file too large to diff: ${st.size} bytes)\n`, binary: true };
  const buf = fs.readFileSync(file);
  if (buf.includes(0)) return { text: "", binary: true };
  return { text: buf.toString("utf8"), binary: false };
}

/** Compare a workspace against the baseline it was copied from. */
export function diffWorkspace(baselineDir: string, workspaceDir: string): FileChange[] {
  const before = new Set(listFilesRecursive(baselineDir));
  const after = new Set(listFilesRecursive(workspaceDir));
  const changes: FileChange[] = [];
  for (const file of [...new Set([...before, ...after])].sort()) {
    const b = before.has(file) ? readForDiff(path.join(baselineDir, file)) : undefined;
    const a = after.has(file) ? readForDiff(path.join(workspaceDir, file)) : undefined;
    if (b && a && b.text === a.text && b.binary === a.binary) {
      if (!b.binary || hashFile(path.join(baselineDir, file)) === hashFile(path.join(workspaceDir, file))) continue;
    }
    const change: FileChange["change"] = !b ? "added" : !a ? "deleted" : "modified";
    const binary = Boolean(a?.binary || b?.binary);
    changes.push({
      path: file,
      change,
      binary,
      patch: binary ? "" : unifiedPatch(file, change, b?.text ?? "", a?.text ?? ""),
      before: b?.text,
      after: a?.text,
    });
  }
  return changes;
}

/** A git-apply-compatible unified diff for one file. */
export function unifiedPatch(file: string, change: FileChange["change"], before: string, after: string): string {
  const p = structuredPatch(`a/${file}`, `b/${file}`, before, after, "", "", { context: 3 });
  const lines = [`diff --git a/${file} b/${file}`];
  if (change === "added") lines.push("new file mode 100644", "--- /dev/null", `+++ b/${file}`);
  else if (change === "deleted") lines.push("deleted file mode 100644", `--- a/${file}`, "+++ /dev/null");
  else lines.push(`--- a/${file}`, `+++ b/${file}`);
  for (const h of p.hunks) {
    lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    lines.push(...h.lines);
  }
  return lines.join("\n") + "\n";
}

/** One patch file covering every change; reviewable and applicable with `git apply`. */
export function buildPatch(changes: FileChange[]): string {
  return changes
    .map((c) => (c.binary ? `# binary file ${c.change}: ${c.path} (not included)\n` : c.patch))
    .join("");
}
