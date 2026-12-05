import fs from "node:fs";
import path from "node:path";
import type { RunState } from "./journal";
import type { Message } from "./types";
import { sha256, walkFiles } from "./workspace";

// Checkpoints for "Compare from here". Read snapshotWorkspace() and restoreWorkspace().
//
// A checkpoint is taken at every COMPLETED tool boundary of a direct-path agent
// loop: all tool calls of the last model response have results and the state is
// saved, so nothing is half-done. It holds:
//   - the exact workspace (including the user's uncommitted changes that were
//     copied in, and everything the agent changed so far) as a manifest of
//     path → content hash, with the contents in a content-addressed object store
//     (unchanged files are stored once, however many checkpoints there are)
//   - the durable run state (messages, action log, stored references, session)
// The run's task, pinned rules, settings and data policy live on the run row
// and are copied to every branch. A checkpoint is never modified after it is written.

export interface Manifest {
  /** path → sha256 of the contents. Symlinks are recorded as "symlink:<target>" and not restored. */
  files: Record<string, string>;
}

export interface CheckpointRecord {
  id: string;
  runId: string;
  scope: string;
  /** Completed model responses at this boundary (0 = before the first call). */
  step: number;
  session: number;
  label: string;
  fileCount: number;
  manifestHash: string;
  manifest: Manifest;
  state: RunState;
  createdAt: string;
}

/** Store every file of `dir` in the object store and return its manifest. */
export function snapshotWorkspace(dir: string, objectsDir: string): Manifest {
  fs.mkdirSync(objectsDir, { recursive: true });
  const files: Record<string, string> = {};
  for (const e of walkFiles(dir)) {
    const full = path.join(dir, e.path);
    if (e.kind === "symlink") {
      files[e.path] = `symlink:${fs.readlinkSync(full)}`;
      continue;
    }
    const buf = fs.readFileSync(full);
    const hash = sha256(buf);
    const obj = path.join(objectsDir, hash);
    if (!fs.existsSync(obj)) {
      // Write to a temp name first so a crash never leaves a truncated object under its final name.
      const tmp = `${obj}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, obj);
    }
    files[e.path] = hash;
  }
  return { files };
}

/** A stable fingerprint of a manifest (same files and contents ⇒ same hash). */
export function manifestHash(m: Manifest): string {
  const keys = Object.keys(m.files).sort();
  return sha256(keys.map((k) => `${k}\0${m.files[k]}`).join("\n"));
}

/**
 * Recreate a checkpoint's workspace in an EMPTY directory. Every file is
 * verified against its hash. Returns paths that could not be restored (symlinks).
 */
export function restoreWorkspace(m: Manifest, objectsDir: string, dest: string): { skipped: string[] } {
  if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0) throw new Error(`Restore target is not empty: ${dest}`);
  fs.mkdirSync(dest, { recursive: true });
  const skipped: string[] = [];
  for (const [rel, hash] of Object.entries(m.files)) {
    if (hash.startsWith("symlink:")) {
      skipped.push(rel);
      continue;
    }
    const buf = fs.readFileSync(path.join(objectsDir, hash));
    if (sha256(buf) !== hash) throw new Error(`Checkpoint object for ${rel} is corrupted.`);
    const out = path.join(dest, ...rel.split("/"));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, buf);
  }
  return { skipped };
}

/** Human-readable description of a boundary: what the last tool calls did. */
export function describeBoundary(state: RunState): string {
  if (state.steps === 0) return "Start (before the first model call)";
  let lastAssistant = -1;
  for (let i = state.messages.length - 1; i >= 0; i--) {
    if (state.messages[i].role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  const results = state.messages.slice(lastAssistant + 1).flatMap((m: Message) => (m.role === "tool" ? [m.result] : []));
  const actions = state.actions ?? [];
  const parts = results.map((r) => {
    const a = actions.find((x) => x.callId === r.callId);
    const target = a?.target ? ` ${a.target}` : "";
    const outcome = a?.blockedBy ? `blocked by ${a.blockedBy}` : r.ok ? "ok" : `failed${a?.summary ? ` (${a.summary.slice(0, 80)})` : ""}`;
    return `${r.name}${target} → ${outcome}`;
  });
  return `After step ${state.steps}: ${parts.join("; ") || "no tool calls"}`;
}
