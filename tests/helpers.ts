import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandResult, RunCommandOptions, Sandbox, SandboxStatus } from "../src/sandbox/docker";
import { SandboxUnavailableError, SANDBOX_LIMITS } from "../src/sandbox/docker";

export const FIXTURES = path.resolve(__dirname, "../fixtures");

export function tmpDir(prefix = "hlab-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** An "Empty folder" source with a new (not yet existing) save folder, as the app requires. */
export function emptyProject(): { kind: "empty"; outputDir: string } {
  return { kind: "empty", outputDir: path.join(tmpDir("hlab-project-"), "new-project") };
}

export function rmrf(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** All files under dir → contents, for "unchanged" assertions. */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full).split(path.sep).join("/")] = fs.readFileSync(full, "utf8");
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

export function copyFixture(name: string, dest: string): string {
  fs.cpSync(path.join(FIXTURES, name), dest, { recursive: true });
  return dest;
}

export async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 15_000, label = "condition"): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** A sandbox stand-in that records commands and returns scripted results. */
export class FakeSandbox implements Sandbox {
  readonly commands: string[][] = [];
  constructor(
    private readonly respond: (argv: string[], opts: RunCommandOptions) => Partial<CommandResult> = () => ({ exitCode: 0 }),
    private readonly available = true,
  ) {}
  async status(): Promise<SandboxStatus> {
    return {
      available: this.available,
      kind: "fake",
      image: "fake",
      detail: this.available ? "fake sandbox" : "fake sandbox is offline",
      limits: { ...SANDBOX_LIMITS, user: "1000:1000" },
    };
  }
  async runCommand(argv: string[], opts: RunCommandOptions): Promise<CommandResult> {
    if (!this.available) throw new SandboxUnavailableError("fake sandbox is offline");
    this.commands.push(argv);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 1, ...this.respond(argv, opts) };
  }
}
