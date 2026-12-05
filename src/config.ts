import path from "node:path";
import { fileURLToPath } from "node:url";

// Filesystem locations shared by the server and the worker.

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface AppPaths {
  dataDir: string;
  dbFile: string;
  /** Per-run directories: <runsDir>/<runId>/{baseline,workspace}. */
  runsDir: string;
  /** Bundled sample projects (read-only sources). */
  fixturesDir: string;
}

export function appPaths(dataDir = process.env.HANDOFF_LAB_DATA_DIR ?? path.join(repoRoot, ".data")): AppPaths {
  return {
    dataDir,
    dbFile: path.join(dataDir, "handoff-lab.db"),
    runsDir: path.join(dataDir, "runs"),
    fixturesDir: path.join(repoRoot, "fixtures"),
  };
}
