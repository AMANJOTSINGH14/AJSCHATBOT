import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { checkOutputDir, saveTurnToOutputDir } from "../src/core/outputDir";
import { sendFollowUp } from "../src/server/chat";
import { enqueueRun } from "../src/server/runService";
import { getRun, openDb } from "../src/store/db";
import { emptyProject, rmrf, tmpDir } from "./helpers";

const write = (dir: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};

describe("save folder for new projects", () => {
  it("checks the folder: required, absolute, new or empty (a .git folder is fine), outside the data dir", () => {
    const root = tmpDir();
    try {
      const data = path.join(root, "data");
      expect(() => checkOutputDir("", data)).toThrow(/Choose the folder/);
      expect(() => checkOutputDir(undefined, data)).toThrow(/Choose the folder/);
      expect(() => checkOutputDir("rel/dir", data)).toThrow(/full path/);
      expect(() => checkOutputDir(path.join(root, "missing", "app"), data)).toThrow(/parent folder does not exist/);
      expect(checkOutputDir(path.join(root, "app"), data)).toMatchObject({ exists: false });
      fs.mkdirSync(path.join(root, "repo", ".git"), { recursive: true });
      expect(checkOutputDir(path.join(root, "repo"), data)).toMatchObject({ exists: true });
      write(root, "used/a.txt", "x");
      expect(() => checkOutputDir(path.join(root, "used"), data)).toThrow(/not empty \(a\.txt\)/);
      fs.mkdirSync(data);
      expect(() => checkOutputDir(path.join(data, "app"), data)).toThrow(/data directory/);
    } finally {
      rmrf(root);
    }
  });

  it("copies only the turn's changes, never overwrites the user's edits, and is idempotent", () => {
    const root = tmpDir();
    try {
      const [base, work, out] = ["base", "work", "out"].map((d) => path.join(root, d));
      for (const d of [base, work, out]) fs.mkdirSync(d);
      // Turn 1: new files.
      write(work, "src/app.js", "v1");
      write(work, "README.md", "hello");
      expect(saveTurnToOutputDir(base, work, out)).toMatchObject({ written: ["README.md", "src/app.js"], conflicts: [] });
      // Re-running (e.g. after a crash) finds them already there.
      expect(saveTurnToOutputDir(base, work, out)).toMatchObject({ written: [], unchanged: ["README.md", "src/app.js"] });

      // Turn 2 builds on turn 1. Meanwhile the user edited README.md in their folder.
      rmrf(base);
      fs.cpSync(work, base, { recursive: true });
      write(out, "README.md", "my own words");
      write(work, "README.md", "agent rewrite");
      write(work, "src/app.js", "v2");
      write(work, "src/util.js", "u");
      const r = saveTurnToOutputDir(base, work, out);
      expect(r.written).toEqual(["src/app.js", "src/util.js"]);
      expect(r.conflicts).toEqual(["README.md"]);
      expect(fs.readFileSync(path.join(out, "README.md"), "utf8")).toBe("my own words"); // kept

      // Turn 3 deletes a file; a folder where a file would go is a conflict, not a crash.
      rmrf(base);
      fs.cpSync(work, base, { recursive: true });
      fs.rmSync(path.join(work, "src/util.js"));
      write(work, "docs", "a file named docs");
      fs.mkdirSync(path.join(out, "docs"));
      const r3 = saveTurnToOutputDir(base, work, out);
      expect(r3.deleted).toEqual(["src/util.js"]);
      expect(r3.conflicts).toEqual(["docs"]);
      expect(fs.existsSync(path.join(out, "src/util.js"))).toBe(false);
      expect(() => saveTurnToOutputDir(base, work, path.join(root, "gone"))).toThrow(/missing/);
    } finally {
      rmrf(root);
    }
  });

  it("follow-up messages keep the chat's save folder; the folder is created only when the chat starts", () => {
    const data = tmpDir();
    const db = openDb(":memory:");
    const project = emptyProject();
    try {
      const paths = appPaths(data);
      const first = enqueueRun(db, paths, { task: "Start a CLI", source: project, modelId: "mock-explore-v1", dataPolicy: { allowedProviders: [] } });
      expect(fs.existsSync(project.outputDir)).toBe(true);
      const row = getRun(db, first.runId)!;
      expect(row.output_dir).toBe(fs.realpathSync(project.outputDir));
      expect(row.source_label).toBe(row.output_dir);
      db.prepare("UPDATE runs SET status='succeeded', final_text='done' WHERE id=?").run(first.runId);
      const next = sendFollowUp(db, paths, first.runId, "Add tests");
      expect(getRun(db, next.runId)!.output_dir).toBe(row.output_dir);
    } finally {
      db.close();
      rmrf(data);
      rmrf(path.dirname(project.outputDir));
    }
  });
});
