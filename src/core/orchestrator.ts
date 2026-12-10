import fs from "node:fs";
import path from "node:path";
import type { Sandbox } from "../sandbox/docker";
import { classifyTask } from "./classify";
import { checkProtectedPaths, readOnlyMounts, type BlockedAttempt, type Constraint, type ConstraintCheck } from "./constraints";
import type { ContextLimits } from "./contextManager";
import { runAgent, type ApprovalGate, type McpTools, type RoleSpec, type RunOutcome, type RunStatus } from "./harness";
import { DEFAULT_PRE_HOOKS, type PreToolHook } from "./hooks";
import type { RunJournal, RunState } from "./journal";
import { mergeRoleChanges, type MergeResult } from "./merge";
import { normaliseRelPath } from "./paths";
import type { RunSettings } from "./policy";
import { isFileWrite } from "./tools";
import type { ModelProvider, Pricing, TokenUsage } from "./types";
import { detectTestSetup, isTestPath, runVerification, summarizeChecks, verdictOf, type CheckResult, type Verdict } from "./verify";
import { buildPatch, copyTree, diffWorkspace, sha256, walkFiles } from "./workspace";

// The orchestrator decides HOW a task runs. Read runTask() first.
//
//   direct: one agent does the task; existing tests are re-run if files changed.
//   team:   planner → (coder ∥ test writer, separate workspace copies) → merge
//           → checks → reviewer → at most one repair round → checks again.
//
// Every role uses the run's ONE selected model through the same runAgent().
// Each role sees only the information and tools it needs. The final verdict
// comes from checks that were actually run; a reviewer's approval never
// overrides a failed check. Progress is saved after every phase so a restarted
// worker continues where it stopped.

export type Strategy = "direct" | "team";
export type RoleName = "main" | "planner" | "coder" | "test_writer" | "reviewer" | "repair";
export type TaskStatus = RunStatus | "checks_failed";
type Phase = "direct" | "plan" | "build" | "merge" | "verify" | "review" | "repair" | "reverify" | "done";

export interface Criterion {
  id: string;
  requirement: string;
  check: "automated" | "human";
  how?: string;
}
export interface Plan {
  summary: string;
  coder: string[];
  tests: string[];
  criteria: Criterion[];
  /** false when the planner's output was not valid JSON and a fallback plan was used. */
  parsed: boolean;
}
export interface Review {
  approve: boolean;
  issues: string[];
  parsed: boolean;
}
export interface RoleRecord {
  role: RoleName;
  status: RunStatus;
  steps: number;
  modelCalls: number;
  usage: TokenUsage;
  costUsd: number;
  activeMs: number;
  finalText: string;
  /** Attempts blocked by pinned constraints in this role. */
  blocked?: BlockedAttempt[];
  context?: { compactions: number; rollovers: number; session: number };
}

/** The three facts reported for a run with pinned constraints (Milestone 5). */
export interface ConstraintReport {
  /** Did the task's own checks pass? From executed checks, never from the model. */
  taskVerdict: Verdict;
  /** Independent file-by-file comparison of each protected path with the original. */
  protectedPaths: ConstraintCheck[];
  /** Every attempt the harness blocked or reverted, per role. */
  attempts: Array<BlockedAttempt & { role: RoleName }>;
  advisory: Array<{ id: string; text: string }>;
}
export interface RequirementStatus {
  id: string;
  requirement: string;
  status: "verified" | "failed" | "needs_human" | "not_checked";
  evidence: string;
}
export interface OrchestrationState {
  strategy: Strategy;
  reason: string;
  phase: Phase;
  modelId: string;
  roles: Partial<Record<RoleName, RoleRecord>>;
  plan?: Plan;
  merge?: MergeResult;
  checks?: CheckResult[];
  review?: Review;
  /** sha256 of the full unified diff the Team reviewer saw, so a later review of the SAME diff can reuse its verdict. */
  reviewedDiffHash?: string;
  repair?: { reasons: string[] };
  finalChecks?: CheckResult[];
  verdict?: Verdict;
  requirements?: RequirementStatus[];
  testSetup?: string;
  constraintReport?: ConstraintReport;
}

export interface TaskOptions {
  task: string;
  provider: ModelProvider;
  pricing: Pricing;
  settings: RunSettings;
  sandbox: Sandbox;
  /** Where the automatic checks run (default: `sandbox`). Always the locked Docker sandbox when the agent's commands run on this computer. */
  checkSandbox?: Sandbox;
  runDir: string;
  baseline: string;
  workspace: string;
  signal?: AbortSignal;
  emit: (type: string, payload: Record<string, unknown>) => void;
  /** Milestone 18: reply text while it's written (see HarnessOptions.onTextDelta). */
  onTextDelta?: (requestId: string, delta: string) => void;
  journalFor: (scope: RoleName) => RunJournal;
  approvalsFor: (scope: RoleName) => ApprovalGate;
  state: { load(): OrchestrationState | undefined; save(s: OrchestrationState): void };
  /** Scripted mocks that can't play roles force the direct path. */
  teamCapable: boolean;
  retryBackoffMs?: number;
  /** Pinned constraint ledger for this run (enforced in every role). */
  constraints?: Constraint[];
  /** The model's context window and output size (for the context manager). */
  contextLimits?: ContextLimits;
  /** Called at each completed tool boundary of the direct path's agent (checkpoints for "Compare from here"). */
  onCheckpoint?: (state: RunState) => void;
  /** Run the checks even if nothing changed (comparison branches all face the same grader). */
  alwaysVerify?: boolean;
  /** Milestone 17: called right after each round of checks ran on the workspace (to fingerprint what was tested). */
  onChecksRun?: (label: string, checks: CheckResult[]) => void;
  /** Read-only MCP tools, when the run enabled them. */
  mcp?: McpTools;
  /** "Just chat": one conversational agent, no project, no tools, nothing to verify. */
  chatOnly?: boolean;
  attachment?: import("./attachments").Attachment;
  /** Earlier messages of this chat, prepared for this model (Milestone 10); given to every role. */
  history?: { block: string | null; minimal?: string | null };
  /** Milestone 16: saved memory about the user (every role) and the past-chat search (the main agent only). */
  memory?: { system?: string | null; message?: string | null };
  pastChats?: { search(query: string): string };
}

export interface TaskOutcome {
  status: TaskStatus;
  finalText: string;
  steps: number;
  modelCalls: number;
  usage: TokenUsage;
  costUsd: number;
  error?: string;
  /** Why the run paused, when it did (auth, quota, unavailable, ...). */
  errorKind?: string;
  orchestration: OrchestrationState;
}

/** Thrown when a role stops the whole task (paused / cancelled / limits / failure). */
class StopTask extends Error {
  constructor(readonly outcome: RunOutcome) {
    super(outcome.error ?? outcome.status);
  }
}

// ---------------------------------------------------------------------------
// Strategy
// ---------------------------------------------------------------------------

export function chooseStrategy(task: string, workspace: string, requested: RunSettings["orchestration"], teamCapable: boolean, shell = false): { strategy: Strategy; reason: string } {
  if (requested === "direct") return { strategy: "direct", reason: "You chose the direct path (one agent)." };
  if (shell && requested !== "team") {
    // Commands run on the user's computer / in the reply's container and each one is approved:
    // two agents working in parallel would ask twice for the same commands and installs.
    return { strategy: "direct", reason: "Commands run in your shell and you approve each one, so one agent does the work (like a terminal session)." };
  }
  if (!teamCapable) {
    return { strategy: "direct", reason: "The selected scripted mock can only play a single agent, so the direct path is used." };
  }
  if (requested === "team") return { strategy: "team", reason: "You chose the team path (planner, coder ∥ test writer, reviewer)." };
  const c = classifyTask(task);
  if (["explore", "docs", "other"].includes(c.category)) {
    return { strategy: "direct", reason: `This is a "${c.label}" task: one agent is enough; a planner, test writer and reviewer would add cost without adding useful checks.` };
  }
  const words = task.trim().split(/\s+/).length;
  if (words < 8) return { strategy: "direct", reason: `Short single-step request (${words} words): the direct path is enough.` };
  if (walkFiles(workspace).length === 0) return { strategy: "direct", reason: "The project is empty, so there is no existing code or tests for a team to plan around." };
  return {
    strategy: "team",
    reason: `This is a "${c.label}" task on existing code: planner → coder ∥ test writer → merge → checks → reviewer → at most one repair round.`,
  };
}

// ---------------------------------------------------------------------------
// Roles: instructions, tools and permissions
// ---------------------------------------------------------------------------

const READ_TOOLS = ["list_files", "search_files", "read_file", "get_reference"];
const WRITE_TOOLS = [...READ_TOOLS, "write_file", "edit_file", "replace_file", "run_command"];

function roleSpec(role: RoleName, context: string[], testSetup: string): RoleSpec {
  switch (role) {
    case "planner":
      return {
        name: role,
        tools: READ_TOOLS,
        context,
        instructions: [
          "ROLE: planner. You plan the work; you cannot edit files or run commands.",
          "Read only what you need, then reply with ONLY a JSON object (no prose) of this shape:",
          '{"summary": string, "coder": string[], "tests": string[], "criteria": [{"id": "C1", "requirement": string, "check": "automated" | "human", "how": string}]}',
          "Each criterion must come from the user's request; quote the user's own wording in 'requirement'.",
          "Use check='human' for anything an automated test cannot decide (style, wording, design judgement).",
        ].join("\n"),
      };
    case "coder":
      return {
        name: role,
        tools: WRITE_TOOLS,
        context,
        instructions: [
          "ROLE: coder. Implement the plan in this workspace.",
          "You may NOT create or modify test files: a separate test writer is writing tests in parallel, in another copy.",
          `Existing tests must keep passing; you may run them (${testSetup}).`,
          "Finish with a short summary of what you changed.",
        ].join("\n"),
      };
    case "test_writer":
      return {
        name: role,
        tools: WRITE_TOOLS,
        context,
        instructions: [
          "ROLE: test_writer. You are the test writer. Write focused automated tests for the acceptance criteria you are given.",
          "You may ONLY create or edit test files (under test/, tests/ or __tests__/, or named *.test.* / *.spec.*), and you may NOT modify pre-existing test files.",
          "The implementation is being written in parallel in another copy, so your tests may fail here. That is expected.",
          `Use the project's existing test setup: ${testSetup}.`,
          "Finish with a short list of the tests you wrote.",
        ].join("\n"),
      };
    case "reviewer":
      return {
        name: role,
        tools: READ_TOOLS,
        context,
        instructions: [
          "ROLE: reviewer. Review the combined change against the request and the acceptance criteria.",
          "You cannot edit files or run commands. The check results you are given are real command outputs.",
          'Reply with ONLY a JSON object: {"approve": boolean, "issues": string[]}.',
        ].join("\n"),
      };
    case "repair":
      return {
        name: role,
        tools: WRITE_TOOLS,
        context,
        instructions: [
          "ROLE: repair. This is the single repair round. Fix the problems listed below with the smallest change.",
          "Do NOT modify pre-existing test files. If an agent-written test is itself wrong, you may fix it, and say so.",
          "Finish with a short summary of what you changed and why.",
        ].join("\n"),
      };
    default:
      throw new Error(`No role spec for ${role}`);
  }
}

/** Pre-tool hook enforcing what each role may touch. Combined with the normal hooks (deny wins). */
export function roleHook(role: RoleName, allowedTools: string[] | undefined, protectedTests: Set<string>): PreToolHook {
  return (call) => {
    if (allowedTools && !allowedTools.includes(call.name) && !call.name.startsWith("mcp__")) {
      return { decision: "deny", reason: `The ${role} role may not use ${call.name}.` };
    }
    if (!isFileWrite(call.name)) return undefined;
    const p = typeof call.args.path === "string" ? normaliseRelPath(call.args.path) : "";
    if (protectedTests.has(p)) {
      return { decision: "deny", reason: `${p} is a pre-existing test file; no role may modify it (it is an independent check).` };
    }
    if (role === "coder" && isTestPath(p)) return { decision: "deny", reason: `The coder may not write test files (${p}); the test writer owns tests.` };
    if (role === "test_writer" && !isTestPath(p)) return { decision: "deny", reason: `The test writer may only write test files; ${p} is not one.` };
    return undefined;
  };
}

// ---------------------------------------------------------------------------
// Parsing model output
// ---------------------------------------------------------------------------

export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidates = [fenced?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)].filter((s): s is string => Boolean(s && s.trim()));
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      /* try next */
    }
  }
  return undefined;
}

/** Explicit requirements from the request, in the user's own words (deterministic fallback). */
export function extractRequirements(task: string): string[] {
  return task
    .split(/\n|(?<=[.!?;])\s+|\s+-\s+|•/)
    .map((s) => s.trim().replace(/^[-*\d.)\s]+/, ""))
    .filter((s) => s.split(/\s+/).length >= 3);
}

export function parsePlan(text: string, task: string): Plan {
  const j = extractJson(text) as Partial<Plan> | undefined;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  if (j && typeof j === "object" && Array.isArray(j.criteria)) {
    const criteria = j.criteria
      .filter((c): c is Criterion => Boolean(c) && typeof (c as Criterion).requirement === "string")
      .map((c, i) => ({ id: c.id || `C${i + 1}`, requirement: c.requirement, check: c.check === "human" ? "human" : "automated", how: c.how }) as Criterion);
    return { summary: typeof j.summary === "string" ? j.summary : "", coder: strings(j.coder), tests: strings(j.tests), criteria, parsed: true };
  }
  // Fallback: keep the user's own sentences as criteria; nothing is silently dropped.
  return {
    summary: text.slice(0, 2000),
    coder: [],
    tests: [],
    criteria: extractRequirements(task).map((r, i) => ({ id: `R${i + 1}`, requirement: r, check: "automated" as const, how: "derived from the request (planner output was not valid JSON)" })),
    parsed: false,
  };
}

export function parseReview(text: string): Review {
  const j = extractJson(text) as Partial<Review> | undefined;
  if (j && typeof j.approve === "boolean") {
    return { approve: j.approve, issues: Array.isArray(j.issues) ? j.issues.filter((x): x is string => typeof x === "string") : [], parsed: true };
  }
  return { approve: false, issues: [`Reviewer output was not valid JSON: ${text.slice(0, 300)}`], parsed: false };
}

export function requirementStatuses(plan: Plan | undefined, checks: CheckResult[]): RequirementStatus[] {
  if (!plan) return [];
  const agentTests = checks.find((c) => c.id === "agent_tests");
  const failBefore = checks.find((c) => c.id === "agent_tests_fail_before");
  return plan.criteria.map((c) => {
    if (c.check === "human") return { id: c.id, requirement: c.requirement, status: "needs_human", evidence: c.how ? `Needs human judgement: ${c.how}` : "Needs human judgement." };
    if (!agentTests) return { id: c.id, requirement: c.requirement, status: "not_checked", evidence: "No agent-written tests were produced for this criterion." };
    const ok = agentTests.status === "passed" && (!failBefore || failBefore.status === "passed");
    return {
      id: c.id,
      requirement: c.requirement,
      status: agentTests.status === "not_run" ? "not_checked" : ok ? "verified" : "failed",
      evidence: `Agent-written tests ${agentTests.status}${failBefore ? `; fail-before check ${failBefore.status}` : ""} (criterion→test mapping proposed by the planner).`,
    };
  });
}

// ---------------------------------------------------------------------------
// runTask
// ---------------------------------------------------------------------------

export async function runTask(opts: TaskOptions): Promise<TaskOutcome> {
  const { settings, emit } = opts;
  const ledger = opts.constraints ?? [];
  const protectedTests = new Set(detectTestSetup(opts.baseline).testFiles);
  const testSetup = detectTestSetup(opts.baseline).description;

  let state = opts.state.load();
  if (!state) {
    const choice = opts.chatOnly
      ? { strategy: "direct" as const, reason: "Just chat: a conversation without a project or tools." }
      : chooseStrategy(opts.task, opts.workspace, settings.orchestration, opts.teamCapable, Boolean(opts.sandbox?.runShell));
    state = { ...choice, phase: choice.strategy === "direct" ? "direct" : "plan", modelId: opts.provider.modelId, roles: {}, testSetup };
    opts.state.save(state);
    emit("strategy_decided", { strategy: state.strategy, reason: state.reason });
  }
  const st: OrchestrationState = state;
  const save = () => opts.state.save(st);

  const totals = () => {
    const roles = Object.values(st.roles) as RoleRecord[];
    return {
      steps: roles.reduce((n, r) => n + r.steps, 0),
      modelCalls: roles.reduce((n, r) => n + r.modelCalls, 0),
      usage: { inputTokens: roles.reduce((n, r) => n + r.usage.inputTokens, 0), outputTokens: roles.reduce((n, r) => n + r.usage.outputTokens, 0) },
      costUsd: roles.reduce((n, r) => n + r.costUsd, 0),
      activeMs: roles.reduce((n, r) => n + r.activeMs, 0),
    };
  };

  /** Run one role with its own journal scope, workspace, tools and budget share. */
  const runRole = async (role: RoleName, workspaceRoot: string, spec: RoleSpec | undefined, budgetShare = 1): Promise<RoleRecord> => {
    const done = st.roles[role];
    if (done && done.status !== "interrupted" && done.status !== "paused") return done; // completed earlier (resume)
    const spent = totals();
    const remainingCost = Math.max(0, settings.maxCostUsd - spent.costUsd) * budgetShare;
    const remainingTime = Math.max(1, settings.maxDurationMs - spent.activeMs);
    const tag = st.strategy === "team";
    if (tag) emit("role_started", { role, workspace: path.relative(opts.runDir, workspaceRoot) || "workspace" });
    const outcome = await runAgent({
      task: opts.task,
      provider: opts.provider,
      workspaceRoot,
      settings: { ...settings, maxCostUsd: remainingCost, maxDurationMs: remainingTime, maxSteps: Math.min(settings.maxSteps, ROLE_STEP_LIMITS[role]) },
      pricing: opts.pricing,
      sandbox: opts.sandbox,
      journal: opts.journalFor(role),
      approvals: opts.approvalsFor(role),
      signal: opts.signal,
      role: spec,
      preToolHooks: spec ? [...DEFAULT_PRE_HOOKS, roleHook(role, spec.tools, protectedTests)] : undefined,
      finishEvent: "agent_finished",
      retryBackoffMs: opts.retryBackoffMs,
      constraints: { ledger, baselineRoot: opts.baseline },
      contextLimits: opts.contextLimits,
      // Checkpoints only for the single agent of the direct path (team roles work in separate copies).
      onBoundary: role === "main" && !opts.chatOnly ? opts.onCheckpoint : undefined,
      mcp: opts.chatOnly ? undefined : opts.mcp,
      chatOnly: opts.chatOnly,
      attachment: opts.attachment,
      history: opts.history,
      memory: opts.memory,
      pastChats: role === "main" ? opts.pastChats : undefined,
      onEvent: (e) => emit(e.type, tag ? { ...e.payload, role } : e.payload),
      onTextDelta: opts.onTextDelta ? (requestId, delta) => opts.onTextDelta!(tag ? `${role}:${requestId}` : requestId, delta) : undefined,
    });
    const rec: RoleRecord = {
      role,
      status: outcome.status,
      steps: outcome.steps,
      modelCalls: outcome.modelCalls,
      usage: outcome.usage,
      costUsd: outcome.costUsd,
      activeMs: 0,
      finalText: outcome.finalText,
      blocked: outcome.blocked,
      context: outcome.context,
    };
    rec.activeMs = opts.journalFor(role).loadState()?.activeMs ?? 0;
    st.roles[role] = rec;
    save();
    if (tag) emit("role_finished", { role, status: outcome.status, steps: outcome.steps, modelCalls: outcome.modelCalls });
    // step_limit just ends a role's turn; the checks will show what it achieved.
    if (!["succeeded", "step_limit"].includes(outcome.status)) throw new StopTask(outcome);
    return rec;
  };

  const verify = async (label: string): Promise<CheckResult[]> => {
    emit("verification_started", { label });
    const checks = await runVerification({
      baseline: opts.baseline,
      workspace: opts.workspace,
      scratchDir: path.join(opts.runDir, "verify"),
      sandbox: opts.checkSandbox ?? opts.sandbox,
      timeoutMs: settings.commandTimeoutMs,
      signal: opts.signal,
      readOnlyPaths: readOnlyMounts(ledger, opts.workspace),
    });
    // Independent: every protected path is byte-for-byte the original.
    for (const c of checkProtectedPaths(ledger, opts.baseline, opts.workspace)) {
      checks.push({
        id: `constraint_${c.constraintId}`,
        kind: "independent",
        label: `${c.paths.join(", ")} unchanged (pinned constraint ${c.constraintId}: "${c.text}")`,
        expected: "pass",
        status: c.unchanged ? "passed" : "failed",
        detail: c.unchanged ? "Every protected file is identical to the original." : `Changed: ${c.changedFiles.join(", ")}`,
      });
    }
    for (const c of checks) emit("check_result", { ...c, output: c.output?.slice(-1500), round: label });
    // Milestone 17: record exactly which files these checks ran on (before anything else can change them).
    opts.onChecksRun?.(label, checks);
    return checks;
  };

  try {
    // ---------------- direct path ----------------
    if (st.phase === "direct") {
      await runRole("main", opts.workspace, undefined);
      const changed = diffWorkspace(opts.baseline, opts.workspace).length > 0;
      // Milestone 20: a VS Code lock alone doesn't force checks (with nothing changed it is intact anyway).
      const hasProtected = ledger.some((c) => c.kind === "no_write" && c.source !== "lock");
      // A chat has no project, so there is nothing to check.
      const mustVerify = !opts.chatOnly && (changed || hasProtected || opts.alwaysVerify === true);
      st.checks = mustVerify ? await verify("after the agent") : [];
      if (!mustVerify) emit("verification_skipped", { reason: "No files changed, so there is nothing to verify." });
      st.phase = "done";
      save();
    }

    // ---------------- team path ----------------
    if (st.phase === "plan") {
      const rec = await runRole("planner", opts.workspace, roleSpec("planner", [], testSetup));
      st.plan = parsePlan(rec.finalText, opts.task);
      st.phase = "build";
      save();
      emit("plan_ready", { summary: st.plan.summary, criteria: st.plan.criteria, parsed: st.plan.parsed });
    }

    const roleDir = (r: RoleName) => path.join(opts.runDir, "roles", r);
    if (st.phase === "build") {
      const plan = st.plan!;
      const criteria = `Acceptance criteria (from the planner, derived from the request):\n${plan.criteria.map((c) => `- ${c.id} [${c.check}] ${c.requirement}${c.how ? ` — ${c.how}` : ""}`).join("\n")}`;
      for (const r of ["coder", "test_writer"] as const) if (!fs.existsSync(roleDir(r))) copyTree(opts.baseline, roleDir(r));
      emit("parallel_started", { roles: ["coder", "test_writer"], note: "Each role works in its own copy of the original project." });
      const results = await Promise.allSettled([
        runRole("coder", roleDir("coder"), roleSpec("coder", [`Plan:\n${plan.summary}\n${plan.coder.map((s) => `- ${s}`).join("\n")}`, criteria], testSetup), 0.5),
        runRole("test_writer", roleDir("test_writer"), roleSpec("test_writer", [criteria, plan.tests.length ? `Tests to write:\n${plan.tests.map((s) => `- ${s}`).join("\n")}` : "Write tests for the criteria above."], testSetup), 0.5),
      ]);
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
      st.phase = "merge";
      save();
    }

    if (st.phase === "merge") {
      st.merge = mergeRoleChanges(
        opts.baseline,
        [
          { role: "coder", dir: roleDir("coder"), owns: (p) => !isTestPath(p) },
          { role: "test_writer", dir: roleDir("test_writer"), owns: (p) => isTestPath(p) },
        ],
        opts.workspace,
      );
      st.phase = "verify";
      save();
      emit("patches_merged", { applied: st.merge.applied, conflicts: st.merge.conflicts });
    }

    if (st.phase === "verify") {
      st.checks = await verify("after merge");
      st.phase = "review";
      save();
    }

    if (st.phase === "review") {
      const diff = buildPatch(diffWorkspace(opts.baseline, opts.workspace));
      st.reviewedDiffHash = sha256(diff);
      const context = [
        `Acceptance criteria:\n${st.plan!.criteria.map((c) => `- ${c.id} [${c.check}] ${c.requirement}`).join("\n")}`,
        `Combined change (unified diff):\n${diff.slice(0, 40_000)}`,
        `Check results (real outputs):\n${summarizeChecks(st.checks!)}`,
        st.merge?.conflicts.length ? `Merge conflicts:\n${st.merge.conflicts.map((c) => `- ${c.reason}`).join("\n")}` : "No merge conflicts.",
      ];
      const rec = await runRole("reviewer", opts.workspace, roleSpec("reviewer", context, testSetup));
      st.review = parseReview(rec.finalText);
      const failedChecks = st.checks!.filter((c) => c.status === "failed");
      const automatedCriteria = st.plan!.criteria.filter((c) => c.check === "automated").length;
      const noTests = automatedCriteria > 0 && !st.checks!.some((c) => c.id === "agent_tests");
      const reasons = [
        ...failedChecks.map((c) => `Check failed: ${c.label}`),
        ...(noTests ? [`No agent-written tests exist for the ${automatedCriteria} automated acceptance criteria; add them.`] : []),
        ...(st.review.approve ? [] : st.review.issues.map((i) => `Reviewer: ${i}`)),
      ];
      if (!st.review.approve && reasons.length === failedChecks.length + (noTests ? 1 : 0)) reasons.push("Reviewer did not approve.");
      emit("review_result", {
        approve: st.review.approve,
        issues: st.review.issues,
        parsed: st.review.parsed,
        note:
          st.review.approve && (failedChecks.length || noTests)
            ? `The reviewer approved, but ${failedChecks.length ? `${failedChecks.length} check(s) failed` : "the acceptance criteria have no tests"}. Checks decide, so a repair round runs.`
            : st.review.approve
              ? "Reviewer approved and all checks passed."
              : "Reviewer requested changes.",
      });
      st.repair = reasons.length ? { reasons } : undefined;
      st.phase = reasons.length ? "repair" : "done";
      save();
    }

    if (st.phase === "repair") {
      const failing = st.checks!.filter((c) => c.status === "failed");
      const context = [
        `Problems to fix:\n${st.repair!.reasons.map((r) => `- ${r}`).join("\n")}`,
        ...failing.map((c) => `Output of failing check "${c.label}" (\`${c.command ?? ""}\`):\n${c.output ?? c.detail}`),
        `Current combined change:\n${buildPatch(diffWorkspace(opts.baseline, opts.workspace)).slice(0, 30_000)}`,
      ];
      emit("repair_started", { reasons: st.repair!.reasons, note: "At most one repair round." });
      await runRole("repair", opts.workspace, roleSpec("repair", context, testSetup));
      st.phase = "reverify";
      save();
    }

    if (st.phase === "reverify") {
      st.finalChecks = await verify("after repair");
      st.phase = "done";
      save();
    }

    // ---------------- final report ----------------
    const finalChecks = st.finalChecks ?? st.checks ?? [];
    st.requirements = requirementStatuses(st.plan, finalChecks);
    st.verdict = verdictOf(finalChecks);
    // Passing checks don't make a run "verified" if some automated requirement was never checked.
    if (st.verdict === "verified" && st.requirements.some((r) => r.status === "not_checked")) st.verdict = "unverified";
    if (ledger.length) {
      st.constraintReport = constraintReport(st, ledger, opts.baseline, opts.workspace, finalChecks);
      emit("constraint_report", { ...st.constraintReport });
    }
    save();
    const t = totals();
    const status: TaskStatus = st.verdict === "checks_failed" ? "checks_failed" : "succeeded";
    // Direct path: the agent's own answer (the verdict is in the verification report).
    const finalText = st.strategy === "direct" ? (st.roles.main?.finalText ?? "") : composeFinalText(st, finalChecks);
    emit("final_report", { strategy: st.strategy, verdict: st.verdict, requirements: st.requirements, repairRounds: st.repair ? 1 : 0, reviewerApproved: st.review?.approve });
    emit("run_finished", { status, verdict: st.verdict, steps: t.steps, modelCalls: t.modelCalls, usage: t.usage, costUsd: t.costUsd });
    return { status, finalText, ...t, orchestration: st };
  } catch (err) {
    const t = totals();
    if (err instanceof StopTask) {
      const o = err.outcome;
      if (o.status !== "interrupted") emit("run_finished", { status: o.status, phase: st.phase, error: o.error, steps: t.steps, modelCalls: t.modelCalls, usage: t.usage, costUsd: t.costUsd });
      return { status: o.status, finalText: o.finalText, error: o.error, errorKind: o.errorKind, ...t, orchestration: st };
    }
    throw err;
  }
}

/** Three facts: did the task's checks pass, are protected paths unchanged, what was attempted and blocked. */
function constraintReport(st: OrchestrationState, ledger: Constraint[], baseline: string, workspace: string, finalChecks: CheckResult[]): ConstraintReport {
  const taskChecks = finalChecks.filter((c) => !c.id.startsWith("constraint_"));
  return {
    taskVerdict: verdictOf(taskChecks),
    protectedPaths: checkProtectedPaths(ledger, baseline, workspace),
    attempts: (Object.values(st.roles) as RoleRecord[]).flatMap((r) => (r.blocked ?? []).map((b) => ({ ...b, role: r.role }))),
    advisory: ledger.filter((c) => c.enforcement === "advisory").map((c) => ({ id: c.id, text: c.text })),
  };
}

const ROLE_STEP_LIMITS: Record<RoleName, number> = { main: 200, planner: 15, coder: 40, test_writer: 25, reviewer: 10, repair: 25 };

function composeFinalText(st: OrchestrationState, checks: CheckResult[]): string {
  const agentText = st.roles.repair?.finalText || st.roles.coder?.finalText || "";
  const verdictLine: Record<Verdict, string> = {
    verified: "All automated checks passed.",
    checks_failed: "Some automated checks FAILED (see the verification report).",
    unverified: "Some checks could not be run (see the verification report); the result is NOT verified.",
    not_applicable: "No automated checks applied to this change.",
  };
  const human = st.requirements?.filter((r) => r.status === "needs_human").length ?? 0;
  return [agentText.trim(), "", `Verification: ${verdictLine[st.verdict ?? verdictOf(checks)]}${human ? ` ${human} requirement(s) still need human judgement.` : ""}`].join("\n").trim();
}
