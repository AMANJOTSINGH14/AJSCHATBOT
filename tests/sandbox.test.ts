import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox } from "../src/sandbox/docker";
import { copyFixture, rmrf, tmpDir } from "./helpers";

// Real Docker tests. They are SKIPPED (and reported as skipped) when Docker or
// the sandbox image is unavailable; the unit tests cover the refusal path.

const sandbox = new DockerSandbox();
const status = await sandbox.status();
const run = (argv: string[], workspace: string, extra: Partial<{ timeoutMs: number; network: boolean }> = {}) =>
  sandbox.runCommand(argv, { workspace, timeoutMs: 60_000, network: false, ...extra });

describe("docker args (no Docker needed)", () => {
  it("locks the container down", () => {
    const args = new DockerSandbox("img", "1000:1000").dockerArgs("n", ["npm", "test"], { workspace: "/w", network: false });
    const s = args.join(" ");
    expect(s).toContain("--network none");
    expect(s).toContain("--user 1000:1000");
    expect(s).toContain("--memory 512m");
    expect(s).toContain("--cpus 1");
    expect(s).toContain("--pids-limit 256");
    expect(s).toContain("--cap-drop ALL");
    expect(s).toContain("--security-opt no-new-privileges");
    expect(s).toContain("--read-only");
    expect(s).toContain("type=bind,source=/w,target=/workspace");
    expect(args.slice(-3)).toEqual(["img", "npm", "test"]);
    expect(s).not.toMatch(/API_KEY|OPENAI|ANTHROPIC/);
  });
});

describe.skipIf(!status.available)(`docker sandbox (live: ${status.detail})`, { timeout: 60_000 }, () => {
  let tmp: string;
  let ws: string;
  beforeAll(async () => {
    tmp = tmpDir();
    ws = copyFixture("buggy-calculator", path.join(tmp, "ws"));
    // Warm-up: the first container after idle can be slow while other suites run in parallel.
    await run(["node", "-e", "0"], ws, { timeoutMs: 90_000 });
  }, 120_000);
  afterAll(() => rmrf(tmp));

  it("runs as non-root with no network, limited memory, and no host credentials", async () => {
    process.env.OPENAI_API_KEY = "sk-test-should-not-leak";
    try {
      const script = [
        "const fs=require('fs');",
        "const mem=(()=>{try{return fs.readFileSync('/sys/fs/cgroup/memory.max','utf8').trim()}catch{return 'n/a'}})();",
        "const ifaces=Object.keys(require('os').networkInterfaces());",
        "console.log(JSON.stringify({uid:process.getuid(),mem,ifaces,key:process.env.OPENAI_API_KEY??null}));",
      ].join("");
      // node -e is not a pre-approved command, but the sandbox itself doesn't decide policy.
      const res = await run(["node", "-e", script], ws);
      expect(res.exitCode).toBe(0);
      const info = JSON.parse(res.stdout.trim());
      expect(info.uid).not.toBe(0);
      expect(info.ifaces).toEqual(["lo"]); // --network none: loopback only
      expect(info.key).toBeNull();
      expect(info.mem).toBe(String(512 * 1024 * 1024));
    } finally {
      delete process.env.OPENAI_API_KEY;
    }
  });

  it("runs the project's real test command and reports the failure", async () => {
    const res = await run(["npm", "test"], ws);
    expect(res.exitCode).not.toBe(0);
    expect(res.stdout + res.stderr).toMatch(/add adds two numbers/);
  });

  it("can write to the workspace but not to the container root filesystem", async () => {
    const res = await run(["node", "-e", "require('fs').writeFileSync('out.txt','hi');try{require('fs').writeFileSync('/etc/x','y');console.log('rootfs-writable')}catch{console.log('rootfs-readonly')}"], ws);
    expect(res.stdout.trim()).toBe("rootfs-readonly");
    expect(fs.readFileSync(path.join(ws, "out.txt"), "utf8")).toBe("hi");
  });

  it("kills commands that exceed the time limit, and their container really stops", async () => {
    // A unique marker so we can find this exact container afterwards.
    const marker = `setTimeout(()=>{},${60_000 + Math.floor(Math.random() * 1000)})`;
    const res = await run(["node", "-e", marker], ws, { timeoutMs: 2500 });
    expect(res.timedOut).toBe(true);
    expect(res.durationMs).toBeLessThan(20_000);
    // The container itself must stop, not just the docker client (a container once outlived its timeout while Docker Desktop was slow).
    const stillRunning = () =>
      execFileSync("docker", ["ps", "--no-trunc", "--format", "{{.Command}}"], { encoding: "utf8" })
        .split(/\r?\n/)
        .some((l) => l.includes(marker));
    const t = Date.now();
    while (stillRunning() && Date.now() - t < 15_000) await new Promise((r) => setTimeout(r, 500));
    expect(stillRunning()).toBe(false);
  }, 60_000);
});
