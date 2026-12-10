import fs from "node:fs";
import path from "node:path";
import type { AppPaths } from "../config";
import { isBinaryContent } from "../core/contentKey";
import { unifiedPatch } from "../core/workspace";
import { getRun, type Db } from "../store/db";
import { workerStatus } from "../store/queue";
import { chatTurns, editorChanges, realFolder } from "./editorService";

// Milestone 22: the web app's Code space. This computer's VS Code chats live in the same data folder
// as the web app's own chats, so the web can show them. It can also run a follow-up (the worker that
// runs VS Code chats takes a fresh snapshot of the folder's saved files, as for a message sent in
// VS Code). Apply stays in VS Code: only the editor can see unsaved edits.

/** The extension reports its folder every few seconds; the database is written at most this often per folder. */
const PRESENCE_WRITE_MS = 10_000;
/** VS Code counts as open on a folder for this long after its last report. */
export const PRESENCE_OPEN_MS = 30_000;
/** A file's diff shown on the web is cut after this many characters. */
export const MAX_PATCH_CHARS = 200_000;

const lastWrites = new WeakMap<Db, Map<string, number>>();

/** The extension is connected and has this folder open (called with its token, from its heartbeat). */
export function recordPresence(db: Db, folder: unknown, now = Date.now()): { ok: true } {
  const real = realFolder(folder);
  let seen = lastWrites.get(db);
  if (!seen) lastWrites.set(db, (seen = new Map()));
  const key = real.toLowerCase();
  if (now - (seen.get(key) ?? 0) >= PRESENCE_WRITE_MS) {
    db.prepare(`INSERT INTO editor_presence (folder, last_seen) VALUES (?, ?) ON CONFLICT(folder) DO UPDATE SET last_seen = excluded.last_seen`).run(real, now);
    seen.set(key, now);
  }
  return { ok: true };
}

export interface CodeFolder {
  folder: string;
  name: string;
  chats: number;
  latestAt: string | null;
  vscode: { open: boolean; lastSeenMsAgo: number | null };
}

export interface CodeStatus {
  /** This computer's Runback: a worker that runs VS Code chats (the hosted service's worker doesn't). */
  runback: { online: boolean; lastSeenMsAgo: number | null };
  folders: CodeFolder[];
}

export function codeStatus(db: Db, now = Date.now()): CodeStatus {
  const w = workerStatus(db, { editorRuns: true });
  const presence = new Map(
    (db.prepare(`SELECT folder, last_seen FROM editor_presence`).all() as { folder: string; last_seen: number }[]).map((p) => [p.folder.toLowerCase(), p]),
  );
  const rows = db.prepare(`
    SELECT editor_folder AS folder, COUNT(*) AS chats, MAX(created_at) AS latest FROM runs r
    WHERE editor_folder IS NOT NULL AND alternative_of IS NULL AND NOT EXISTS (SELECT 1 FROM chat_turns t WHERE t.run_id = r.id)
    GROUP BY editor_folder COLLATE NOCASE
  `).all() as { folder: string; chats: number; latest: string }[];
  const folders = new Map<string, CodeFolder>();
  const vscode = (folder: string) => {
    const p = presence.get(folder.toLowerCase());
    const ago = p ? Math.max(0, now - p.last_seen) : null;
    return { open: ago !== null && ago < PRESENCE_OPEN_MS, lastSeenMsAgo: ago };
  };
  for (const r of rows) folders.set(r.folder.toLowerCase(), { folder: r.folder, name: path.basename(r.folder) || r.folder, chats: r.chats, latestAt: r.latest, vscode: vscode(r.folder) });
  // A folder VS Code has open with no chat yet is listed too (while it's open).
  for (const p of presence.values()) {
    const key = p.folder.toLowerCase();
    if (folders.has(key)) continue;
    const v = vscode(p.folder);
    if (v.open) folders.set(key, { folder: p.folder, name: path.basename(p.folder) || p.folder, chats: 0, latestAt: null, vscode: v });
  }
  const list = [...folders.values()].sort((a, b) => Number(b.vscode.open) - Number(a.vscode.open) || (b.latestAt ?? "").localeCompare(a.latestAt ?? ""));
  return { runback: { online: w.online, lastSeenMsAgo: w.lastHeartbeatMsAgo ?? null }, folders: list };
}

function readText(dir: string, rel: string): string {
  const file = path.join(dir, ...rel.split("/"));
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function readBytes(dir: string, rel: string): Buffer | null {
  const file = path.join(dir, ...rel.split("/"));
  return fs.existsSync(file) && fs.lstatSync(file).isFile() ? fs.readFileSync(file) : null;
}

/** A VS Code chat's current changes as the web shows them: each file with its diff (Apply is in VS Code). */
export function codeChatChanges(db: Db, paths: AppPaths, id: string) {
  const { root } = chatTurns(db, id); // refuses a chat that wasn't started from VS Code (400)
  const changes = editorChanges(db, paths, id);
  const run = changes.runId ? getRun(db, changes.runId) : undefined;
  const files = changes.files.map((f) => {
    const before = run ? readBytes(run.baseline, f.path) : null;
    const after = run ? readBytes(run.workspace, f.path) : null;
    const binary = f.binary || Boolean((before && isBinaryContent(before)) || (after && isBinaryContent(after)));
    let patch: string | null = null;
    let cut = false;
    if (run && !binary) {
      patch = unifiedPatch(f.path, f.change, readText(run.baseline, f.path), readText(run.workspace, f.path));
      if (patch.length > MAX_PATCH_CHARS) {
        patch = patch.slice(0, MAX_PATCH_CHARS);
        cut = true;
      }
    }
    // In your folder now: still as the turn started (ready to apply in VS Code), already like the agent's version, or changed since.
    const yours = f.disk === "base" ? "ready" : f.disk === "agent" ? "applied" : "changed";
    return { path: f.path, change: f.change, binary, locked: f.locked, yours, patch, cut };
  });
  return { chatId: root.id, folder: root.editor_folder, runId: changes.runId, status: changes.status, files };
}
