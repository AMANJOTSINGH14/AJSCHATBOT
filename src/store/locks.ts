import fs from "node:fs";
import path from "node:path";
import { pathCovered } from "../core/constraints";
import { normaliseRelPath } from "../core/paths";
import type { Db } from "./db";

// Milestone 20: files and folders locked for the agent in VS Code. A lock belongs to a folder (every
// VS Code chat in it). Each turn gets the folder's locks as enforced rules when it is queued
// (runService.planRoute); nothing is written into your folder.

export interface FolderLock {
  /** Relative to the folder, "/" separators; a folder ends with "/". */
  path: string;
  createdAt: string;
}

export class LockPathError extends Error {}

/**
 * A lock path from the user: relative, inside the folder, no "..". A path naming an existing folder
 * (or ending with "/") becomes "dir/", so it covers everything under it.
 */
export function normaliseLockPath(raw: unknown, folder: string): string {
  const text = typeof raw === "string" ? raw.trim().replace(/\\/g, "/") : "";
  if (!text) throw new LockPathError("Name a file or folder to lock.");
  if (text.includes("\0")) throw new LockPathError("Invalid path.");
  if (path.isAbsolute(text) || /^[A-Za-z]:/.test(text) || text.startsWith("/")) throw new LockPathError("Use a path relative to the folder, for example legacy/ or src/config.js.");
  const isDir = text.endsWith("/");
  const rel = normaliseRelPath(text.replace(/\/+$/, ""));
  if (rel === "." || rel === "") throw new LockPathError("Lock a file or folder inside the project, not the whole project.");
  if (rel === ".." || rel.startsWith("../") || rel.split("/").includes("..")) throw new LockPathError("That path is outside the folder.");
  if (isDir) return `${rel}/`;
  try {
    if (fs.statSync(path.join(folder, ...rel.split("/"))).isDirectory()) return `${rel}/`;
  } catch {
    /* doesn't exist (yet): locking it blocks creating it */
  }
  return rel;
}

export function listLocks(db: Db, folder: string): FolderLock[] {
  return (db.prepare(`SELECT path, created_at FROM editor_locks WHERE folder = ? ORDER BY path COLLATE NOCASE`).all(folder) as { path: string; created_at: string }[]).map((r) => ({ path: r.path, createdAt: r.created_at }));
}

/** Add a lock (adding the same path again changes nothing). */
export function addLock(db: Db, folder: string, rel: string): { lock: FolderLock; added: boolean } {
  const now = new Date().toISOString();
  const info = db.prepare(`INSERT OR IGNORE INTO editor_locks (folder, path, created_at) VALUES (?, ?, ?)`).run(folder, rel, now);
  const row = db.prepare(`SELECT path, created_at FROM editor_locks WHERE folder = ? AND path = ?`).get(folder, rel) as { path: string; created_at: string };
  return { lock: { path: row.path, createdAt: row.created_at }, added: info.changes > 0 };
}

export function removeLock(db: Db, folder: string, rel: string): boolean {
  return db.prepare(`DELETE FROM editor_locks WHERE folder = ? AND path = ?`).run(folder, rel).changes > 0;
}

/** The lock (if any) that covers a path. */
export function lockFor(locks: FolderLock[], rel: string): FolderLock | undefined {
  return locks.find((l) => pathCovered(l.path, rel));
}
