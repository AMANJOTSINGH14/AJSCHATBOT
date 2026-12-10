import fs from "node:fs";
import path from "node:path";
import { keysOf, readManifest, statRecord, writeManifest, type ManifestEntry } from "./editorSnapshot";
import { walkFiles } from "./workspace";

// Milestone 25: a finished turn keeps one copy of each file the agent didn't change.
//
// Every VS Code turn has a frozen baseline (since Milestone 18 its unchanged files are shared with
// earlier baselines) and a workspace: a full, real copy the agent worked in. Once nothing can write
// to that workspace any more (the turn is finished and no longer in use: src/worker/compaction.ts
// decides), each of its files that is byte for byte the baseline's file becomes a hard link to it.
// The turn's files, their contents and its changes stay exactly the same; they're stored once.
// The turn's Team role copies and check scratch copies (copies of the same baseline) likewise.
//
// Safety: bytes are compared, never only content keys (keys treat CRLF and LF as equal). A file is
// replaced in one step (a link under a temporary name outside every copy, then a rename over it), so
// an interruption leaves each file either the old copy or the identical link. Whatever can't be
// replaced (open, locked, the link limit, another drive) is simply left as it is.

/** Links per file stay below this, so later snapshots can still link the same file (NTFS allows 1,023). */
export const MAX_LINKS = 500;
const CHUNK = 1 << 16;
/**
 * Files compared and linked at the same time. One: measured on Windows 10 / NTFS, 8 at a time was
 * no faster (the link and the rename dominate, ~1.5 ms a file) and slowed the next turn's snapshot.
 */
const CONCURRENCY = 1;
/** How often a paused compaction looks again. */
const PAUSE_MS = 250;

export interface CompactInput {
  baseline: string;
  workspace: string;
  /** Other copies of the same baseline (Team role copies, check scratch copies): no manifest, linked file by file. */
  extraDirs?: string[];
  /** Where the temporary links are made: emptied first, removed after. Must be on the same drive, outside every copy. */
  tmpDir: string;
  /** Checked between files: true = stop now. The workspace then keeps its old file list, which stays correct. */
  shouldStop?: () => boolean;
  /** Checked between files: true = wait (a run is working: don't compete with it for the disk). */
  shouldPause?: () => boolean;
  /** Tests only. */
  maxLinks?: number;
}

export interface CompactResult {
  /** Files now sharing the baseline's file. */
  linked: number;
  /** Files that already were the baseline's file. */
  already: number;
  /** Byte-identical files left as they were: open or locked, the link limit, or the link failed. */
  skipped: number;
  /** Bytes no longer stored twice. */
  bytes: number;
  /** The workspace's file list is now final. False when stopped or when there was nothing to compact. */
  final: boolean;
  stopped: boolean;
}

/** Same bytes? (Sizes are already known to be equal.) */
async function sameBytes(a: string, b: string): Promise<boolean> {
  const fa = await fs.promises.open(a, "r");
  try {
    const fb = await fs.promises.open(b, "r");
    try {
      const ba = Buffer.allocUnsafe(CHUNK);
      const bb = Buffer.allocUnsafe(CHUNK);
      for (;;) {
        const ra = await fa.read(ba, 0, CHUNK, null);
        const rb = await fb.read(bb, 0, CHUNK, null);
        if (ra.bytesRead !== rb.bytesRead) return false;
        if (ra.bytesRead === 0) return true;
        if (!ba.subarray(0, ra.bytesRead).equals(bb.subarray(0, rb.bytesRead))) return false;
      }
    } finally {
      await fb.close();
    }
  } finally {
    await fa.close();
  }
}

type Outcome = { result: "linked" | "already" | "skipped" | "different"; bytes: number };

/** Make `copy` a hard link to `base` if their bytes (and permissions) are identical. */
async function linkOne(base: string, copy: string, tmp: string, maxLinks: number): Promise<Outcome> {
  let b: fs.BigIntStats;
  let c: fs.BigIntStats;
  try {
    b = await fs.promises.lstat(base, { bigint: true });
    c = await fs.promises.lstat(copy, { bigint: true });
  } catch {
    return { result: "different", bytes: 0 };
  }
  if (!b.isFile() || !c.isFile()) return { result: "different", bytes: 0 };
  if (b.dev === c.dev && b.ino === c.ino) return { result: "already", bytes: 0 };
  if (b.size !== c.size || (b.mode & 0o777n) !== (c.mode & 0o777n)) return { result: "different", bytes: 0 };
  try {
    if (!(await sameBytes(base, copy))) return { result: "different", bytes: 0 };
  } catch {
    return { result: "skipped", bytes: 0 };
  }
  if (b.nlink >= BigInt(maxLinks)) return { result: "skipped", bytes: 0 };
  try {
    await fs.promises.link(base, tmp);
  } catch {
    return { result: "skipped", bytes: 0 };
  }
  try {
    await fs.promises.rename(tmp, copy);
    return { result: "linked", bytes: Number(c.size) };
  } catch {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    return { result: "skipped", bytes: 0 };
  }
}

/**
 * Link every file of a finished turn's copies that is byte for byte its baseline's file. Only for a
 * turn nothing writes to any more. Turns without manifests (before Milestone 18) are left as they are.
 */
export async function compactTurnCopies(input: CompactInput): Promise<CompactResult> {
  const out: CompactResult = { linked: 0, already: 0, skipped: 0, bytes: 0, final: false, stopped: false };
  const base = readManifest(input.baseline, "baseline");
  const ws = readManifest(input.workspace, "workspace");
  if (!base || !ws) return out;
  const maxLinks = input.maxLinks ?? MAX_LINKS;
  fs.rmSync(input.tmpDir, { recursive: true, force: true });
  fs.mkdirSync(input.tmpDir); // not recursive: a run folder deleted meanwhile (its chat was deleted) is never made again
  let n = 0;
  const one = async (rel: string, dir: string) => {
    const parts = rel.split("/");
    const r = await linkOne(path.join(input.baseline, ...parts), path.join(dir, ...parts), path.join(input.tmpDir, String(n++)), maxLinks);
    if (r.result === "linked") {
      out.linked++;
      out.bytes += r.bytes;
    } else if (r.result === "already") out.already++;
    else if (r.result === "skipped") out.skipped++;
  };
  try {
    // 1. The workspace. Its keys now (re-hashed where a file changed) become its final file list.
    //    Equal keys are a cheap first filter: identical bytes always have identical keys.
    const keys = ws.final ? null : keysOf(input.workspace);
    const todo: Array<[string, string]> = [];
    for (const [rel, key] of keys ?? []) if (base.files[rel]?.key === key) todo.push([rel, input.workspace]);
    // 2. The turn's other copies of the same baseline.
    for (const dir of input.extraDirs ?? []) for (const e of walkFiles(dir)) if (e.kind === "file" && base.files[e.path]) todo.push([e.path, dir]);
    let next = 0;
    const lane = async () => {
      while (next < todo.length && !out.stopped) {
        if (input.shouldStop?.()) out.stopped = true;
        else if (input.shouldPause?.()) await new Promise((r) => setTimeout(r, PAUSE_MS));
        else {
          const [rel, dir] = todo[next++];
          await one(rel, dir);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, lane));
    if (out.stopped) return out;
    // 3. Final: the same keys (every linked file had the same bytes), with the files' stats now.
    if (keys) {
      const files: Record<string, ManifestEntry> = {};
      for (const [rel, key] of keys) files[rel] = { ...statRecord(fs.lstatSync(path.join(input.workspace, ...rel.split("/")))), key };
      writeManifest(input.workspace, { version: 1, kind: "workspace", at: Date.now(), files, final: true });
    }
    out.final = true;
    return out;
  } finally {
    fs.rmSync(input.tmpDir, { recursive: true, force: true });
  }
}
