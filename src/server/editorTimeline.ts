import fs from "node:fs";
import path from "node:path";
import type { AppPaths } from "../config";
import { compareWithTested, fingerprint, isBinaryFile } from "../core/editorSnapshot";
import { getRun, TERMINAL_STATUSES, type Db } from "../store/db";
import { alternativesOf, latestBaselineOf, snapshotOf } from "../store/editor";
import { addLock, listLocks, LockPathError, normaliseLockPath, removeLock } from "../store/locks";
import { getSnapshot, NotFound, requestSnapshot, type SnapshotRow } from "./contextService";
import { chatTurns, EditorError, exclude, realFolder } from "./editorService";

// Milestone 20 (VS Code): locks you can see, and a timeline of checkpoints.
//   Locks: per folder; each turn gets them as enforced rules when it is queued (runService.planRoute).
//   Checkpoints: every turn froze your saved files when it started (its baseline). "Compare with now"
//   and "Rewind files" use that baseline; the extension does the rewinding itself, through VS Code.
//   "Branch from here": a Milestone 12 context export cut before that message, for a new chat.

// ---------------------------------------------------------------- locks

function lockPathOf(raw: unknown, folder: string): string {
  try {
    return normaliseLockPath(raw, folder);
  } catch (err) {
    if (err instanceof LockPathError) throw new EditorError(err.message, 400);
    throw err;
  }
}

/** A reply running in this folder keeps the rules it started with: a lock change applies from the next turn. */
function runningNote(db: Db, folder: string): string | null {
  const busy = db.prepare(`SELECT 1 FROM runs WHERE editor_folder = ? COLLATE NOCASE AND status IN ('queued','running') LIMIT 1`).get(folder);
  return busy ? "A reply is running: it keeps the locks it started with. This change applies from the next message." : null;
}

export function editorLocks(db: Db, folder: unknown) {
  const real = realFolder(folder);
  return { folder: real, locks: listLocks(db, real), note: runningNote(db, real) };
}

export function lockEditorPath(db: Db, body: Record<string, unknown>) {
  const folder = realFolder(body.folder);
  const rel = lockPathOf(body.path, folder);
  const { lock, added } = addLock(db, folder, rel);
  return { folder, lock, added, locks: listLocks(db, folder), note: runningNote(db, folder) };
}

export function unlockEditorPath(db: Db, body: Record<string, unknown>) {
  const folder = realFolder(body.folder);
  const rel = lockPathOf(body.path, folder);
  // A lock is stored as it was normalised when it was added: a folder ends with "/".
  const removed = removeLock(db, folder, rel) || removeLock(db, folder, rel.endsWith("/") ? rel.slice(0, -1) : `${rel}/`);
  if (!removed) throw new EditorError(`${rel} isn't locked.`, 404);
  return { folder, removed: rel, locks: listLocks(db, folder), note: runningNote(db, folder) };
}

// ---------------------------------------------------------------- checkpoints

export interface Checkpoint {
  runId: string;
  /** Position of the message in the chat (1 = the first). */
  n: number;
  message: string;
  /** When your files were copied for this turn (null: not copied). */
  at: string | null;
  createdAt: string;
  modelId: string;
  status: string;
  checkOnly: boolean;
  costUsd: number;
  /** Other models' tries of this turn (Milestone 19); the version in use, if not the turn's own. */
  tries: number;
  adopted: string | null;
  available: boolean;
  reason: string | null;
}

/** The chat's checkpoints, newest first: where each message started. */
export function editorCheckpoints(db: Db, id: string): { chatId: string; checkpoints: Checkpoint[] } {
  const { root, turns } = chatTurns(db, id);
  const list = turns.map((t, i): Checkpoint => {
    const row = getRun(db, t.id)!;
    const snap = snapshotOf(row);
    const tries = alternativesOf(db, row.id);
    const copied = Boolean(snap?.at);
    const present = copied && fs.existsSync(row.baseline);
    return {
      runId: row.id,
      n: i + 1,
      message: t.message.slice(0, 300),
      at: snap?.at ?? null,
      createdAt: row.created_at,
      modelId: row.model_id,
      status: row.status,
      checkOnly: Boolean(row.check_only),
      costUsd: row.cost_usd + tries.reduce((s, a) => s + (a.cost_usd || 0), 0),
      tries: tries.length,
      adopted: row.adopted_alt ?? null,
      available: present,
      reason: present ? null : copied ? "This checkpoint's copy of your files no longer exists." : TERMINAL_STATUSES.includes(row.status) ? "This turn never copied your files." : "Your files are being copied for this turn.",
    };
  });
  return { chatId: root.id, checkpoints: list.reverse() };
}

function checkpointRun(db: Db, runId: string) {
  const run = getRun(db, runId);
  if (!run?.editor_folder || run.alternative_of) throw new EditorError("Checkpoint not found.", 404);
  const snap = snapshotOf(run);
  if (!snap?.at || !fs.existsSync(run.baseline)) throw new EditorError("This checkpoint isn't available (its copy of your files doesn't exist).", 409);
  return { run, snap, folder: run.editor_folder };
}

/**
 * "Compare with now": the project files that differ between a checkpoint (your saved files when that
 * message started) and your folder now. Reads only; unsaved editors are the extension's business.
 */
export function checkpointSince(db: Db, paths: AppPaths, runId: string) {
  const { run, snap, folder } = checkpointRun(db, runId);
  const opts = { exclude: exclude(paths) };
  const then = fingerprint(run.baseline, folder, snap.git, opts);
  const cmp = compareWithTested(folder, then, { ...opts, knownFrom: latestBaselineOf(db, folder, "") ?? undefined });
  const file = (rel: string) => ({ path: rel, binary: isBinaryFile(path.join(run.baseline, ...rel.split("/"))), key: then[rel] });
  return {
    runId,
    at: snap.at,
    same: cmp.match,
    /** In both, different content now. */
    changed: cmp.differ.map(file),
    /** In your folder now, not at the checkpoint (rewinding deletes them). */
    added: cmp.onlyYours.map((p) => ({ path: p })),
    /** At the checkpoint, not in your folder now (rewinding recreates them). */
    deleted: cmp.onlyTested.map(file),
  };
}

// ---------------------------------------------------------------- branch

function contextStatus(s: SnapshotRow) {
  return { id: s.id, status: s.status, tokens: s.tokens, throughTurn: s.through_turn, error: s.error };
}

/**
 * "Branch from here": what a new chat needs to start where message N started: the conversation
 * before it (a context export cut at message N-1; none for the first message) and message N itself.
 * Nothing about the original chat changes. A long conversation is condensed by the worker first.
 */
export async function branchFrom(db: Db, paths: AppPaths, id: string, turnId: unknown) {
  const { root, turns } = chatTurns(db, id);
  const i = turns.findIndex((t) => t.id === turnId);
  if (i < 0) throw new EditorError("That message isn't part of this chat.", 404);
  const turn = getRun(db, turns[i].id)!;
  if (turn.check_only) throw new EditorError("Branch from a message you sent (this turn only re-ran the checks).", 400);
  const base = { chatId: root.id, runId: turn.id, n: i + 1, message: turns[i].message, title: root.task.slice(0, 120) };
  if (i === 0) return { ...base, context: null };
  try {
    const { snapshot } = await requestSnapshot(db, paths, root.id, turns[i - 1].id);
    return { ...base, context: contextStatus(snapshot) };
  } catch (err) {
    if (err instanceof NotFound) throw new EditorError(err.message, 404);
    throw err;
  }
}

/** A context export's progress (for a branch whose conversation is being condensed). */
export function editorContextStatus(db: Db, snapshotId: string) {
  const s = getSnapshot(db, Number(snapshotId));
  if (!s) throw new EditorError("That context no longer exists.", 404);
  return contextStatus(s);
}
