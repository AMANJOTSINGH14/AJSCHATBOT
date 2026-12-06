import fs from "node:fs";
import path from "node:path";
import { copyTree, hashFile, inspectSource, walkFiles } from "./workspace";

// "Empty folder" projects: the user chooses where the new project is saved BEFORE the
// chat starts. The agent still only ever works on its own copy (<runDir>/workspace);
// after each turn the app copies that turn's changes into the chosen folder.
// The agent never sees or mounts the folder, and a file the user changed there
// since AJS last wrote it is never overwritten or deleted (reported as a conflict).

/** A folder counts as empty when it holds nothing, or only a `.git` folder (so `git init` first is fine). */
const ALLOWED_IN_EMPTY = new Set([".git"]);

export interface OutputDirCheck {
  /** Absolute path, with the parent's symlinks resolved. */
  dir: string;
  /** False = AJS creates it when the chat starts. */
  exists: boolean;
}

/**
 * Validate where a new project should be saved. The folder must be absolute, and either
 * not exist yet (its parent must) or be empty. It may not overlap AJS's data directory.
 * Nothing is created here: call {@link createOutputDir} once the chat really starts.
 */
export function checkOutputDir(input: unknown, dataDir: string): OutputDirCheck {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) throw new Error("Choose the folder where the new project should be saved.");
  if (!path.isAbsolute(raw)) throw new Error("Save folder must be a full path (e.g. C:\\Users\\me\\my-app or /home/me/my-app).");
  const resolved = path.resolve(raw);
  const parent = path.dirname(resolved);
  if (parent === resolved) throw new Error("Choose a folder, not the root of a drive.");
  if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) throw new Error(`The parent folder does not exist: ${parent}`);
  const dir = path.join(fs.realpathSync(parent), path.basename(resolved));
  const exists = fs.existsSync(dir);
  if (exists) {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) throw new Error("Save folder is a link; choose a real folder.");
    if (!st.isDirectory()) throw new Error(`Not a folder: ${dir}`);
    const other = fs.readdirSync(dir).filter((n) => !ALLOWED_IN_EMPTY.has(n));
    if (other.length) throw new Error(`Save folder is not empty (${other.slice(0, 3).join(", ")}${other.length > 3 ? ", …" : ""}). Choose a new or empty folder.`);
  }
  const data = path.resolve(fs.existsSync(dataDir) ? fs.realpathSync(dataDir) : dataDir);
  if (dir === data || dir.startsWith(data + path.sep) || data.startsWith(dir + path.sep)) {
    throw new Error("That folder contains (or is inside) AJS's data directory; pick a different folder.");
  }
  try {
    fs.accessSync(exists ? dir : parent, fs.constants.W_OK);
  } catch {
    throw new Error(`AJS can't write to ${exists ? dir : parent}.`);
  }
  return { dir, exists };
}

export function createOutputDir(check: OutputDirCheck): void {
  if (!check.exists) fs.mkdirSync(check.dir);
}

/** The save folder can't be used right now (missing, not a folder, unreadable, too large). */
export class SaveFolderError extends Error {}

/**
 * Start of an Empty-folder turn: copy what is ACTUALLY in the save folder now (including the
 * user's own edits, additions, renames and deletions since the last turn) into the turn's
 * baseline and workspace, replacing whatever was there. Same copy rules and size limits as any
 * other source (`.git` and `node_modules` skipped, symlinks copied as links, never followed).
 * Call it once per turn, before the agent starts; never on resume.
 */
export function snapshotSaveFolder(outputDir: string, baseline: string, workspace: string): { files: number; bytes: number } {
  const restore = "Restore the folder (or reconnect the drive / fix its permissions), then press Retry. The chat and its earlier results are kept.";
  let st: fs.Stats;
  try {
    st = fs.statSync(outputDir);
  } catch {
    throw new SaveFolderError(`The project's save folder is missing: ${outputDir}. ${restore}`);
  }
  if (!st.isDirectory()) throw new SaveFolderError(`The project's save folder is not a folder any more: ${outputDir}. ${restore}`);
  try {
    fs.accessSync(outputDir, fs.constants.R_OK);
    fs.readdirSync(outputDir);
  } catch (err) {
    throw new SaveFolderError(`AJS can't read the project's save folder ${outputDir} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}). ${restore}`);
  }
  let info: { files: number; bytes: number };
  try {
    info = inspectSource(outputDir);
  } catch (err) {
    throw new SaveFolderError(`The project's save folder can't be used as the starting point: ${(err as Error).message}`);
  }
  try {
    for (const dir of [baseline, workspace]) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      copyTree(outputDir, dir);
    }
  } catch (err) {
    throw new SaveFolderError(`AJS couldn't copy the project's save folder ${outputDir}: ${(err as Error).message}. ${restore}`);
  }
  return info;
}

export interface SaveResult {
  outputDir: string;
  written: string[];
  deleted: string[];
  /** Already identical in the folder (e.g. a resumed save). */
  unchanged: string[];
  /** Changed in the folder since AJS last wrote it (or couldn't be written there): left as the user has it. */
  conflicts: string[];
  /** Symlinks are never copied out. */
  skipped: string[];
}

/**
 * Copy one turn's changes (workspace vs. baseline) into the output folder.
 * A file is written or deleted only if the folder still has the baseline version
 * (or doesn't have it, for a new file); otherwise it is a conflict and left alone.
 * Idempotent: re-running after a crash finds the files already written.
 * Like every other workspace view, `.git` and `node_modules` are not copied.
 */
export function saveTurnToOutputDir(baselineDir: string, workspaceDir: string, outputDir: string): SaveResult {
  const result: SaveResult = { outputDir, written: [], deleted: [], unchanged: [], conflicts: [], skipped: [] };
  if (!fs.existsSync(outputDir) || !fs.statSync(outputDir).isDirectory()) throw new Error(`Save folder is missing: ${outputDir}`);
  const root = fs.realpathSync(outputDir);
  const before = new Map(walkFiles(baselineDir).map((e) => [e.path, e.kind]));
  const after = new Map(walkFiles(workspaceDir).map((e) => [e.path, e.kind]));
  for (const rel of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const b = before.has(rel) ? hashFile(path.join(baselineDir, ...rel.split("/"))) : "absent";
    const a = after.has(rel) ? hashFile(path.join(workspaceDir, ...rel.split("/"))) : "absent";
    if (a === b) continue; // not changed in this turn
    if (before.get(rel) === "symlink" || after.get(rel) === "symlink") {
      result.skipped.push(rel);
      continue;
    }
    const target = insideRoot(root, rel);
    if (!target) {
      result.conflicts.push(rel);
      continue;
    }
    // A folder where a file should go reads as "absent" to hashFile: never treat it as safe to replace.
    if (fs.existsSync(target) && !fs.lstatSync(target).isFile()) {
      result.conflicts.push(rel);
      continue;
    }
    const current = hashFile(target);
    if (current === a) {
      result.unchanged.push(rel);
      continue;
    }
    if (current !== b) {
      result.conflicts.push(rel);
      continue;
    }
    try {
      if (a === "absent") {
        fs.rmSync(target, { force: true });
        result.deleted.push(rel);
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(workspaceDir, ...rel.split("/")), target);
        result.written.push(rel);
      }
    } catch {
      // e.g. a file in the folder sits where a parent directory is needed: keep going with the rest.
      result.conflicts.push(rel);
    }
  }
  return result;
}

/** The target path for rel inside root, or undefined if a link in the folder would lead outside it. */
function insideRoot(root: string, rel: string): string | undefined {
  const target = path.join(root, ...rel.split("/"));
  let existing = target;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) return undefined;
  } catch {
    /* doesn't exist yet */
  }
  const real = fs.realpathSync(existing);
  const r = path.relative(root, real);
  if (r.startsWith("..") || path.isAbsolute(r)) return undefined;
  return target;
}
