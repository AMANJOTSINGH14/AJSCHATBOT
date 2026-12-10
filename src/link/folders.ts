import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Db } from "../store/db";
import { EditorError } from "../server/editorService";

// Milestone 24: which folders of this computer a Code task from the website may use. The computer
// decides, never the website: folders that already have VS Code chats, folders opened in VS Code
// with Runback, and the folders in this computer's projects folder (where new projects are created).
// A path the website sends is used only if it is one of these.

export interface OfferedFolder {
  folder: string;
  name: string;
  /** VS Code chats in it on this computer. */
  chats: number;
  /** Open in VS Code right now (reported in the last 30 s). */
  vscodeOpen: boolean;
  /** Why it's offered: it has chats, VS Code opened it with Runback, or it's in the projects folder. */
  from: "chats" | "vscode" | "projects";
  /** Milestone 26: directly in the projects folder (New folder / Upload): each reply is saved into it. */
  inProjects: boolean;
}

const OPEN_MS = 30_000;
const MAX_FOLDERS = 200;

/** Where new projects from the website are created: `runback.projectsFolder` in VS Code (passed as RUNBACK_PROJECTS_DIR), else ~/Runback Projects. */
export function defaultProjectsDir(): string {
  const set = process.env.RUNBACK_PROJECTS_DIR?.trim();
  return path.resolve(set || path.join(os.homedir(), "Runback Projects"));
}

/** Same folder? Windows and macOS file systems ignore letter case by default. */
const key = (p: string) => {
  const r = path.resolve(p);
  return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
};

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export function offeredFolders(db: Db, projectsDir: string, now = Date.now()): OfferedFolder[] {
  const found = new Map<string, OfferedFolder>();
  const projectsKey = key(fs.existsSync(projectsDir) ? fs.realpathSync.native(projectsDir) : projectsDir);
  const add = (folder: string, from: OfferedFolder["from"], chats = 0, seen: number | null = null) => {
    const k = key(folder);
    const had = found.get(k);
    const open = seen !== null && now - seen < OPEN_MS;
    if (had) {
      had.chats += chats;
      had.vscodeOpen ||= open;
      return;
    }
    if (found.size >= MAX_FOLDERS || !isDir(folder)) return;
    found.set(k, { folder, name: path.basename(folder) || folder, chats, vscodeOpen: open, from, inProjects: key(path.dirname(path.resolve(folder))) === projectsKey });
  };
  const chats = db.prepare(`
    SELECT editor_folder AS folder, COUNT(*) AS n FROM runs r
    WHERE editor_folder IS NOT NULL AND alternative_of IS NULL AND NOT EXISTS (SELECT 1 FROM chat_turns t WHERE t.run_id = r.id)
    GROUP BY editor_folder COLLATE NOCASE ORDER BY MAX(created_at) DESC
  `).all() as { folder: string; n: number }[];
  const presence = db.prepare(`SELECT folder, last_seen FROM editor_presence ORDER BY last_seen DESC`).all() as { folder: string; last_seen: number }[];
  const seen = new Map(presence.map((p) => [key(p.folder), p.last_seen]));
  for (const c of chats) add(c.folder, "chats", c.n, seen.get(key(c.folder)) ?? null);
  for (const p of presence) add(p.folder, "vscode", 0, p.last_seen);
  try {
    for (const d of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (d.isDirectory() && !d.name.startsWith(".")) add(path.join(projectsDir, d.name), "projects", 0, seen.get(key(path.join(projectsDir, d.name))) ?? null);
    }
  } catch {
    /* no projects folder yet */
  }
  return [...found.values()].sort((a, b) => Number(b.vscodeOpen) - Number(a.vscodeOpen) || b.chats - a.chats || a.name.localeCompare(b.name));
}

/** The offered folder the website asked for (as stored on this computer), or a 400 with the reason. */
export function offeredFolder(db: Db, projectsDir: string, wanted: unknown): OfferedFolder {
  const w = typeof wanted === "string" ? wanted.trim() : "";
  const hit = w && path.isAbsolute(w) ? offeredFolders(db, projectsDir).find((f) => key(f.folder) === key(w)) : undefined;
  if (!hit)
    throw new EditorError(
      "This computer doesn't offer that folder to the website. It offers folders with VS Code chats, folders opened in VS Code with Runback, and the folders in its projects folder.",
      400,
    );
  return hit;
}

/** A new project's folder name: a plain name, never a path. */
export function projectName(v: unknown): string {
  const name = typeof v === "string" ? v.trim() : "";
  if (!name) throw new EditorError("Give the new project a name.", 400);
  if (name.length > 60) throw new EditorError("Use a project name of at most 60 characters.", 400);
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name) || name === "." || name === ".." || name.startsWith(".") || /[. ]$/.test(name))
    throw new EditorError("A project name is a plain folder name: letters, digits, spaces, - and _ (no slashes or other path characters).", 400);
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) throw new EditorError("That name is reserved on Windows. Choose another one.", 400);
  return name;
}

/**
 * Milestone 26: the folder on this computer that a name means, when a task asks for a new or uploaded
 * folder by name: <projectsDir>/<name> if it exists, else the one offered folder with that name.
 * null: there's none (a new folder may be made). Several offered folders with that name: a 409 (pick one).
 */
export function folderNamed(db: Db, projectsDir: string, rawName: unknown): string | null {
  const name = projectName(rawName);
  const inProjects = path.join(projectsDir, name);
  if (isDir(inProjects)) return fs.realpathSync.native(inProjects);
  const same = offeredFolders(db, projectsDir).filter((f) => f.name.toLowerCase() === name.toLowerCase());
  if (same.length > 1) throw new EditorError(`This computer has ${same.length} folders called “${name}”. Choose the one you mean in the folder list.`, 409);
  return same[0]?.folder ?? null;
}

/** Milestone 26: a folder directly in the projects folder (made by New folder or Upload): each reply is saved into it. */
export function inProjectsFolder(projectsDir: string, folder: string): boolean {
  const dir = fs.existsSync(projectsDir) ? fs.realpathSync.native(projectsDir) : path.resolve(projectsDir);
  return key(path.dirname(path.resolve(folder))) === key(dir);
}

/** Create <projectsDir>/<name> for a new project. Refuses one that already exists (open it from the folder list instead). */
export function createProjectFolder(projectsDir: string, rawName: unknown): string {
  const name = projectName(rawName);
  const folder = path.join(projectsDir, name);
  if (fs.existsSync(folder)) throw new EditorError(`“${name}” already exists in the projects folder. Choose it from the folder list to work in it, or pick another name.`, 409);
  fs.mkdirSync(folder, { recursive: true });
  return fs.realpathSync.native(folder);
}
