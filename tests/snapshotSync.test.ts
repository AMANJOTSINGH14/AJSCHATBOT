import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentChanges, compareWithTested, fingerprint, keysOf, manifestPath, readManifest, takeTurnSnapshot } from "../src/core/editorSnapshot";
import { runVerification } from "../src/core/verify";
import { FakeSandbox, rmrf, tmpDir } from "./helpers";

// Milestone 18: incremental snapshots. Every turn still has a complete frozen baseline, but files
// you didn't change are hard links to the previous baseline; manifests avoid re-hashing.

const write = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
const ino = (root: string, rel: string) => fs.statSync(path.join(root, ...rel.split("/")), { bigint: true }).ino;
/** Pretend the file was saved long ago (its modification time; its change time stays "now"). */
const age = (root: string, rel: string) => {
  const t = (Date.now() - 3_600_000) / 1000;
  fs.utimesSync(path.join(root, ...rel.split("/")), t, t);
};

function makeFolder(root: string, n = 30): string {
  const folder = path.join(root, "folder");
  for (let i = 0; i < n; i++) write(folder, `src/m${i % 5}/f${i}.js`, `export const v${i} = ${i};\n`);
  write(folder, "README.md", "hello\n");
  return folder;
}

const turn = (root: string, name: string) => ({ baseline: path.join(root, name, "baseline"), workspace: path.join(root, name, "workspace") });

describe("Milestone 18: incremental snapshots", () => {
  it("links files you didn't change to the previous baseline; a file you edited is a new copy", async () => {
    const root = tmpDir("rb-m18-link-");
    try {
      const folder = makeFolder(root);
      const t1 = turn(root, "t1");
      const r1 = await takeTurnSnapshot({ folder, ...t1, racyMs: 0 });
      expect(r1.linked).toBe(0);
      expect(r1.copied).toBe(31);
      expect(readManifest(t1.baseline, "baseline")).not.toBeNull();
      expect(readManifest(t1.workspace, "workspace")).not.toBeNull();
      // Manifests live NEXT TO the folders, never inside them (they are not project files).
      expect(fs.existsSync(manifestPath(t1.baseline))).toBe(true);
      expect(fs.readdirSync(t1.baseline).sort()).toEqual(["README.md", "src"]);

      write(folder, "src/m1/f1.js", "export const v1 = 'edited';\n");
      const t2 = turn(root, "t2");
      const r2 = await takeTurnSnapshot({ folder, ...t2, linkFrom: t1.baseline, racyMs: 0 });
      expect(r2.linked).toBe(30);
      expect(r2.copied).toBe(1);
      expect(ino(t2.baseline, "src/m0/f0.js")).toBe(ino(t1.baseline, "src/m0/f0.js"));
      expect(ino(t2.baseline, "src/m1/f1.js")).not.toBe(ino(t1.baseline, "src/m1/f1.js"));
      expect(read(t2.baseline, "src/m1/f1.js")).toBe("export const v1 = 'edited';\n");
      expect(read(t1.baseline, "src/m1/f1.js")).toBe("export const v1 = 1;\n");
      // Each turn's baseline is complete and equal to the folder at that moment.
      expect([...keysOf(t2.baseline).keys()].length).toBe(31);
      // The workspace is never linked: it's the agent's own copy.
      expect(ino(t2.workspace, "src/m0/f0.js")).not.toBe(ino(t2.baseline, "src/m0/f0.js"));
    } finally {
      rmrf(root);
    }
  });

  it("editing a workspace file in place never changes any baseline", async () => {
    const root = tmpDir("rb-m18-frozen-");
    try {
      const folder = makeFolder(root, 5);
      const t1 = turn(root, "t1");
      await takeTurnSnapshot({ folder, ...t1, racyMs: 0 });
      const t2 = turn(root, "t2");
      const r2 = await takeTurnSnapshot({ folder, ...t2, linkFrom: t1.baseline, racyMs: 0 });
      expect(r2.linked).toBe(6);
      // In place: same file, truncated and rewritten (what many tools do).
      const fd = fs.openSync(path.join(t2.workspace, "src", "m0", "f0.js"), "r+");
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, "changed by the agent\n", 0);
      fs.closeSync(fd);
      for (const t of [t1, t2]) expect(read(t.baseline, "src/m0/f0.js")).toBe("export const v0 = 0;\n");
      expect(agentChanges(t2.baseline, t2.workspace, folder, false).map((c) => c.path)).toEqual(["src/m0/f0.js"]);
    } finally {
      rmrf(root);
    }
  });

  it("racy files (saved right before the snapshot) are copied, not linked; a failing link falls back to a copy", async () => {
    const root = tmpDir("rb-m18-racy-");
    try {
      const folder = makeFolder(root, 4);
      const t1 = turn(root, "t1");
      await takeTurnSnapshot({ folder, ...t1 }); // default 2 s window: everything was just written
      const t2 = turn(root, "t2");
      const r2 = await takeTurnSnapshot({ folder, ...t2, linkFrom: t1.baseline });
      expect(r2.linked).toBe(0);
      expect(r2.copied).toBe(5);

      // Link fails (the earlier baseline lost the file): copied instead, with the right content.
      const t3 = turn(root, "t3");
      await takeTurnSnapshot({ folder, ...t3, racyMs: 0 });
      fs.rmSync(path.join(t3.baseline, "README.md"));
      const t4 = turn(root, "t4");
      const r4 = await takeTurnSnapshot({ folder, ...t4, linkFrom: t3.baseline, racyMs: 0 });
      expect(r4.linked).toBe(4);
      expect(r4.copied).toBe(1);
      expect(read(t4.baseline, "README.md")).toBe("hello\n");
    } finally {
      rmrf(root);
    }
  });

  it("Changes, carry-forward and tested fingerprints are the same with and without manifests; a same-size edit is still seen", async () => {
    const root = tmpDir("rb-m18-same-");
    try {
      const folder = makeFolder(root, 6);
      execFileSync("git", ["init", "-q", folder], { windowsHide: true });
      write(folder, ".gitignore", "coverage/\n");
      for (const rel of ["src/m0/f0.js", "src/m1/f1.js", "src/m2/f2.js", "README.md"]) age(folder, rel);
      const t1 = turn(root, "t1");
      await takeTurnSnapshot({ folder, ...t1 });
      // The agent: a same-size edit (0 -> 9), a new file, a deletion, an ignored build output.
      write(t1.workspace, "src/m0/f0.js", "export const v0 = 9;\n");
      write(t1.workspace, "src/new.js", "new\n");
      fs.rmSync(path.join(t1.workspace, "src", "m2", "f2.js"));
      write(t1.workspace, "coverage/x.txt", "x");
      const withManifest = agentChanges(t1.baseline, t1.workspace, folder, true);
      const printWith = fingerprint(t1.workspace, folder, true);
      expect(withManifest.map((c) => `${c.change}:${c.path}`)).toEqual(["modified:src/m0/f0.js", "deleted:src/m2/f2.js", "added:src/new.js"]);

      const t2 = turn(root, "t2");
      const r2 = await takeTurnSnapshot({ folder, ...t2, linkFrom: t1.baseline, previous: { runId: "t1", ...t1 } });
      expect(r2.carried.sort()).toEqual(["src/m0/f0.js", "src/m2/f2.js", "src/new.js"]);
      expect(read(t2.workspace, "src/m0/f0.js")).toBe("export const v0 = 9;\n");

      for (const d of [t1.baseline, t1.workspace]) fs.rmSync(manifestPath(d));
      expect(agentChanges(t1.baseline, t1.workspace, folder, true)).toEqual(withManifest);
      expect(fingerprint(t1.workspace, folder, true)).toEqual(printWith);
      // The tested comparison gives the same answer using the latest snapshot's keys.
      expect(compareWithTested(folder, printWith, { knownFrom: t2.baseline })).toEqual(compareWithTested(folder, printWith));
    } finally {
      rmrf(root);
    }
  });

  it("trusts a workspace manifest only while the file's stat is unchanged and not racy", async () => {
    const root = tmpDir("rb-m18-trust-");
    try {
      const folder = makeFolder(root, 2);
      age(folder, "src/m0/f0.js"); // settled
      const t1 = turn(root, "t1");
      await takeTurnSnapshot({ folder, ...t1 });
      const m = JSON.parse(fs.readFileSync(manifestPath(t1.workspace), "utf8"));
      for (const rel of ["src/m0/f0.js", "src/m1/f1.js"]) m.files[rel].key = "t:from-the-manifest";
      fs.writeFileSync(manifestPath(t1.workspace), JSON.stringify(m));
      const keys = keysOf(t1.workspace);
      expect(keys.get("src/m0/f0.js")).toBe("t:from-the-manifest"); // stat unchanged: not read again
      expect(keys.get("src/m1/f1.js")).not.toBe("t:from-the-manifest"); // saved just now: always re-read
    } finally {
      rmrf(root);
    }
  });

  it("'fails on the original code too?' runs on a scratch copy, never in the baseline", async () => {
    const root = tmpDir("rb-m18-verify-");
    try {
      const [baseline, workspace, scratch] = ["baseline", "workspace", "scratch"].map((d) => path.join(root, d));
      for (const d of [baseline, workspace]) {
        write(d, "package.json", JSON.stringify({ scripts: { test: "node --test", build: "tsc" } }));
        write(d, "a.test.js", "test\n");
      }
      const dirs: string[] = [];
      const sandbox = new FakeSandbox((_argv, opts) => {
        dirs.push(opts.workspace);
        write(opts.workspace, "dist/out.txt", "build output"); // a check that writes where it runs
        return { exitCode: 1 };
      });
      const checks = await runVerification({ baseline, workspace, scratchDir: scratch, sandbox, timeoutMs: 1000 });
      expect(checks.find((c) => c.id === "existing_tests")?.status).toBe("preexisting_failure");
      expect(dirs).not.toContain(baseline);
      expect(dirs).toContain(path.join(scratch, "original"));
      expect(fs.existsSync(path.join(baseline, "dist"))).toBe(false);
    } finally {
      rmrf(root);
    }
  });
});
