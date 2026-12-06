import { ChatContextError, estimateMessagesTokens, estimateTextTokens, prepareChatHistory, type PreparedHistory, type SummaryUsage } from "../core/chatContext";
import { condenseImported, handoffBudget, IMPORT_MAX_SHARE, renderImportBlock } from "../core/contextSnapshot";
import { getChatImport, type ChatImportRow } from "../server/contextService";
import type { Constraint } from "../core/constraints";
import { contextBudget } from "../core/contextManager";
import { sessionPrefix, SHUTDOWN } from "../core/harness";
import type { ModelInfo } from "../core/models";
import type { RunSettings } from "../core/policy";
import { TOOL_SPECS } from "../core/tools";
import { ProviderError, type ModelProvider, type Pricing } from "../core/types";
import { chatRootOf, getChatSummary, saveChatSummary, uncoveredTurns } from "../store/chatSummary";
import type { Db, RunRow } from "../store/db";

// Worker step for follow-up turns (Milestone 10): before the agent starts, build the earlier
// conversation for THIS run's model (see src/core/chatContext.ts). Everything durable lives in
// the run row (`chat_history` JSON) and the chat's summary row, so a restarted worker reuses
// completed work: a ready history is reused as is, saved summary progress is never redone.

interface HistoryState {
  state: "pending" | "ready";
  block?: string | null;
  minimal?: string | null;
  stats?: PreparedHistory["stats"];
  /** Summary calls made for this turn so far (all attempts, across restarts). */
  usage?: SummaryUsage;
  /** Set while a summary call is in flight; found on restart = outcome unknown (may have been billed). */
  inflight?: { call: number; startedAt: string; estimatedInputTokens: number };
}

export type HistoryOutcome =
  | { ok: true; history?: { block: string | null; minimal: string | null }; usage: SummaryUsage }
  | { ok: false; status: "failed" | "cancelled" | "budget_exceeded" | "paused" | "interrupted"; error: string; errorKind?: string; usage: SummaryUsage };

const ZERO: SummaryUsage = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
const MAX_CONFLICT_RETRIES = 2;

export async function prepareRunHistory(p: {
  db: Db;
  run: RunRow;
  model: ModelInfo;
  attachment?: import("../core/attachments").AttachmentInfo;
  /** The run's own model through its pinned connection and disclosure gate (a mock summarizer for scripted models). */
  summarizer: ModelProvider;
  pricing: Pricing;
  settings: RunSettings;
  signal: AbortSignal;
  emit: (type: string, payload: Record<string, unknown>) => void;
  retryBackoffMs?: number;
}): Promise<HistoryOutcome> {
  const { db, run, model, emit } = p;
  // Milestone 12: context imported into this chat is loaded as background before its own history.
  const imported = getChatImport(db, chatRootOf(db, run.id));
  if (!run.chat_history && !imported) return { ok: true, usage: { ...ZERO } }; // first turn, or a legacy follow-up (history inside its task)
  let st: HistoryState = run.chat_history ? JSON.parse(run.chat_history) : { state: "pending" };
  const usage: SummaryUsage = { ...ZERO, ...st.usage };
  if (st.state === "ready") return { ok: true, history: { block: st.block ?? null, minimal: st.minimal ?? null }, usage };

  const write = () => db.prepare("UPDATE runs SET chat_history = ? WHERE id = ?").run(JSON.stringify({ ...st, usage }), run.id);
  if (st.inflight) {
    // Same policy as an interrupted model call: it is made again; the lost one can't be counted.
    emit("chat_summary_outcome_unknown", {
      call: st.inflight.call,
      startedAt: st.inflight.startedAt,
      estimatedInputTokens: st.inflight.estimatedInputTokens,
      note: "A summary request was in flight when the worker stopped. Its outcome is unknown: the provider may have charged for it, but it isn't counted here. It will be made again.",
    });
    delete st.inflight;
    write();
  }

  const chatOnly = run.source_kind === "chat";
  const ledger: Constraint[] = run.constraints ? JSON.parse(run.constraints) : [];
  const tools = chatOnly ? [] : TOOL_SPECS;
  // Everything else in the opening request: system prompt + pinned rules, the new message, file listing, tool specs.
  const overheadTokens =
    estimateMessagesTokens(sessionPrefix({ task: run.task, ledger, workspaceRoot: run.workspace, chatOnly, attachment: p.attachment })) + Math.ceil(JSON.stringify(tools).length / 3.5);
  const budget = contextBudget({ contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens }, p.settings);
  const root = chatRootOf(db, run.id);
  let importBlock: string | null = null;
  /**
   * The imported context for THIS model: as imported when it fits (≤ IMPORT_MAX_SHARE of the input
   * limit), otherwise condensed once with this model and stored, so later turns reuse it.
   */
  const importedBlock = async (imp: ChatImportRow, inputLimit: number): Promise<string> => {
    let text = imp.markdown;
    let condensed = false;
    if (estimateTextTokens(text) > Math.floor(inputLimit * IMPORT_MAX_SHARE)) {
      const key = `${model.id}|${inputLimit}`;
      if (imp.condensed && imp.condensed_for === key) text = imp.condensed;
      else {
        const r = await condenseImported({
          markdown: imp.markdown,
          capTokens: Math.min(3000, handoffBudget(inputLimit)),
          inputLimit,
          summarizer: p.summarizer,
          pricing: p.pricing,
          remainingUsd: () => p.settings.maxCostUsd - usage.costUsd,
          signal: p.signal,
          onCall: (e) => emit("chat_summary_call", { ...e, purpose: "imported context", modelId: model.id }),
        });
        usage.calls += r.calls;
        usage.inputTokens += r.inputTokens;
        usage.outputTokens += r.outputTokens;
        usage.costUsd += r.costUsd;
        write();
        db.prepare(`UPDATE chat_imports SET condensed=?, condensed_tokens=?, condensed_for=? WHERE id=?`).run(r.text, estimateTextTokens(r.text), key, imp.id);
        text = r.text;
      }
      condensed = true;
    }
    const block = renderImportBlock({ title: imp.title, covers: imp.covers, markdown: text });
    emit("imported_context_loaded", { title: imp.title, covers: imp.covers, tokens: estimateTextTokens(block), originalTokens: imp.tokens, condensed, receivingModel: model.id, inputLimit });
    return block;
  };

  for (let attempt = 0; ; attempt++) {
    const summary = getChatSummary(db, root);
    const turns = uncoveredTurns(db, run.id, summary);
    try {
      if (imported && importBlock === null) importBlock = await importedBlock(imported, budget.inputLimit);
      const prepared = await prepareChatHistory({
        turns,
        summary,
        // The imported context is loaded once, as background: it counts like the rest of the opening request.
        overheadTokens: overheadTokens + (importBlock ? estimateTextTokens(importBlock) : 0),
        budget,
        chatOnly,
        summarizer: p.summarizer,
        pricing: p.pricing,
        remainingUsd: () => p.settings.maxCostUsd - usage.costUsd,
        signal: p.signal,
        maxRetries: p.settings.maxModelRetries,
        retryBackoffMs: p.retryBackoffMs,
        save: (next, expected) => {
          const saved = saveChatSummary(db, root, next, expected, model.id);
          if (saved !== "conflict") emit("chat_summary_saved", { version: saved.version, coveredTurns: saved.coveredTurns, modelId: model.id });
          return saved;
        },
        onCall: (e) => {
          if (e.phase === "start") {
            st.inflight = { call: usage.calls + 1, startedAt: new Date().toISOString(), estimatedInputTokens: e.estimatedInputTokens };
            write();
            emit("chat_summary_call", { phase: "start", call: usage.calls + 1, estimatedInputTokens: e.estimatedInputTokens, items: e.items, modelId: model.id });
            return;
          }
          usage.calls++;
          if (e.phase === "done") {
            usage.inputTokens += e.usage.inputTokens;
            usage.outputTokens += e.usage.outputTokens;
            usage.costUsd += e.costUsd;
          }
          delete st.inflight;
          write();
          emit("chat_summary_call", e.phase === "done"
            ? { phase: "done", call: usage.calls, inputTokens: e.usage.inputTokens, outputTokens: e.usage.outputTokens, costUsd: e.costUsd, modelId: model.id }
            : { phase: "failed", call: usage.calls, error: e.error, modelId: model.id });
        },
      });
      if (importBlock) {
        // Imported background first, then the chat's own history (if any). Never the source transcript.
        const join = (b: string | null) => [importBlock, b].filter(Boolean).join("\n\n");
        prepared.block = join(prepared.block);
        prepared.minimal = prepared.minimal ? join(prepared.minimal) : null;
      }
      st = { state: "ready", block: prepared.block, minimal: prepared.minimal, stats: prepared.stats };
      write();
      emit("chat_history_prepared", {
        ...prepared.stats,
        receivingModel: model.id,
        summaryCalls: usage.calls,
        summaryInputTokens: usage.inputTokens,
        summaryOutputTokens: usage.outputTokens,
        summaryCostUsd: usage.costUsd,
      });
      return { ok: true, history: { block: prepared.block, minimal: prepared.minimal }, usage };
    } catch (err) {
      if (err instanceof ChatContextError && err.kind === "conflict" && attempt < MAX_CONFLICT_RETRIES) {
        emit("chat_summary_conflict", { note: "Another turn updated this chat's summary at the same time; starting again from the newer summary." });
        continue;
      }
      delete st.inflight;
      write();
      const message = (err as Error).message;
      emit("chat_history_failed", { error: message, kind: err instanceof ChatContextError ? err.kind : err instanceof ProviderError ? err.kind : "error", summaryCalls: usage.calls, note: "The chat's earlier messages and its last saved summary are unchanged." });
      if (p.signal.aborted && p.signal.reason === SHUTDOWN) return { ok: false, status: "interrupted", error: message, usage };
      if (err instanceof ChatContextError) {
        if (err.kind === "cancelled" || p.signal.aborted) return { ok: false, status: "cancelled", error: "Cancelled by the user.", usage };
        if (err.kind === "budget") return { ok: false, status: "budget_exceeded", error: message, usage };
        return { ok: false, status: "failed", error: message, usage };
      }
      if (p.signal.aborted) return { ok: false, status: "cancelled", error: "Cancelled by the user.", usage };
      if (err instanceof ProviderError && err.kind !== "fatal" && err.kind !== "context_overflow") {
        // Quota, sign-in, unavailable...: pause like any other model call; resuming reuses the saved summary progress.
        return { ok: false, status: "paused", errorKind: err.kind, error: `Summarizing the earlier conversation: ${message}`, usage };
      }
      return { ok: false, status: "failed", error: `Summarizing the earlier conversation failed: ${message}`, usage };
    }
  }
}
