import fs from "node:fs";
import path from "node:path";
import { copyTree, diffWorkspace, hashFile } from "./workspace";

// Combines the changes that parallel roles made in their own workspace copies.
// A conflict = two roles changed the same file to different contents.

export interface RoleChangeSet {
  role: string;
  dir: string;
  /** Files this role is responsible for (wins a conflict on them). */
  owns: (relPath: string) => boolean;
}

export interface MergeResult {
  applied: Array<{ path: string; role: string; change: "added" | "modified" | "deleted" }>;
  conflicts: Array<{ path: string; roles: string[]; kept: string; reason: string }>;
}

/** Rebuild `dest` as baseline + every role's changes. Deterministic, so safe to re-run after a crash. */
export function mergeRoleChanges(baseline: string, sets: RoleChangeSet[], dest: string): MergeResult {
  const byPath = new Map<string, Array<{ set: RoleChangeSet; change: "added" | "modified" | "deleted"; hash: string }>>();
  for (const set of sets) {
    for (const c of diffWorkspace(baseline, set.dir)) {
      const list = byPath.get(c.path) ?? [];
      list.push({ set, change: c.change, hash: hashFile(path.join(set.dir, c.path)) });
      byPath.set(c.path, list);
    }
  }

  fs.rmSync(dest, { recursive: true, force: true });
  copyTree(baseline, dest);

  const result: MergeResult = { applied: [], conflicts: [] };
  for (const [file, edits] of [...byPath].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let winner = edits[0];
    if (new Set(edits.map((e) => e.hash)).size > 1) {
      winner = edits.find((e) => e.set.owns(file)) ?? edits[0];
      result.conflicts.push({
        path: file,
        roles: edits.map((e) => e.set.role),
        kept: winner.set.role,
        reason: `${edits.map((e) => e.set.role).join(" and ")} changed ${file} differently; kept ${winner.set.role}'s version (it owns this file).`,
      });
    }
    const target = path.join(dest, file);
    if (winner.change === "deleted") fs.rmSync(target, { force: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(winner.set.dir, file), target);
    }
    result.applied.push({ path: file, role: winner.set.role, change: winner.change });
  }
  return result;
}
