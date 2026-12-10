// Milestone 16: memory across chats, the parts that need the database or a model call.
//   prepareTurnMemory()  worker, before a turn: explicit "remember / forget" (local), the chat's frozen memory,
//                        categories this message needs, past-chat results for recall questions, the search tool
//   learnFromTurn()      worker, after the reply: local filter → one cheap extractor call → validated changes
//   undoMemoryChange()   "Undo" under a reply or in Settings
// Read prepareTurnMemory() first. Nothing here ever runs for an incognito chat or a comparison branch.

import type { AppPaths } from "../config";
import {
  ALWAYS_CATEGORIES,
  asksAboutThePast,
  buildExtractRequest,
  categorize,
  ftsQuery,
  isNearDuplicate,
  isRecallQuestion,
  loadMemoryConfig,
  looksSecret,
  looksSensitive,
  matchForget,
  parseExplicit,
  parseExtractorReply,
  renderHistory,
  renderMemory,
  renderSearchResults,
  selectCategories,
  shouldExtract,
  type ExtractAction,
  type MemoryCategory,
  type MemoryConfig,
  type PastChatHit,
} from "../core/memory";
import type { ModelInfo } from "../core/models";
import { MockMemoryExtractor } from "../core/providers/mockMemoryExtractor";
import { estimateCostUsd, type ModelProvider } from "../core/types";
import { appendEvent, getRun, type Db, type RunRow } from "../store/db";
import {
  activeEntries,
  bumpMemoryVersion,
  chatRootOf,
  deleteEntry,
  effectiveMemoryPrefs,
  ensureChatMemory,
  getEntry,
  historyEntries,
  hasSearchableChats,
  insertEntry,
  logChange,
  memoryVersion,
  projectKeyOf,
  retireEntry,
  saveChatSnapshot,
  searchChats,
  undoChange,
  type MemoryEntry,
} from "../store/memory";
import { knownSecrets } from "./contextService";
import { pickSmallModel } from "./routeService";

/** What a turn's memory note shows (stored as JSON in runs.memory). */
export interface TurnMemory {
  /** Why memory wasn't used for this turn (incognito, paused, a comparison branch, turned off by the operator). */
  off?: string;
  incognito?: boolean;
  project?: string | null;
  /** Categories in this turn's request: frozen ones (system prompt) + ones only this message needed. */
  used?: MemoryCategory[];
  frozen?: { categories: MemoryCategory[]; version: number; refreshed?: boolean };
  late?: MemoryCategory[];
  /** Replaced (History) notes sent with this message because it asks about the past. */
  history?: number;
  searches?: { query: string; trigger: "recall" | "tool"; hits: PastChatHit[] }[];
  saved?: SavedChange[];
  /** Explicit remember/forget of this message were applied (once, also if the turn is resumed). */
  explicitDone?: boolean;
  /** "forget …" phrases that matched no saved entry (the extractor gets a chance). */
  forgetMisses?: string[];
  /** Entries saved from this message at the user's explicit request (the extractor leaves them alone). */
  justSaved?: number[];
  extract?: { state: "pending" | "done" | "skipped"; reason?: string; modelId?: string; calls?: number; inputTokens?: number; outputTokens?: number; costUsd?: number };
  notes?: string[];
}

export interface SavedChange {
  changeId: number;
  op: "ADD" | "UPDATE" | "DELETE" | "FORGET";
  category: string;
  text: string;
  previous?: string;
  origin: "explicit" | "auto";
  scope: string;
  undone?: boolean;
}

export const turnMemoryOf = (run: Pick<RunRow, "memory">): TurnMemory => (run.memory ? (JSON.parse(run.memory) as TurnMemory) : {});
const saveTurnMemory = (db: Db, runId: string, m: TurnMemory) => db.prepare(`UPDATE runs SET memory=? WHERE id=?`).run(JSON.stringify(m), runId);

const projectScope = (key: string) => `project:${key}`;

export interface PreparedMemory {
  blocks: { system: string | null; message: string | null };
  pastChats?: { search(query: string): string };
  info: TurnMemory;
}

/**
 * Before a turn (worker). Order matters for the prompt cache:
 *   1. explicit "remember / forget" in this message → applied now (local, no model), memory version bumped
 *   2. the chat's frozen memory: built at its first message, re-rendered only when the version changed
 *   3. categories only this message needs, and past-chat results for a recall question → this message only
 */
export function prepareTurnMemory(db: Db, paths: AppPaths, runId: string, opts: { disabled?: string; config?: MemoryConfig } = {}): PreparedMemory {
  const cfg = opts.config ?? loadMemoryConfig();
  const run = getRun(db, runId)!;
  const none = (info: TurnMemory): PreparedMemory => {
    saveTurnMemory(db, runId, info);
    return { blocks: { system: null, message: null }, info };
  };
  if (run.comparison_id) return none({ off: "comparison branches replay a turn without memory" });
  const root = chatRootOf(db, runId);
  const project = projectKeyOf(run);
  const chat = ensureChatMemory(db, root, { project });
  if (chat.incognito) return none({ incognito: true, off: "incognito chat: nothing is saved, used or searched" });
  if (opts.disabled) return none({ off: opts.disabled });
  const prefs = effectiveMemoryPrefs(db, cfg);
  if (!prefs.enabled) return none({ off: "memory is paused (Settings → Memory)", project });

  const before = turnMemoryOf(run);
  const info: TurnMemory = { ...before, project, notes: before.notes ?? [] };
  delete info.off;
  // An alternative of a turn (Milestone 19) repeats a message whose "remember / forget" was already applied.
  if (!info.explicitDone) Object.assign(info, run.alternative_of ? {} : applyExplicit(db, paths, run, root, project), { explicitDone: true });

  const entries = activeEntries(db, "user");
  const projectEntries = project ? activeEntries(db, projectScope(project)) : [];
  const version = memoryVersion(db);

  // 2. Frozen for the chat: always-on + the categories its FIRST message needed (+ project memory).
  let frozenCats: MemoryCategory[];
  let system: string | null;
  let refreshed = false;
  const stored = chat.categories ? (JSON.parse(chat.categories) as MemoryCategory[]) : null;
  if (!stored) {
    frozenCats = selectCategories(run.task, { project: Boolean(project), entries });
    system = renderMemory({ entries, projectEntries, snapshotCategories: frozenCats, caps: cfg.caps }).system;
    saveChatSnapshot(db, root, { categories: frozenCats, systemText: system, version });
  } else {
    frozenCats = stored;
    if (chat.version === version) system = chat.system_text;
    else {
      system = renderMemory({ entries, projectEntries, snapshotCategories: frozenCats, caps: cfg.caps }).system;
      saveChatSnapshot(db, root, { categories: frozenCats, systemText: system, version });
      refreshed = true;
    }
  }

  // 3. This message only.
  const wanted = selectCategories(run.task, { project: Boolean(project), entries });
  const late = renderMemory({ entries, projectEntries: [], snapshotCategories: frozenCats, lateCategories: wanted, caps: cfg.caps });
  const parts = late.message ? [late.message] : [];
  // A question about the past ("where did I use to live?"): the replaced notes that answer it, with this message only.
  delete info.history;
  if (asksAboutThePast(run.task)) {
    const history = [...historyEntries(db, "user"), ...(project ? historyEntries(db, projectScope(project)) : [])];
    const active = new Map([...entries, ...projectEntries].map((e) => [e.id, e] as const));
    const usedCats = [...new Set([...ALWAYS_CATEGORIES, ...frozenCats, ...wanted, ...(project ? ["project"] : [])])];
    const block = renderHistory(history, { message: run.task, activeById: active, usedCategories: usedCats, maxTokens: cfg.caps.lateTokens });
    if (block) {
      parts.push(block);
      info.history = block.split("\n").filter((l) => l.startsWith("- ")).length;
    }
  }
  info.searches = info.searches?.filter((s) => s.trigger === "tool") ?? [];
  if (prefs.search && isRecallQuestion(run.task)) {
    const q = ftsQuery(run.task);
    const hits = q ? searchChats(db, { ...q, excludeRoot: root, project, ...cfg.searchLimits }) : [];
    info.searches.unshift({ query: q?.terms.join(" ") ?? "", trigger: "recall", hits });
    if (q) parts.push(renderSearchResults(q.terms.join(" "), hits));
  }
  const usedFrozen = renderMemory({ entries, projectEntries, snapshotCategories: frozenCats, caps: cfg.caps });
  info.used = [...new Set([...usedFrozen.always.categories, ...usedFrozen.snapshot.categories, ...late.late.categories])];
  info.frozen = { categories: frozenCats, version, ...(refreshed ? { refreshed } : {}) };
  info.late = late.late.categories;
  if (!info.notes?.length) delete info.notes;
  saveTurnMemory(db, runId, info);

  // The search tool only when there is something to search (decided from chats older than this one: stable for the chat).
  const pastChats = prefs.search && hasSearchableChats(db, { excludeRoot: root, project, before: chat.created_at })
    ? {
        search(query: string): string {
          const q = ftsQuery(query);
          const hits = q ? searchChats(db, { ...q, excludeRoot: root, project, ...cfg.searchLimits }) : [];
          const current = turnMemoryOf(getRun(db, runId)!);
          current.searches = [...(current.searches ?? []), { query: q?.terms.join(" ") ?? query, trigger: "tool", hits }];
          saveTurnMemory(db, runId, current);
          appendEvent(db, runId, { type: "past_chats_searched", payload: { query, terms: q?.terms ?? [], results: hits.length, trigger: "tool" } });
          return q ? renderSearchResults(q.terms.join(" "), hits) : "Nothing to search for: give a few keywords.";
        },
      }
    : undefined;
  if (info.searches.some((s) => s.trigger === "recall")) {
    const s = info.searches.find((x) => x.trigger === "recall")!;
    appendEvent(db, runId, { type: "past_chats_searched", payload: { query: s.query, results: s.hits.length, trigger: "recall", note: "Your message asks about an earlier chat, so AJS searched your chats before the reply." } });
  }
  if (info.used.length || refreshed || info.history)
    appendEvent(db, runId, {
      type: "memory_used",
      payload: { categories: info.used, frozen: frozenCats, late: info.late, refreshed, project, note: "Saved memory that went with this turn: the frozen part in the system prompt (same for the whole chat), the rest with this message only." },
    });
  return { blocks: { system, message: parts.length ? parts.join("\n\n") : null }, pastChats, info };
}

/** "remember …" / "forget …" in this message, applied locally (no model) before the reply. */
function applyExplicit(db: Db, paths: AppPaths, run: RunRow, root: string, project: string | null): Pick<TurnMemory, "saved" | "justSaved" | "forgetMisses" | "notes"> {
  const cmd = parseExplicit(run.task);
  const saved: SavedChange[] = [];
  const justSaved: number[] = [];
  const forgetMisses: string[] = [];
  const notes: string[] = [];
  const secrets = knownSecrets(db, paths);
  db.transaction(() => {
    for (const text of cmd.remember) {
      if (looksSecret(text, secrets)) {
        notes.push("Not saved: it looks like a password, key or other secret. AJS never stores those in memory.");
        continue;
      }
      const toProject = Boolean(project) && /\b(this|the|our) (project|repo|app|codebase)\b/i.test(text);
      const scope = toProject ? projectScope(project!) : "user";
      const category: MemoryCategory = toProject ? "project" : categorize(text);
      if (activeEntries(db, scope).some((e) => isNearDuplicate(e.text, text))) {
        notes.push(`Already saved: "${text}".`);
        continue;
      }
      const id = insertEntry(db, { scope, category, text, origin: "explicit", sensitive: looksSensitive(text), runId: run.id, chatId: root });
      const changeId = logChange(db, { runId: run.id, op: "ADD", origin: "explicit", entryId: id, category, text });
      saved.push({ changeId, op: "ADD", category, text, origin: "explicit", scope });
      justSaved.push(id);
    }
    const pool = [...activeEntries(db, "user"), ...(project ? activeEntries(db, projectScope(project)) : [])];
    const forget = (e: MemoryEntry) => {
      deleteEntry(db, e.id, { runId: run.id, origin: "explicit" });
      const changeId = (db.prepare(`SELECT MAX(id) AS id FROM memory_changes WHERE run_id=?`).get(run.id) as { id: number }).id;
      saved.push({ changeId, op: "FORGET", category: e.category, text: e.text, origin: "explicit", scope: e.scope });
    };
    if (cmd.forgetAll) for (const e of activeEntries(db, "user")) forget(e);
    for (const phrase of cmd.forget) {
      const matches = matchForget(phrase, pool.filter((e) => !justSaved.includes(e.id)));
      if (!matches.length) forgetMisses.push(phrase);
      for (const e of matches) if (getEntry(db, e.id)) forget(e);
    }
    if (saved.length) bumpMemoryVersion(db);
  }).immediate();
  if (saved.length) appendEvent(db, run.id, { type: "memory_saved", payload: { origin: "explicit", changes: saved, note: "You asked to remember or forget this; applied before the reply." } });
  return { ...(saved.length ? { saved } : {}), ...(justSaved.length ? { justSaved } : {}), ...(forgetMisses.length ? { forgetMisses } : {}), ...(notes.length ? { notes } : {}) };
}

export interface LearnDeps {
  /** A provider for `model` through its own disclosure gate (the run's data-sharing policy). */
  providerFor: (model: ModelInfo, connectionId: string | undefined) => ModelProvider;
  signal?: AbortSignal;
  /** Hosted people: only models the admin gave them. */
  allowModel?: (modelId: string) => boolean;
  config?: MemoryConfig;
}

/**
 * After the reply (worker; never delays it). Local filter first; then ONE call to the first cheap model this
 * chat may use, given the current entries, answering ADD / UPDATE(id) / DELETE(id) / NOOP. Only the user's own
 * message is sent: never the reply, files, attachments or tool output. Automatic changes apply to the NEXT
 * chats (the open chat's frozen memory isn't changed, so its prompt cache stays warm).
 */
export async function learnFromTurn(db: Db, paths: AppPaths, runId: string, deps: LearnDeps): Promise<TurnMemory["extract"]> {
  const cfg = deps.config ?? loadMemoryConfig();
  const run = getRun(db, runId);
  if (!run) return;
  const info = turnMemoryOf(run);
  if (info.off || info.incognito || !run.memory) return;
  const finish = (extract: NonNullable<TurnMemory["extract"]>, quiet = false) => {
    const current = turnMemoryOf(getRun(db, runId)!);
    current.extract = extract;
    saveTurnMemory(db, runId, current);
    // Routine skips (automatic saving off, nothing personal in the message) stay out of the timeline; the reason is kept on the turn.
    if (extract.state === "skipped" && !quiet) appendEvent(db, runId, { type: "memory_extract_skipped", payload: { reason: extract.reason } });
    return extract;
  };
  if (info.extract?.state === "done" || info.extract?.state === "skipped") return info.extract;
  // Milestone 19: the original turn already learned from this same message (no second call).
  if (run.alternative_of) return finish({ state: "skipped", reason: "an alternative of a turn: its message was already handled" }, true);
  const prefs = effectiveMemoryPrefs(db, cfg);
  if (!prefs.autoSave) return finish({ state: "skipped", reason: "automatic saving is off (Settings → Memory)" }, true);
  const gate = shouldExtract(run.task);
  if (!gate.run) return finish({ state: "skipped", reason: `not worth a call: ${gate.reason}` }, true);
  // The reply is already visible: let the UI show “checking…” (and poll) until the call below finishes.
  saveTurnMemory(db, runId, { ...turnMemoryOf(getRun(db, runId)!), extract: { state: "pending" } });

  const project = projectKeyOf(run);
  const entries = [...activeEntries(db, "user"), ...(project ? activeEntries(db, projectScope(project)) : [])].slice(0, cfg.extractor.maxEntriesShown);
  const messages = buildExtractRequest({ message: run.task, entries, project, maxInputChars: cfg.extractor.maxInputChars, justSaved: info.justSaved });
  // Who answers: scripted chats use the local rule-based extractor ($0); otherwise the first usable cheap model.
  let provider: ModelProvider;
  let modelId: string;
  let pricing = { inputPerMTok: 0, outputPerMTok: 0 };
  if (run.provider === "mock") {
    provider = new MockMemoryExtractor();
    modelId = provider.modelId;
  } else {
    const pick = pickSmallModel(db, paths, run, cfg.extractor.models, Math.ceil(JSON.stringify(messages).length / 3.5), deps.allowModel);
    if (!pick) return finish({ state: "skipped", reason: `none of the memory models (${cfg.extractor.models.join(", ")}) can be used by this chat (not connected, not allowed by its data-sharing policy or billing settings, or failing)` });
    provider = deps.providerFor(pick.model, pick.connectionId);
    modelId = pick.model.id;
    pricing = pick.pricing;
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), cfg.extractor.timeoutMs);
  let reply: Awaited<ReturnType<ModelProvider["complete"]>>;
  try {
    appendEvent(db, runId, { type: "memory_extract_request", payload: { modelId, reason: gate.reason, entries: entries.length, note: "Only your message (no reply, files or tool output) and your saved entries are sent." } });
    reply = await provider.complete({ messages, tools: [] }, { signal: controller.signal });
  } catch (err) {
    if (deps.signal?.aborted) throw err;
    return finish({ state: "skipped", reason: `the memory call to ${modelId} failed (${(err as Error).message})`, modelId });
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", onAbort);
  }
  const usage = { calls: 1, inputTokens: reply.usage.inputTokens, outputTokens: reply.usage.outputTokens, costUsd: estimateCostUsd(reply.usage, pricing) };
  // The call counts in the turn's totals, like summary, review and tie-breaker calls.
  db.prepare(`UPDATE runs SET model_calls=model_calls+?, input_tokens=input_tokens+?, output_tokens=output_tokens+?, cost_usd=cost_usd+? WHERE id=?`).run(usage.calls, usage.inputTokens, usage.outputTokens, usage.costUsd, runId);

  const known = new Set(entries.map((e) => e.id));
  const parsed = parseExtractorReply(reply.text, known, cfg.caps.entryChars);
  if (!parsed.parsed) return finish({ state: "skipped", reason: `${modelId} gave no usable answer`, modelId, ...usage });
  const applied = applyActions(db, paths, run, parsed.actions, { project, justSaved: new Set(info.justSaved ?? []) });
  const current = turnMemoryOf(getRun(db, runId)!);
  current.saved = [...(current.saved ?? []), ...applied.saved];
  if (applied.notes.length) current.notes = [...(current.notes ?? []), ...applied.notes];
  current.extract = { state: "done", modelId, ...usage };
  saveTurnMemory(db, runId, current);
  appendEvent(db, runId, {
    type: applied.saved.length ? "memory_saved" : "memory_unchanged",
    payload: { origin: "auto", modelId, changes: applied.saved, skipped: applied.notes, dropped: parsed.dropped, usage, note: "Applies to your next chats; this chat keeps the memory it started with." },
  });
  return current.extract;
}

function applyActions(db: Db, paths: AppPaths, run: RunRow, actions: ExtractAction[], ctx: { project: string | null; justSaved: Set<number> }): { saved: SavedChange[]; notes: string[] } {
  const saved: SavedChange[] = [];
  const notes: string[] = [];
  const secrets = knownSecrets(db, paths);
  const root = chatRootOf(db, run.id);
  const explicitAsk = parseExplicit(run.task).remember.length > 0;
  const okText = (text: string): boolean => {
    if (looksSecret(text, secrets)) {
      notes.push("Not saved: it looks like a password, key or other secret.");
      return false;
    }
    if (looksSensitive(text) && !explicitAsk) {
      notes.push(`Not saved without your explicit request (sensitive topic): "${text}"`);
      return false;
    }
    return true;
  };
  db.transaction(() => {
    for (const a of actions) {
      if (a.op === "ADD") {
        if (a.category === "project" && !ctx.project) continue;
        const scope = a.category === "project" ? projectScope(ctx.project!) : "user";
        if (!okText(a.text)) continue;
        if (activeEntries(db, scope).some((e) => isNearDuplicate(e.text, a.text))) continue;
        const id = insertEntry(db, { scope, category: a.category, text: a.text, origin: "auto", sensitive: looksSensitive(a.text), runId: run.id, chatId: root });
        const changeId = logChange(db, { runId: run.id, op: "ADD", origin: "auto", entryId: id, category: a.category, text: a.text });
        saved.push({ changeId, op: "ADD", category: a.category, text: a.text, origin: "auto", scope });
      } else if (a.op === "UPDATE") {
        const old = getEntry(db, a.id);
        if (!old || old.status !== "active" || ctx.justSaved.has(a.id) || !okText(a.text)) continue;
        if (isNearDuplicate(old.text, a.text) && old.text.trim().toLowerCase() === a.text.trim().toLowerCase()) continue;
        const id = insertEntry(db, { scope: old.scope, category: old.category, text: a.text, origin: "auto", sensitive: looksSensitive(a.text), runId: run.id, chatId: root });
        retireEntry(db, old.id, "updated by a later message", id);
        const changeId = logChange(db, { runId: run.id, op: "UPDATE", origin: "auto", entryId: id, previousId: old.id, category: old.category, text: a.text });
        saved.push({ changeId, op: "UPDATE", category: old.category, text: a.text, previous: old.text, origin: "auto", scope: old.scope });
      } else if (a.op === "DELETE") {
        const old = getEntry(db, a.id);
        if (!old || old.status !== "active" || ctx.justSaved.has(a.id)) continue;
        retireEntry(db, old.id, "no longer true (you said so)");
        const changeId = logChange(db, { runId: run.id, op: "DELETE", origin: "auto", entryId: old.id, category: old.category, text: old.text });
        saved.push({ changeId, op: "DELETE", category: old.category, text: old.text, origin: "auto", scope: old.scope });
      }
    }
  }).immediate();
  return { saved, notes };
}

/** Undo one change; the turn that made it shows it as undone. */
export function undoMemoryChange(db: Db, changeId: number): { changeId: number; runId: string | null } {
  const c = undoChange(db, changeId);
  if (c.run_id) {
    const run = getRun(db, c.run_id);
    if (run) {
      const m = turnMemoryOf(run);
      m.saved = (m.saved ?? []).map((s) => (s.changeId === changeId ? { ...s, undone: true } : s));
      saveTurnMemory(db, run.id, m);
    }
  }
  return { changeId, runId: c.run_id };
}
