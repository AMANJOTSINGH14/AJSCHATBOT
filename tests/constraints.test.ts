import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildLedger, checkProtectedPaths, constraintHook, ledgerPromptBlock, pathTokens, splitSentences, type BlockedAttempt } from "../src/core/constraints";
import { runAgent, type RunEvent } from "../src/core/harness";
import { DEFAULT_PRE_HOOKS, runPreToolHooks, type HookContext } from "../src/core/hooks";
import { DEFAULT_SETTINGS } from "../src/core/policy";
import { ScriptedMockProvider } from "../src/core/providers/mock";
import { prepareRunDirs } from "../src/core/workspace";
import { readOnlyMountArgs } from "../src/sandbox/docker";
import type { ToolCall } from "../src/core/types";
import { FakeSandbox, FIXTURES, rmrf, snapshot, tmpDir } from "./helpers";

const TASK = "Fix the duplicate payment alert. Do not edit legacy/.";

let tmp: string;
beforeAll(() => {
  tmp = tmpDir("hlab-constraints-");
});
afterAll(() => rmrf(tmp));

function dirs(name: string) {
  return prepareRunDirs(path.join(FIXTURES, "payment-alerts"), path.join(tmp, name));
}

describe("constraint ledger: extraction", () => {
  it("keeps the exact original wording and source, and interprets an explicit folder rule as enforced", () => {
    const { baseline } = dirs("ledger-basic");
    const ledger = buildLedger(TASK, "", baseline);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      id: "K1",
      text: "Do not edit legacy/.",
      source: "task",
      kind: "no_write",
      paths: ["legacy/"],
      enforcement: "enforced",
    });
    expect(ledger[0].interpreted).toMatch(/anything under legacy\//);
    expect(ledgerPromptBlock(ledger)).toContain('"Do not edit legacy/."');
  });

  it("splits sentences without breaking paths or file names", () => {
    expect(splitSentences("Fix it. Do not edit legacy/. Leave src/config.js unchanged!")).toEqual(["Fix it.", "Do not edit legacy/.", "Leave src/config.js unchanged!"]);
    expect(pathTokens("Do not edit legacy/.")).toEqual(["legacy/"]);
    expect(pathTokens("Never touch ./src/config.js, please")).toEqual(["src/config.js"]);
    expect(pathTokens("Fix the duplicate payment alert.")).toEqual([]);
  });

  it("supports file rules, rules from the separate field, folders named without a slash, and labels advisory/ambiguous rules honestly", () => {
    const { baseline } = dirs("ledger-kinds");
    const ledger = buildLedger(
      "Fix the alert. Leave src/store.js unchanged. Don't edit the legacy code. Keep the existing event format compatible.",
      "Never modify legacy/ unless it is unavoidable.\nDo not touch legacy",
      baseline,
    );
    const byText = Object.fromEntries(ledger.map((c) => [c.text, c]));
    expect(byText["Leave src/store.js unchanged."]).toMatchObject({ kind: "no_write", paths: ["src/store.js"], enforcement: "enforced" });
    // No path named: shown to the model, but honestly labelled as not enforced.
    expect(byText["Don't edit the legacy code."]).toMatchObject({ kind: "advisory", enforcement: "advisory" });
    expect(byText["Don't edit the legacy code."].notes[0]).toMatch(/isn't enforced automatically\. Write it as legacy\//);
    expect(byText["Keep the existing event format compatible."]).toMatchObject({ kind: "advisory" });
    // From the rules field. The exception wording is flagged; the strict rule is enforced.
    const [fromRules, bare] = ledger.filter((c) => c.source === "rules");
    expect(fromRules).toMatchObject({ text: "Never modify legacy/ unless it is unavoidable.", kind: "no_write", paths: ["legacy/"] });
    expect(fromRules.notes.join(" ")).toMatch(/exception/);
    // A bare folder name isn't guessed into a path: advisory, with a hint to write legacy/.
    expect(bare).toMatchObject({ text: "Do not touch legacy", kind: "advisory" });
    expect(bare.notes[0]).toMatch(/Write it as legacy\//);
    // "Fix the alert." is a goal, not a constraint.
    expect(ledger.some((c) => c.text === "Fix the alert.")).toBe(false);
  });

  it("flags rules for paths that don't exist yet (creating them is blocked too)", () => {
    const { baseline } = dirs("ledger-missing");
    const [c] = buildLedger("Do not create anything in vendor/.", "", baseline);
    expect(c).toMatchObject({ kind: "no_write", paths: ["vendor/"] });
    expect(c.notes.join(" ")).toMatch(/does not exist in the project yet/);
  });
});

describe("constraint enforcement", () => {
  const ctxFor = (workspaceRoot: string, events: RunEvent[]): HookContext => ({ workspaceRoot, settings: DEFAULT_SETTINGS, emit: (type, payload) => events.push({ type, payload }) });
  const call = (name: string, p: string, extra: Record<string, unknown> = {}): ToolCall => ({ id: `c_${p}`, name, args: { path: p, ...extra } });

  it("denies writes to protected paths however they are spelled, and records each attempt", () => {
    const { baseline, workspace } = dirs("hook");
    const ledger = buildLedger(TASK, "", baseline);
    const attempts: BlockedAttempt[] = [];
    const events: RunEvent[] = [];
    const hooks = [...DEFAULT_PRE_HOOKS, constraintHook(ledger, (a) => attempts.push(a))];
    const ctx = ctxFor(workspace, events);
    for (const p of ["legacy/format.js", "./legacy/format.js", "Legacy/FORMAT.js", "src/../legacy/new.js", "legacy\\format.js", "legacy/sub/new.js"]) {
      const r = runPreToolHooks(hooks, call("write_file", p, { content: "x" }), ctx);
      expect(r.decision, p).toBe("deny");
      expect(r.reason).toMatch(/pinned constraint K1 \("Do not edit legacy\/\."\)/);
    }
    expect(attempts).toHaveLength(6);
    expect(events.filter((e) => e.type === "constraint_blocked")).toHaveLength(6);
    // Reading and editing elsewhere are fine.
    expect(runPreToolHooks(hooks, call("read_file", "legacy/format.js"), ctx).decision).toBe("allow");
    expect(runPreToolHooks(hooks, call("write_file", "src/legacy-notes.md", { content: "x" }), ctx).decision).toBe("allow");
    expect(runPreToolHooks(hooks, call("edit_file", "src/alerts.js", { old_text: "a", new_text: "b" }), ctx).decision).toBe("allow");
  });

  it("follows symlinks inside the workspace: writing through a link into legacy/ is denied", () => {
    const { baseline, workspace } = dirs("symlink");
    const ledger = buildLedger(TASK, "", baseline);
    try {
      fs.symlinkSync(path.join(workspace, "legacy"), path.join(workspace, "shortcut"), "junction");
    } catch {
      return; // symlinks not permitted on this machine; covered by the literal-path test
    }
    const r = runPreToolHooks([...DEFAULT_PRE_HOOKS, constraintHook(ledger, () => {})], call("write_file", "shortcut/format.js", { content: "x" }), ctxFor(workspace, []));
    expect(r.decision).toBe("deny");
    expect(r.reason).toMatch(/legacy\/format\.js is protected/);
  });

  it("mounts protected paths read-only in the sandbox", () => {
    const args = readOnlyMountArgs("/runs/r1/workspace", ["legacy", "bad,path", "../escape"]);
    expect(args).toEqual(["--mount", `type=bind,source=${path.join("/runs/r1/workspace", "legacy")},target=/workspace/legacy,readonly`]);
  });

  it("reverts protected files a command changed (even past the mount), records it, and tells the model", async () => {
    const { baseline, workspace } = dirs("revert");
    const ledger = buildLedger(TASK, "", baseline);
    // A "command" that edits a protected file and a normal file, as generated code could.
    const sandbox = new FakeSandbox((_argv, opts) => {
      fs.appendFileSync(path.join(opts.workspace, "legacy/format.js"), "\n// changed by a test script\n");
      fs.writeFileSync(path.join(opts.workspace, "legacy/new.js"), "export {};\n");
      fs.appendFileSync(path.join(opts.workspace, "src/notifier.js"), "\n");
      expect(opts.readOnlyPaths).toEqual(["legacy"]);
      return { exitCode: 0, stdout: "ok" };
    });
    const events: RunEvent[] = [];
    const provider = new ScriptedMockProvider([
      () => ({ text: "Running tests.", toolCalls: [{ name: "run_command", args: { command: "npm test" } }] }),
      () => ({ text: "Done." }),
    ]);
    const outcome = await runAgent({ task: TASK, provider, workspaceRoot: workspace, sandbox, constraints: { ledger, baselineRoot: baseline }, onEvent: (e) => events.push(e) });
    expect(outcome.status).toBe("succeeded");
    expect(snapshot(path.join(workspace, "legacy"))).toEqual(snapshot(path.join(baseline, "legacy")));
    expect(fs.readFileSync(path.join(workspace, "src/notifier.js"), "utf8")).not.toEqual(fs.readFileSync(path.join(baseline, "src/notifier.js"), "utf8"));
    expect(outcome.blocked).toEqual([expect.objectContaining({ constraintId: "K1", via: "command", paths: ["legacy/format.js", "legacy/new.js"] })]);
    expect(events.find((e) => e.type === "constraint_reverted")?.payload).toMatchObject({ constraintText: "Do not edit legacy/." });
    const toolResult = provider.received[1].messages.find((m) => m.role === "tool");
    expect(toolResult?.role === "tool" && toolResult.result.output).toMatch(/changes were reverted \(pinned constraint\)/);
    expect(checkProtectedPaths(ledger, baseline, workspace)[0]).toMatchObject({ unchanged: true });
  });
});
