import fs from "node:fs";
import path from "node:path";
import { copyTree } from "../core/workspace";
import { SandboxUnavailableError, type Sandbox } from "../sandbox/docker";

// Independent grading. Read gradeWorkspace() first.
//
// The grader's files never enter an agent-writable workspace. At grading time a
// SCRATCH copy of the agent's final workspace is made, the grader is copied in
// as __grader__/ and mounted READ-ONLY in the Docker sandbox, and only the
// grader's own test files are run. The agent's workspace is never modified, and
// the agent never saw the grader.

export interface GraderCheck {
  name: string;
  passed: boolean;
}

export interface GradeResult {
  /** "not_run" when the sandbox is unavailable: never counted as a pass. */
  status: "passed" | "failed" | "not_run";
  passed: boolean;
  checks: GraderCheck[];
  command: string;
  output: string;
}

export const GRADER_DIR_NAME = "__grader__";

export async function gradeWorkspace(input: {
  graderDir: string;
  workspace: string;
  scratchDir: string;
  sandbox: Sandbox;
  timeoutMs?: number;
}): Promise<GradeResult> {
  fs.rmSync(input.scratchDir, { recursive: true, force: true });
  copyTree(input.workspace, input.scratchDir);
  const dest = path.join(input.scratchDir, GRADER_DIR_NAME);
  fs.rmSync(dest, { recursive: true, force: true }); // an agent can't plant its own "grader"
  fs.cpSync(input.graderDir, dest, { recursive: true });
  const testFiles = fs
    .readdirSync(dest)
    .filter((f) => f.endsWith(".test.js"))
    .sort()
    .map((f) => `${GRADER_DIR_NAME}/${f}`);
  const argv = ["node", "--test", ...testFiles];
  try {
    const r = await input.sandbox.runCommand(argv, {
      workspace: input.scratchDir,
      timeoutMs: input.timeoutMs ?? 120_000,
      network: false,
      readOnlyPaths: [GRADER_DIR_NAME],
    });
    const output = `${r.stdout}\n${r.stderr}`.trim();
    const checks = parseTap(output);
    const passed = r.exitCode === 0 && !r.timedOut && checks.length > 0 && checks.every((c) => c.passed);
    return { status: passed ? "passed" : "failed", passed, checks, command: argv.join(" "), output: output.slice(-6_000) };
  } catch (err) {
    if (err instanceof SandboxUnavailableError) {
      return { status: "not_run", passed: false, checks: [], command: argv.join(" "), output: `Sandbox unavailable, grader NOT run: ${err.message}` };
    }
    throw err;
  }
}

/** Top-level TAP results from Node's test runner ("ok 1 - name" / "not ok 2 - name"). */
export function parseTap(output: string): GraderCheck[] {
  const out: GraderCheck[] = [];
  for (const line of output.split("\n")) {
    const m = /^(not ok|ok) \d+ - (.+?)(?:\s+#.*)?$/.exec(line);
    if (m) out.push({ name: m[2], passed: m[1] === "ok" });
  }
  return out;
}
