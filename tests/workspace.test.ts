import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluatePermission, DEFAULT_SETTINGS, isApprovedCommand, parseCommand } from "../src/core/policy";
import { buildPatch, diffWorkspace, prepareRunDirs } from "../src/core/workspace";
import { copyFixture, rmrf, snapshot, tmpDir } from "./helpers";

let tmp: string;
beforeEach(() => (tmp = tmpDir()));
afterEach(() => rmrf(tmp));

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.autocrlf=false", ...args], { cwd, stdio: "pipe" }).toString();

describe("workspace copies and diffs", () => {
  it.skipIf(!hasGit)("preserves the user's uncommitted changes, never touches the original, and exports a git-applicable patch", () => {
    const repo = copyFixture("hello-service", path.join(tmp, "repo"));
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    // The user's own uncommitted work:
    fs.appendFileSync(path.join(repo, "README.md"), "\nUser's uncommitted line.\n");
    const original = snapshot(repo);

    const { baseline, workspace } = prepareRunDirs(repo, path.join(tmp, "run"));
    expect(fs.existsSync(path.join(workspace, ".git"))).toBe(false);
    expect(fs.readFileSync(path.join(workspace, "README.md"), "utf8")).toContain("User's uncommitted line.");

    // The agent edits the copy.
    fs.writeFileSync(path.join(workspace, "src/greet.js"), "export function greet(name) {\n  return `Hi, ${name}!`;\n}\n");
    fs.writeFileSync(path.join(workspace, "NEW.md"), "new\n");
    fs.rmSync(path.join(workspace, "package.json"));

    const changes = diffWorkspace(baseline, workspace);
    expect(changes.map((c) => `${c.change} ${c.path}`)).toEqual(["added NEW.md", "deleted package.json", "modified src/greet.js"]);
    // The user's uncommitted change is NOT attributed to the agent.
    expect(changes.find((c) => c.path === "README.md")).toBeUndefined();
    expect(snapshot(repo)).toEqual(original);

    // The patch applies cleanly onto the user's real folder state.
    const patchFile = path.join(tmp, "agent.patch");
    fs.writeFileSync(patchFile, buildPatch(changes));
    git(repo, "apply", "--check", patchFile);
    git(repo, "apply", patchFile);
    const after = snapshot(repo);
    expect(after["src/greet.js"]).toContain("Hi, ${name}!");
    expect(after["NEW.md"]).toBe("new\n");
    expect(after["package.json"]).toBeUndefined();
    expect(after["README.md"]).toContain("User's uncommitted line.");
  });

  it("supports an empty starting folder", () => {
    const { baseline, workspace } = prepareRunDirs(null, path.join(tmp, "run"));
    expect(fs.readdirSync(workspace)).toEqual([]);
    fs.writeFileSync(path.join(workspace, "index.js"), "console.log(1)\n");
    expect(diffWorkspace(baseline, workspace)).toMatchObject([{ path: "index.js", change: "added" }]);
  });

  it("never follows symlinks when diffing", () => {
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "outside secret");
    const { baseline, workspace } = prepareRunDirs(null, path.join(tmp, "run"));
    fs.symlinkSync(outside, path.join(workspace, "link"), "junction");
    const changes = diffWorkspace(baseline, workspace);
    expect(JSON.stringify(changes)).not.toContain("outside secret");
  });
});

describe("policy", () => {
  it("parses commands without a shell", () => {
    expect(parseCommand("npm  test")).toEqual(["npm", "test"]);
    expect(() => parseCommand("npm test; rm -rf /")).toThrow(/Shell syntax/);
    expect(() => parseCommand("echo $HOME")).toThrow(/Shell syntax/);
    expect(() => parseCommand("cat `x`")).toThrow(/Shell syntax/);
  });

  it("pre-approves only build/test commands", () => {
    expect(isApprovedCommand(["npm", "test"])).toBe(true);
    expect(isApprovedCommand(["node", "--test", "src/a.test.js"])).toBe(true);
    expect(isApprovedCommand(["npm", "install"])).toBe(false);
    expect(isApprovedCommand(["node", "-e", "x"])).toBe(false);
    expect(isApprovedCommand(["npx", "something"])).toBe(false);
  });

  it("decides allow / ask / deny per tool", () => {
    const d = (name: string, args: Record<string, unknown>, s = DEFAULT_SETTINGS) => evaluatePermission({ id: "1", name, args }, s).decision;
    expect(d("read_file", { path: "src/a.js" })).toBe("allow");
    expect(d("read_file", { path: ".env" })).toBe("ask");
    expect(d("read_file", { path: "./config/.env.local" })).toBe("ask");
    expect(d("read_file", { path: "keys/server.pem" })).toBe("ask");
    expect(d("write_file", { path: "src/a.js", content: "" })).toBe("allow");
    expect(d("write_file", { path: "src/a.js", content: "" }, { ...DEFAULT_SETTINGS, writePolicy: "ask" })).toBe("ask");
    expect(d("edit_file", { path: ".github/workflows/ci.yml" })).toBe("ask");
    expect(d("run_command", { command: "npm test" })).toBe("allow");
    expect(d("run_command", { command: "npm install x" })).toBe("ask");
    expect(d("run_command", { command: "npm test | tee x" })).toBe("deny");
    expect(d("format_disk", {})).toBe("deny");
  });
});
