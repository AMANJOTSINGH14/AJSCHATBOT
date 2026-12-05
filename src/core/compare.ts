import path from "node:path";
import type { Constraint } from "./constraints";
import { estimateRequestTokens } from "./contextManager";
import type { DataPolicy } from "./disclosure";
import { HANDOFF_LABEL, type HandoffKind } from "./handoff";
import { modelAvailability, type ModelInfo } from "./models";
import { TOOL_SPECS } from "./tools";
import type { Message } from "./types";
import { detectTestSetup } from "./verify";
import { hashFile, sha256 } from "./workspace";

// "Compare from here": plan two (or more) continuations of one checkpoint and say
// honestly whether the comparison is possible and fair. Read planComparison() first.
//
//   model comparison    same checkpoint, same handoff, same permissions and checks,
//                       different models
//   handoff comparison  same checkpoint and model, different handoffs
//
// Nothing here calls a provider. The server refuses to start any branch that
// would use a paid model unless the user explicitly confirmed the spend limit.

export type CompareMode = "model" | "handoff";

export interface BranchRequest {
  modelId: string;
  handoff: HandoffKind;
}

export interface BranchPlan extends BranchRequest {
  label: string;
  provider: string;
  scripted: boolean;
  /** Uses a live provider: costs money. */
  paid: boolean;
  /** Local estimate of the branch's first request. */
  handoffTokens: number;
  firstCallMaxCostUsd: number;
  maxCostUsd: number;
  blockers: string[];
}

export interface ComparisonPlan {
  mode: CompareMode;
  branches: BranchPlan[];
  possible: boolean;
  /** Why the comparison can't run (or can't be fair), in plain words. */
  blockers: string[];
  /** Caveats that don't block it. */
  fairness: string[];
  paid: boolean;
  /** Worst case for the whole comparison: sum of the paid branches' limits. */
  totalMaxCostUsd: number;
}

export function planComparison(input: {
  mode: CompareMode;
  branches: BranchRequest[];
  catalog: ModelInfo[];
  policy: DataPolicy;
  maxCostUsd: number;
  /** The branch's opening messages for each handoff kind (to estimate size). */
  firstRequest: (handoff: HandoffKind) => Message[];
  env?: NodeJS.ProcessEnv;
  /** Connection-aware availability and billing (Milestone 9). Without it: environment keys. */
  availability?: (model: ModelInfo) => { available: boolean; reason: string; billingBlocked?: string };
}): ComparisonPlan {
  const blockers: string[] = [];
  const fairness: string[] = [];
  if (input.branches.length < 2) blockers.push("A comparison needs at least two branches.");
  if (input.branches.length > 3) blockers.push("At most three branches per comparison.");

  const branches: BranchPlan[] = input.branches.map((b) => {
    const model = input.catalog.find((m) => m.id === b.modelId);
    const handoffTokens = estimateRequestTokens(input.firstRequest(b.handoff), TOOL_SPECS);
    if (!model) {
      return { ...b, label: b.modelId, provider: "unknown", scripted: false, paid: false, handoffTokens, firstCallMaxCostUsd: 0, maxCostUsd: input.maxCostUsd, blockers: [`Unknown model "${b.modelId}".`] };
    }
    const own: string[] = [];
    const paid = model.provider !== "mock";
    if (paid && !input.policy.allowedProviders.includes(model.provider as never)) {
      own.push(`The run's data-sharing choice doesn't allow ${model.provider}, so this branch can't send the checkpoint there.`);
    }
    const avail: { available: boolean; reason: string; billingBlocked?: string } = input.availability ? input.availability(model) : modelAvailability(model, input.env);
    if (!avail.available) own.push(avail.reason);
    else if (avail.billingBlocked) own.push(avail.billingBlocked);
    if (!model.capabilities.tools) own.push(`${model.id} doesn't support tool calls.`);
    const inputLimit = model.contextWindow - model.maxOutputTokens;
    if (handoffTokens > inputLimit) own.push(`The handoff (~${handoffTokens} tokens) doesn't fit ${model.id}'s context (${inputLimit} input tokens).`);
    const firstCallMaxCostUsd = (handoffTokens * model.pricing.inputPerMTok + model.maxOutputTokens * model.pricing.outputPerMTok) / 1_000_000;
    if (paid && firstCallMaxCostUsd > input.maxCostUsd) own.push(`One call could cost up to $${firstCallMaxCostUsd.toFixed(4)}, above the branch spend limit of $${input.maxCostUsd}.`);
    return { ...b, label: model.label, provider: model.provider, scripted: model.scripted, paid, handoffTokens, firstCallMaxCostUsd, maxCostUsd: input.maxCostUsd, blockers: own };
  });

  if (input.mode === "model") {
    const handoffs = new Set(branches.map((b) => b.handoff));
    if (handoffs.size > 1) blockers.push("A model comparison gives every branch the same handoff.");
    if (new Set(branches.map((b) => b.modelId)).size < branches.length) blockers.push("Pick a different model for each branch.");
    const kinds = new Set(branches.map((b) => b.scripted));
    if (kinds.size > 1) fairness.push("Not a fair model comparison: scripted mocks follow a fixed script, so comparing one with a live model only shows the live model's behaviour.");
    if (branches.every((b) => b.scripted)) fairness.push("All branches are scripted mocks: this demonstrates the comparison machinery, not model quality.");
    const windows = new Set(branches.map((b) => input.catalog.find((m) => m.id === b.modelId)?.contextWindow));
    if (windows.size > 1) fairness.push("The models have different context windows, so one may need to compact its context sooner than the other.");
  } else {
    if (new Set(branches.map((b) => b.modelId)).size > 1) blockers.push("A handoff comparison uses the same model for every branch.");
    if (new Set(branches.map((b) => b.handoff)).size < branches.length) blockers.push("Pick a different handoff for each branch.");
    if (branches[0]?.scripted) fairness.push("Scripted mock: it reacts to what each handoff contains, but it is not a real model.");
  }
  for (const b of branches) for (const reason of b.blockers) blockers.push(`${b.label} with ${HANDOFF_LABEL[b.handoff].toLowerCase()}: ${reason}`);
  if (blockers.length && input.mode === "model" && branches.length >= 2) {
    blockers.unshift("A fair model comparison is not possible from this checkpoint:");
  }
  const paidBranches = branches.filter((b) => b.paid);
  return {
    mode: input.mode,
    branches,
    possible: blockers.length === 0,
    blockers,
    fairness,
    paid: paidBranches.length > 0,
    totalMaxCostUsd: Math.round(paidBranches.length * input.maxCostUsd * 1e6) / 1e6,
  };
}

/**
 * Identifies the grader: the checks every branch faces. Branches with the same
 * fingerprint are judged by the same tests, the same project scripts and the
 * same protected paths, against the same original files.
 */
export function graderFingerprint(baseline: string, ledger: Constraint[]): string {
  const setup = detectTestSetup(baseline);
  const tests = setup.testFiles.map((f) => `${f}:${hashFile(path.join(baseline, f))}`);
  const pkg = hashFile(path.join(baseline, "package.json"));
  const protectedPaths = ledger.filter((c) => c.kind === "no_write").flatMap((c) => c.paths).sort();
  return sha256(JSON.stringify({ grader: "verify-m4+constraints-m5", runner: setup.runner, tests, scripts: setup.extraScripts, pkg, protectedPaths })).slice(0, 16);
}
