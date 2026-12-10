import { createHash } from "node:crypto";
import type { AppPaths } from "../config";
import { redactSecrets } from "../core/contextSnapshot";
import { listEvents, type Db } from "../store/db";
import { listApprovals } from "../store/queue";
import { chatHistory } from "../server/chat";
import { codeChatChanges } from "../server/codeService";
import { agentChoice } from "../server/editorService";
import { describeEvent } from "../core/eventText";

// Milestone 23: what a linked computer copies to the website for each VS Code chat. Everything that
// leaves the computer goes through the context-export scrubber (stored keys + well-known key shapes).

/** A file's diff is cut after this many characters, and a chat's diffs after this many in all. */
export const COPY_PATCH_CHARS = 100_000;
export const COPY_TOTAL_PATCH_CHARS = 600_000;
/** The last progress lines of the latest message. */
export const COPY_PROGRESS_LINES = 80;

export interface ChatCopy {
  chatId: string;
  folder: string;
  title: string;
  status: string;
  orchestration: "auto" | "direct" | "team";
  totalCostUsd: number;
  createdAt: string;
  turns: Array<{ id: string; message: string; reply: string | null; status: string; modelId: string; costUsd: number; createdAt: string }>;
  progress: string[];
  approvals: Array<{ id: number; runId: string; tool: string; summary: string; reason: string }>;
  changes: { runId: string | null; files: Array<{ path: string; change: string; binary: boolean; locked: boolean; yours: string; patch: string | null; cut: boolean }> };
  /** Secrets replaced with [redacted] in this copy. */
  redactions: number;
  /** Milestone 26: each reply is saved into the folder (a folder in the projects folder); else Apply in VS Code. */
  savesToFolder: boolean;
}

const short = (v: unknown, n: number) => {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

/** The copy of one VS Code chat (its id is the chat's first message). */
export function chatCopy(db: Db, paths: AppPaths, chatId: string, secrets: string[]): ChatCopy {
  let redactions = 0;
  const clean = (text: string) => {
    const r = redactSecrets(text, secrets);
    redactions += r.redactions;
    return r.text;
  };
  const changes = codeChatChanges(db, paths, chatId); // refuses a chat that isn't a VS Code chat
  const turns = chatHistory(db, chatId);
  const latest = turns[turns.length - 1];
  const root = db.prepare(`SELECT task, created_at, settings FROM runs WHERE id=?`).get(chatId) as { task: string; created_at: string; settings: string };
  const latestSettings = db.prepare(`SELECT settings FROM runs WHERE id=?`).get(latest.id) as { settings: string };
  const progress = listEvents(db, latest.id)
    .map((e) => describeEvent(e))
    .filter((l): l is string => Boolean(l))
    .slice(-COPY_PROGRESS_LINES)
    .map(clean);
  const approvals = listApprovals(db, latest.id)
    .filter((a) => a.status === "pending")
    .map((a) => {
      const args = JSON.parse(a.args) as Record<string, unknown>;
      const target = args.command ?? args.path ?? args.query ?? "";
      return { id: a.id, runId: a.run_id, tool: a.tool, summary: clean(short(target, 400)), reason: clean(a.reason) };
    });
  let budget = COPY_TOTAL_PATCH_CHARS;
  const files = changes.files.map((f) => {
    let patch = f.patch === null ? null : clean(f.patch);
    let cut = f.cut;
    if (patch !== null) {
      const limit = Math.max(0, Math.min(COPY_PATCH_CHARS, budget));
      if (patch.length > limit) {
        patch = limit > 0 ? patch.slice(0, limit) : null;
        cut = true;
      }
      budget -= patch?.length ?? 0;
    }
    return { path: f.path, change: f.change, binary: f.binary, locked: f.locked, yours: f.yours, patch, cut };
  });
  return {
    chatId,
    folder: changes.folder ?? "",
    title: clean(root.task.slice(0, 120)),
    status: latest.status,
    orchestration: agentChoice(JSON.parse(latestSettings.settings).orchestration),
    totalCostUsd: turns.reduce((n, t) => n + (t.cost_usd ?? 0), 0),
    createdAt: root.created_at,
    turns: turns.map((t) => ({ id: t.id, message: clean(t.message), reply: t.final_text === null ? null : clean(t.final_text), status: t.status, modelId: t.model_id, costUsd: t.cost_usd ?? 0, createdAt: t.created_at })),
    progress,
    approvals,
    changes: { runId: changes.runId, files },
    redactions,
    savesToFolder: JSON.parse(latestSettings.settings).saveToFolder === true,
  };
}

/** This computer's VS Code chats (their first messages), newest first. */
export function vsCodeChatIds(db: Db): string[] {
  return (db.prepare(`
    SELECT r.id FROM runs r WHERE r.editor_folder IS NOT NULL AND r.alternative_of IS NULL
      AND NOT EXISTS (SELECT 1 FROM chat_turns t WHERE t.run_id = r.id)
    ORDER BY r.created_at DESC, r.rowid DESC LIMIT 200
  `).all() as { id: string }[]).map((r) => r.id);
}

export const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
