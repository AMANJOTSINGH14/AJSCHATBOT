import { supportsAttachments } from "../core/attachments";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppPaths } from "../config";
import {
  manifestHash,
  restoreWorkspace,
  snapshotWorkspace,
  type Manifest,
} from "../core/checkpoints";
import {
  graderFingerprint,
  planComparison,
  type BranchRequest,
  type CompareMode,
  type ComparisonPlan,
} from "../core/compare";
import type { Constraint } from "../core/constraints";
import type { DataPolicy } from "../core/disclosure";
import {
  buildBranchState,
  HANDOFF_LABEL,
  type HandoffKind,
} from "../core/handoff";
import type { RunState } from "../core/journal";
import { catalogWith, connectionForModel, findModelWith } from "../connections/catalog";
import { ConnectionStore } from "../connections/store";
import type { OrchestrationState } from "../core/orchestrator";
import { DEFAULT_SETTINGS, type RunSettings } from "../core/policy";
import { detectTestSetup } from "../core/verify";
import { copyTree, diffWorkspace } from "../core/workspace";
import {
  appendEvent,
  getCheckpoint,
  getComparison,
  getRun,
  insertRun,
  listEvents,
  type CheckpointRow,
  type Db,
  type RunRow,
} from "../store/db";
import { SqliteJournal } from "../store/queue";
import { newRunId } from "./runService";

// "Compare from here" on the server. Read startComparison() first.
//
// preview → shows the branches, their models and handoffs, blockers, fairness
//           caveats and the worst-case spend. Nothing is created or sent.
// start   → refuses unless the plan is possible AND, when any branch uses a paid
//           model, the user confirmed exactly the spend limit that was shown.
//           Each branch is a new, independent run: its own copy of the original
//           files (for the grader) and of the checkpoint (where it starts). The
//           source run and the checkpoint are never modified.

export const HANDOFF_KINDS: HandoffKind[] = [
  "recent_messages",
  "summary",
  "notes",
];

export interface CompareInput {
  checkpointId: string;
  mode: CompareMode;
  branches: BranchRequest[];
  /** Spend limit for EACH branch. */
  maxCostUsd?: number;
  /** Required when a branch uses a paid model. */
  confirmPaid?: boolean;
  /** Must equal the plan's totalMaxCostUsd when paid. */
  acknowledgedSpendUsd?: number;
}

interface Loaded {
  checkpoint: CheckpointRow;
  source: RunRow;
  state: RunState;
  manifest: Manifest;
  ledger: Constraint[];
  policy: DataPolicy;
  settings: RunSettings;
}

function load(db: Db, input: CompareInput): Loaded {
  const checkpoint = getCheckpoint(db, String(input.checkpointId ?? ""));
  if (!checkpoint) throw new Error("Checkpoint not found.");
  const source = getRun(db, checkpoint.run_id)!;
  return {
    checkpoint,
    source,
    state: JSON.parse(checkpoint.state) as RunState,
    manifest: JSON.parse(checkpoint.manifest) as Manifest,
    ledger: source.constraints
      ? (JSON.parse(source.constraints) as Constraint[])
      : [],
    policy: source.data_policy
      ? (JSON.parse(source.data_policy) as DataPolicy)
      : { allowedProviders: [] },
    settings: { ...DEFAULT_SETTINGS, ...JSON.parse(source.settings) },
  };
}

function sanitizeBranches(input: CompareInput): BranchRequest[] {
  if (!Array.isArray(input.branches))
    throw new Error("branches must be a list.");
  return input.branches.map((b) => {
    const handoff = String(b?.handoff ?? "") as HandoffKind;
    if (!HANDOFF_KINDS.includes(handoff))
      throw new Error(`Unknown handoff "${handoff}".`);
    return { modelId: String(b?.modelId ?? ""), handoff };
  });
}

/** Plan only: nothing is created and nothing is sent to any provider. */
export function previewComparison(
  db: Db,
  paths: AppPaths,
  input: CompareInput,
): ComparisonPlan & {
  checkpoint: { id: string; step: number; label: string; runId: string };
} {
  const l = load(db, input);
  const connections = new ConnectionStore(db, paths.dataDir);
  const mode: CompareMode = input.mode === "handoff" ? "handoff" : "model";
  const maxCostUsd =
    Number.isFinite(Number(input.maxCostUsd)) && Number(input.maxCostUsd) >= 0
      ? Math.min(100, Number(input.maxCostUsd))
      : l.settings.maxCostUsd;
  // Restore once into a scratch folder to see exactly what each branch's first request would contain.
  const scratch = path.join(
    paths.dataDir,
    "tmp",
    `preview-${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    restoreWorkspace(
      l.manifest,
      path.join(l.source.run_dir, "objects"),
      scratch,
    );
    const plan = planComparison({
      mode,
      branches: sanitizeBranches(input),
      catalog: catalogWith(connections),
      policy: l.policy,
      maxCostUsd,
      availability: (m) => l.state.messages.some(msg => msg.role === "user" && msg.attachment) && !supportsAttachments(m.provider)
        ? { available: false, reason: "This checkpoint includes a file. Choose a model that supports attachments." }
        : connectionForModel(connections, m),
      firstRequest: (h) =>
        buildBranchState(l.state, h, {
          task: l.source.task,
          ledger: l.ledger,
          workspaceRoot: scratch,
          history: readyHistory(l.source)?.block,
        }).state.messages,
    });
    return {
      ...plan,
      checkpoint: {
        id: l.checkpoint.id,
        step: l.checkpoint.step,
        label: l.checkpoint.label,
        runId: l.source.id,
      },
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function startComparison(
  db: Db,
  paths: AppPaths,
  input: CompareInput,
): { comparisonId: string; runIds: string[]; plan: ComparisonPlan } {
  const plan = previewComparison(db, paths, input);
  if (!plan.possible)
    throw new Error(`Comparison not started. ${plan.blockers.join(" ")}`);
  if (plan.paid) {
    const acknowledged = Number(input.acknowledgedSpendUsd);
    if (
      input.confirmPaid !== true ||
      !Number.isFinite(acknowledged) ||
      Math.abs(acknowledged - plan.totalMaxCostUsd) > 1e-9
    ) {
      throw new Error(
        `This comparison uses paid model(s) and could spend up to $${plan.totalMaxCostUsd} in total. Nothing was started. Review the models and the spend limit, then confirm to start it.`,
      );
    }
  }
  const l = load(db, input);
  const connections = new ConnectionStore(db, paths.dataDir);
  const comparisonId = `cmp_${new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14)}_${crypto.randomBytes(3).toString("hex")}`;
  const sourceObjects = path.join(l.source.run_dir, "objects");
  const graderBase = graderFingerprint(l.source.baseline, l.ledger);
  const runIds: string[] = [];

  // One transaction: either the comparison and all its branches exist, or nothing does.
  db.transaction(() => {
    db.prepare(
      `INSERT INTO comparisons (id, source_run_id, checkpoint_id, mode, plan, confirmed_paid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      comparisonId,
      l.source.id,
      l.checkpoint.id,
      plan.mode,
      JSON.stringify(plan),
      plan.paid ? 1 : 0,
      new Date().toISOString(),
    );

    plan.branches.forEach((b, i) => {
      const label = String.fromCharCode(65 + i); // A, B, C
      const model = findModelWith(connections, b.modelId)!;
      // Each branch is pinned to the provider's default connection (shown in the plan); never a fallback.
      const branchConnection = model.provider === "mock" ? undefined : connectionForModel(connections, model).connection?.id;
      const runId = newRunId();
      const runDir = path.join(paths.runsDir, runId);
      // The grader's reference: the ORIGINAL files of the source run (same for every branch).
      const baseline = path.join(runDir, "baseline");
      copyTree(l.source.baseline, baseline);
      // Where the branch starts: the checkpoint, restored twice (one copy stays as the "since checkpoint" reference).
      const checkpointDir = path.join(runDir, "checkpoint");
      const workspace = path.join(runDir, "workspace");
      restoreWorkspace(l.manifest, sourceObjects, checkpointDir);
      const { skipped } = restoreWorkspace(
        l.manifest,
        sourceObjects,
        workspace,
      );
      const startManifest = manifestHash(
        snapshotWorkspace(workspace, path.join(runDir, "objects")),
      );
      const expected = manifestHash({
        files: Object.fromEntries(
          Object.entries(l.manifest.files).filter(
            ([p]) => !skipped.includes(p),
          ),
        ),
      });
      if (startManifest !== expected)
        throw new Error(
          `Branch ${label} did not restore the checkpoint exactly.`,
        );
      const graderId = graderFingerprint(baseline, l.ledger);
      if (graderId !== graderBase)
        throw new Error(`Branch ${label} would face a different grader.`);

      const { state, handoffText } = buildBranchState(l.state, b.handoff, {
        task: l.source.task,
        ledger: l.ledger,
        workspaceRoot: workspace,
        history: readyHistory(l.source)?.block,
      });
      const settings: RunSettings = {
        ...l.settings,
        maxCostUsd: b.maxCostUsd,
        orchestration: "direct",
      };
      const explanation = `Branch ${label} of comparison ${comparisonId}: continues ${l.source.id} from "${l.checkpoint.label}" with ${model.id} and ${HANDOFF_LABEL[b.handoff].toLowerCase()}. You chose this model for this branch.`;
      insertRun(db, {
        id: runId,
        task: l.source.task,
        source_kind: l.source.source_kind,
        // Same earlier conversation as the source turn (already prepared; no new summary calls, no shared summary row).
        chat_history: readyHistory(l.source) ? JSON.stringify({ state: "ready", ...readyHistory(l.source) }) : null,
        source_label: l.source.source_label,
        source_note: `Branch ${label}: continuation of ${l.source.id} from checkpoint step ${l.checkpoint.step}.`,
        model_id: model.id,
        provider: model.provider,
        settings: JSON.stringify(settings),
        run_dir: runDir,
        baseline,
        workspace,
        route: JSON.stringify({
          mode: "manual",
          modelId: model.id,
          provider: model.provider,
          scripted: model.scripted,
          basis: "manual",
          explanation,
          classification: {
            category: "other",
            label: "comparison branch",
            matched: [],
          },
          candidates: [],
          estimate: {
            inputTokens: b.handoffTokens,
            reservedOutputTokens: model.maxOutputTokens,
            firstCallMaxCostUsd: b.firstCallMaxCostUsd,
            maxCostUsd: b.maxCostUsd,
          },
        }),
        data_policy: l.source.data_policy,
        constraints: l.source.constraints,
        rules: l.source.rules,
        parent_run_id: l.source.id,
        checkpoint_id: l.checkpoint.id,
        comparison_id: comparisonId,
        branch_label: label,
        handoff_kind: b.handoff,
        handoff_text: handoffText,
        grader_id: graderId,
        start_manifest: startManifest,
        connection_id: branchConnection ?? null,
      });
      db.prepare("INSERT INTO attachments(run_id,name,mime_type,bytes) SELECT ?,name,mime_type,bytes FROM attachments WHERE run_id=?").run(runId, l.source.id);
      new SqliteJournal(db, runId).saveState(state);
      const orch: OrchestrationState = {
        strategy: "direct",
        reason: `Comparison branch ${label}: one agent continues from the checkpoint.`,
        phase: "direct",
        modelId: model.id,
        roles: {},
        testSetup: detectTestSetup(baseline).description,
      };
      db.prepare(`UPDATE runs SET orchestration=? WHERE id=?`).run(
        JSON.stringify(orch),
        runId,
      );
      appendEvent(db, runId, {
        type: "run_queued",
        payload: {
          source: l.source.source_label,
          sourceKind: l.source.source_kind,
          note: "comparison branch",
          modelId: model.id,
          settings,
        },
      });
      appendEvent(db, runId, {
        type: "branch_created",
        payload: {
          comparisonId,
          branch: label,
          sourceRunId: l.source.id,
          checkpointId: l.checkpoint.id,
          step: l.checkpoint.step,
          checkpointLabel: l.checkpoint.label,
          modelId: model.id,
          handoff: b.handoff,
          handoffLabel: HANDOFF_LABEL[b.handoff],
          startManifest,
          graderId,
          skippedSymlinks: skipped,
        },
      });
      runIds.push(runId);
    });
  })();
  return { comparisonId, runIds, plan };
}

export interface BranchDetail {
  label: string;
  run: RunRow;
  handoffKind: string;
  handoffLabel: string;
  handoffText: string;
  metrics: {
    steps: number;
    modelCalls: number;
    inputTokens: number;
    outputTokens: number;
    tokensSource: "provider" | "mock-estimate";
    costUsd: number | null;
    activeMs: number | null;
  };
  orchestration: OrchestrationState | null;
  changes: Array<{
    path: string;
    change: string;
    binary: boolean;
    patch: string;
  }>;
  blocked: Array<Record<string, unknown>>;
  contextEvents: Array<Record<string, unknown>>;
}

/** Everything the side-by-side screen shows. Metrics a branch can't provide are null (shown as unavailable). */
export function comparisonDetail(db: Db, id: string) {
  const cmp = getComparison(db, id);
  if (!cmp) return undefined;
  const checkpoint = getCheckpoint(db, cmp.checkpoint_id)!;
  const source = getRun(db, cmp.source_run_id)!;
  const runs = db
    .prepare(`SELECT * FROM runs WHERE comparison_id = ? ORDER BY branch_label`)
    .all(id) as RunRow[];
  const branches: BranchDetail[] = runs.map((run) => {
    const state = new SqliteJournal(db, run.id).loadState();
    const orch = run.orchestration
      ? (JSON.parse(run.orchestration) as OrchestrationState)
      : null;
    const events = listEvents(db, run.id);
    const finished = !["queued", "running", "awaiting_approval"].includes(
      run.status,
    );
    const model = findModelWith(new ConnectionStore(db, path.dirname(path.dirname(run.run_dir))), run.model_id);
    return {
      label: run.branch_label ?? "?",
      run,
      handoffKind: run.handoff_kind ?? "",
      handoffLabel:
        HANDOFF_LABEL[run.handoff_kind as HandoffKind] ??
        String(run.handoff_kind),
      handoffText: run.handoff_text ?? "",
      metrics: {
        steps: run.steps,
        modelCalls: run.model_calls,
        inputTokens: run.input_tokens,
        outputTokens: run.output_tokens,
        tokensSource: run.provider === "mock" ? "mock-estimate" : "provider",
        // A model without configured prices has no cost estimate.
        costUsd:
          model && (model.pricing.inputPerMTok > 0 || model.provider === "mock")
            ? run.cost_usd
            : null,
        activeMs: finished
          ? (orch?.roles.main?.activeMs ?? state?.activeMs ?? null)
          : null,
      },
      orchestration: orch,
      changes: diffWorkspace(
        path.join(run.run_dir, "checkpoint"),
        run.workspace,
      ).map(({ before: _b, after: _a, ...c }) => c),
      blocked: events
        .filter(
          (e) =>
            e.type === "constraint_blocked" || e.type === "constraint_reverted",
        )
        .map((e) => e.payload),
      contextEvents: events
        .filter(
          (e) =>
            e.type === "context_compacted" || e.type === "context_rollover",
        )
        .map((e) => e.payload),
    };
  });
  return {
    comparison: { ...cmp, plan: JSON.parse(cmp.plan) as ComparisonPlan },
    checkpoint: {
      id: checkpoint.id,
      step: checkpoint.step,
      label: checkpoint.label,
      fileCount: checkpoint.file_count,
      manifestHash: checkpoint.manifest_hash,
    },
    source: {
      id: source.id,
      task: source.task,
      modelId: source.model_id,
      status: source.status,
    },
    branches,
  };
}

/** The earlier-conversation block the source turn ran with (Milestone 10), if any. */
function readyHistory(source: RunRow): { block: string | null; minimal: string | null } | undefined {
  if (!source.chat_history) return undefined;
  const h = JSON.parse(source.chat_history) as { state: string; block?: string | null; minimal?: string | null };
  return h.state === "ready" ? { block: h.block ?? null, minimal: h.minimal ?? null } : undefined;
}
