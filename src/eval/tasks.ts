import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "../config";
import { manifestHash, type Manifest } from "../core/checkpoints";
import { classifyTask } from "../core/classify";
import { sha256, walkFiles } from "../core/workspace";

// Benchmark task definitions (evals/tasks.json) and their versions.
// A result is comparable with another only if both used the same fixture
// version and the same grader version.

export interface EvalTask {
  id: string;
  fixture: string;
  task: string;
  /** Scripted mocks that are meant to attempt this task ($0 suite). */
  mocks: string[];
  /** Router category, from the same classifier ordinary tasks use. */
  category: string;
  fixtureDir: string;
  graderDir: string;
  fixtureVersion: string;
  graderVersion: string;
  graderDescription: string;
}

export const EVALS_DIR = path.join(repoRoot, "evals");

/** Hash of every file's path and contents in a folder (a version id). */
export function dirVersion(dir: string): string {
  const files: Manifest["files"] = {};
  for (const e of walkFiles(dir)) if (e.kind === "file") files[e.path] = sha256(fs.readFileSync(path.join(dir, e.path)));
  return manifestHash({ files }).slice(0, 12);
}

export function loadEvalTasks(evalsDir = EVALS_DIR, fixturesDir = path.join(repoRoot, "fixtures")): EvalTask[] {
  const raw = JSON.parse(fs.readFileSync(path.join(evalsDir, "tasks.json"), "utf8")) as { tasks: Array<Pick<EvalTask, "id" | "fixture" | "task" | "mocks">> };
  return raw.tasks.map((t) => {
    const fixtureDir = path.join(fixturesDir, t.fixture);
    const graderDir = path.join(evalsDir, "graders", t.id);
    const meta = JSON.parse(fs.readFileSync(path.join(graderDir, "grader.json"), "utf8")) as { version: string; description: string };
    return {
      ...t,
      category: classifyTask(t.task).category,
      fixtureDir,
      graderDir,
      fixtureVersion: dirVersion(fixtureDir),
      // The declared version plus a content hash: editing a grader without bumping it still changes the version.
      graderVersion: `v${meta.version}-${dirVersion(graderDir)}`,
      graderDescription: meta.description,
    };
  });
}

/** task id → current versions, for keeping only comparable results in routing. */
export function currentVersions(tasks = loadEvalTasks()): Map<string, { fixtureVersion: string; graderVersion: string }> {
  return new Map(tasks.map((t) => [t.id, { fixtureVersion: t.fixtureVersion, graderVersion: t.graderVersion }]));
}
