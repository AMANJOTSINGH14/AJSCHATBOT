import fs from "node:fs";
import path from "node:path";
import type { Sandbox } from "../sandbox/docker";
import { SandboxUnavailableError } from "../sandbox/docker";
import { normaliseRelPath } from "./paths";
import { copyTree, hashFile, walkFiles } from "./workspace";
import { missingProgramOrSpawn } from "./missingProgram";

// Task-specific verification. Checks are RUN, never inferred from a model's
// claim. Four kinds of evidence are kept apart:
//   existing       — the project's own tests (written before the run)
//   agent_written  — tests the agent wrote for this task
//   independent    — harness-derived checks the agent didn't author
//                    (new tests fail on the original code, pre-existing tests
//                    untouched, the project's own build/typecheck scripts)
//   human          — requirements no automated check can decide (see requirements)

export type CheckKind = "existing" | "agent_written" | "independent";
export type CheckStatus = "passed" | "failed" | "not_run" | "preexisting_failure";

export interface CheckResult {
  id: string;
  kind: CheckKind;
  label: string;
  command?: string;
  /** What a healthy result looks like (an "expected fail" check passes when the command fails). */
  expected: "pass" | "fail";
  status: CheckStatus;
  detail: string;
  output?: string;
}

export type Verdict = "verified" | "checks_failed" | "unverified" | "not_applicable";

const TEST_DIR = /(^|\/)(test|tests|__tests__|spec)\//;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;
const JS_FILE = /\.[cm]?[jt]sx?$/;

export function isTestPath(relPath: string): boolean {
  const p = normaliseRelPath(relPath);
  return TEST_DIR.test(p) || TEST_FILE.test(p);
}

export interface TestSetup {
  /** node-test: `node --test` can run any subset of files. npm-test: only the whole suite via `npm test`. */
  runner: "node-test" | "npm-test" | null;
  description: string;
  testFiles: string[];
  extraScripts: string[];
}

export function detectTestSetup(dir: string): TestSetup {
  const testFiles = walkFiles(dir)
    .filter((e) => e.kind === "file" && isTestPath(e.path) && JS_FILE.test(e.path))
    .map((e) => e.path);
  let scripts: Record<string, string> = {};
  try {
    scripts = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).scripts ?? {};
  } catch {
    /* no package.json */
  }
  const testScript = scripts.test && !/no test specified/.test(scripts.test) ? scripts.test : undefined;
  const extraScripts = ["build", "typecheck", "lint"].filter((s) => scripts[s]);
  if (testScript && /\bnode\s+--test\b/.test(testScript)) {
    return { runner: "node-test", description: `npm test → "${testScript}" (Node's built-in test runner)`, testFiles, extraScripts };
  }
  if (testScript) return { runner: "npm-test", description: `npm test → "${testScript}"`, testFiles, extraScripts };
  if (testFiles.length) return { runner: "node-test", description: "no test script; running test files with node --test", testFiles, extraScripts };
  return { runner: null, description: "no supported test setup found (only Node projects can run tests in the sandbox)", testFiles, extraScripts };
}

export interface VerifyInput {
  baseline: string;
  workspace: string;
  /** Scratch space for the fail-before check (inside the run directory). */
  scratchDir: string;
  sandbox: Sandbox;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Protected paths (pinned constraints) stay read-only while checks run. */
  readOnlyPaths?: string[];
}

/** One check command's outcome: it ran (ok or not), or it couldn't run here. */
type CheckRun = { unavailable: string; output?: string } | { ok: boolean; timedOut: boolean; output: string; exitCode: number | null };

/**
 * A check that failed only because a program it needs (a compiler, a runtime) isn't where the check
 * ran — e.g. agent-written tests that start `rustc` in Runback's Node-only check sandbox. That says
 * nothing about the code, so the check is "not run" (never "failed", never "passed").
 */
function couldNotRun(r: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }): { unavailable: string; output: string } | undefined {
  if (r.exitCode === 0 || r.timedOut) return undefined;
  const output = tail(`${r.stdout}\n${r.stderr}`);
  const program = missingProgramOrSpawn(`${r.stdout}\n${r.stderr}`);
  if (!program) return undefined;
  return {
    unavailable: `Couldn't run here: these checks need "${program}", which Runback's check sandbox doesn't have. This is not a failure of the code; see the agent's own runs of the tests above.`,
    output,
  };
}

export async function runVerification(input: VerifyInput): Promise<CheckResult[]> {
  const before = detectTestSetup(input.baseline);
  const after = detectTestSetup(input.workspace);
  const baselineTests = new Set(before.testFiles);
  const newTests = after.testFiles.filter((f) => !baselineTests.has(f));
  const checks: CheckResult[] = [];

  const run = async (argv: string[], dir: string): Promise<CheckRun> => {
    try {
      const r = await input.sandbox.runCommand(argv, { workspace: dir, timeoutMs: input.timeoutMs, network: false, signal: input.signal, readOnlyPaths: input.readOnlyPaths });
      return couldNotRun(r) ?? { ok: r.exitCode === 0 && !r.timedOut, timedOut: r.timedOut, output: tail(`${r.stdout}\n${r.stderr}`), exitCode: r.exitCode };
    } catch (err) {
      if (err instanceof SandboxUnavailableError) return { unavailable: `Sandbox unavailable: ${err.message}` };
      throw err;
    }
  };

  // Milestone 18: "did it fail on the original code too?" runs on a scratch copy of the baseline,
  // never on the baseline itself (baselines are frozen and may share files with other turns).
  let originalDir: string | null = null;
  const original = (): string => {
    if (originalDir) return originalDir;
    const dir = path.join(input.scratchDir, "original");
    fs.rmSync(dir, { recursive: true, force: true });
    copyTree(input.baseline, dir);
    return (originalDir = dir);
  };

  // 1. Existing tests (the project's own, written before this run).
  if (before.testFiles.length && before.runner) {
    const argv = before.runner === "node-test" ? ["node", "--test", ...before.testFiles] : ["npm", "test"];
    const combined = before.runner === "npm-test" && newTests.length > 0;
    const r = await run(argv, input.workspace);
    let status: CheckStatus;
    let detail: string;
    if ("unavailable" in r) [status, detail] = ["not_run", r.unavailable];
    else if (r.ok) [status, detail] = ["passed", combined ? "Passed (this runner can't separate them, so agent-written tests ran too)." : `All ${before.testFiles.length} pre-existing test file(s) pass.`];
    else {
      const base = await run(argv, original());
      const preexisting = !("unavailable" in base) && !base.ok;
      [status, detail] = preexisting
        ? ["preexisting_failure", "Fails now AND failed on the original code, so this is not a regression introduced by the run."]
        : ["failed", r.timedOut ? "Timed out." : `Failed (exit ${r.exitCode}); these tests passed on the original code.`];
    }
    checks.push({ id: "existing_tests", kind: "existing", label: "Existing tests still pass", command: argv.join(" "), expected: "pass", status, detail, output: "output" in r ? r.output : undefined });
  }

  // 2. Agent-written tests, run against the changed code.
  if (newTests.length) {
    const runner = after.runner ?? "node-test";
    const argv = runner === "node-test" ? ["node", "--test", ...newTests] : ["npm", "test"];
    const r = await run(argv, input.workspace);
    checks.push({
      id: "agent_tests",
      kind: "agent_written",
      label: `Agent-written tests pass (${newTests.join(", ")})`,
      command: argv.join(" "),
      expected: "pass",
      status: "unavailable" in r ? "not_run" : r.ok ? "passed" : "failed",
      detail: "unavailable" in r ? r.unavailable : r.ok ? "Passed." : r.timedOut ? "Timed out." : `Failed (exit ${r.exitCode}).`,
      output: "output" in r ? r.output : undefined,
    });

    // 3. Independent: the new tests must FAIL on the original code, or they don't test the change.
    if (runner === "node-test") {
      const scratch = path.join(input.scratchDir, "baseline-with-new-tests");
      fs.rmSync(scratch, { recursive: true, force: true });
      copyTree(input.baseline, scratch);
      for (const f of newTests) {
        fs.mkdirSync(path.dirname(path.join(scratch, f)), { recursive: true });
        fs.copyFileSync(path.join(input.workspace, f), path.join(scratch, f));
      }
      const b = await run(argv, scratch);
      checks.push({
        id: "agent_tests_fail_before",
        kind: "independent",
        label: "New tests fail on the original code (they actually test the change)",
        command: `${argv.join(" ")}   (on the original code)`,
        expected: "fail",
        status: "unavailable" in b ? "not_run" : b.ok ? "failed" : "passed",
        detail:
          "unavailable" in b
            ? b.unavailable
            : b.ok
              ? "The new tests ALSO pass on the original code, so they don't demonstrate the change."
              : "They fail on the original code, as they should.",
        output: "output" in b ? b.output : undefined,
      });
    }
  }

  // 4. Independent: pre-existing test files were not modified (they are the project's own yardstick).
  if (before.testFiles.length) {
    const touched = before.testFiles.filter((f) => hashFile(path.join(input.baseline, f)) !== hashFile(path.join(input.workspace, f)));
    checks.push({
      id: "existing_tests_untouched",
      kind: "independent",
      label: "Pre-existing test files were not modified",
      expected: "pass",
      status: touched.length ? "failed" : "passed",
      detail: touched.length ? `Modified: ${touched.join(", ")}` : `${before.testFiles.length} file(s) unchanged.`,
    });
  }

  // 5. Independent: the project's own build/typecheck/lint scripts.
  for (const script of before.extraScripts) {
    const argv = ["npm", "run", script];
    const r = await run(argv, input.workspace);
    let status: CheckStatus = "unavailable" in r ? "not_run" : r.ok ? "passed" : "failed";
    let detail = "unavailable" in r ? r.unavailable : r.ok ? "Passed." : `Failed (exit ${r.exitCode}).`;
    if (status === "failed") {
      const base = await run(argv, original());
      if (!("unavailable" in base) && !base.ok) [status, detail] = ["preexisting_failure", "Also fails on the original code."];
    }
    checks.push({ id: `script_${script}`, kind: "independent", label: `Project script "${script}" succeeds`, command: argv.join(" "), expected: "pass", status, detail, output: "output" in r ? r.output : undefined });
  }

  return checks;
}

/**
 * Milestone 17, "Re-run checks on my files": the project's own checks on ONE folder (a snapshot of
 * your saved files). No comparison with an original: each check simply passes, fails or can't run.
 * Same commands as the regular verification (tests, then build/typecheck/lint scripts).
 */
export async function runProjectChecks(input: { dir: string; sandbox: Sandbox; timeoutMs: number; signal?: AbortSignal }): Promise<CheckResult[]> {
  const setup = detectTestSetup(input.dir);
  const checks: CheckResult[] = [];
  const run = async (argv: string[]): Promise<CheckRun> => {
    try {
      const r = await input.sandbox.runCommand(argv, { workspace: input.dir, timeoutMs: input.timeoutMs, network: false, signal: input.signal });
      return couldNotRun(r) ?? { ok: r.exitCode === 0 && !r.timedOut, timedOut: r.timedOut, output: tail(`${r.stdout}\n${r.stderr}`), exitCode: r.exitCode };
    } catch (err) {
      if (err instanceof SandboxUnavailableError) return { unavailable: `Sandbox unavailable: ${err.message}` };
      throw err;
    }
  };
  const push = (id: string, label: string, argv: string[], r: Awaited<ReturnType<typeof run>>) =>
    checks.push({
      id,
      kind: "existing",
      label,
      command: argv.join(" "),
      expected: "pass",
      status: "unavailable" in r ? "not_run" : r.ok ? "passed" : "failed",
      detail: "unavailable" in r ? r.unavailable : r.ok ? "Passed." : r.timedOut ? "Timed out." : `Failed (exit ${r.exitCode}).`,
      output: "output" in r ? r.output : undefined,
    });
  if (setup.runner && (setup.testFiles.length || setup.runner === "npm-test")) {
    const argv = setup.runner === "node-test" && setup.testFiles.length ? ["node", "--test", ...setup.testFiles] : ["npm", "test"];
    push("project_tests", "Your project's tests pass", argv, await run(argv));
  }
  for (const script of setup.extraScripts) {
    const argv = ["npm", "run", script];
    push(`script_${script}`, `Project script "${script}" succeeds`, argv, await run(argv));
  }
  return checks;
}

/**
 * failed → checks_failed. Anything not run, or still failing as it did on the
 * original code (pre-existing), → unverified: the run didn't break it, but a
 * suite that isn't green can't verify the change either.
 */
export function verdictOf(checks: CheckResult[]): Verdict {
  if (checks.length === 0) return "not_applicable";
  if (checks.some((c) => c.status === "failed")) return "checks_failed";
  if (checks.some((c) => c.status === "not_run" || c.status === "preexisting_failure")) return "unverified";
  return "verified";
}

export function summarizeChecks(checks: CheckResult[]): string {
  if (!checks.length) return "No automated checks applied.";
  return checks.map((c) => `- [${c.status.toUpperCase()}] (${c.kind}) ${c.label}${c.command ? ` — \`${c.command}\`` : ""}: ${c.detail}`).join("\n");
}

function tail(text: string, max = 4000): string {
  const t = text.trim();
  return t.length > max ? `…\n${t.slice(-max)}` : t;
}
