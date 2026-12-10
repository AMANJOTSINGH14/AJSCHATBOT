// Milestone 17: the engine's events as short lines (routine bookkeeping is hidden). Used by the VS Code
// panel and, from Milestone 23, by the copies of VS Code chats a linked computer sends to the website.

/** One event as the engine sends it (store/db.ts EventRow, as JSON). */
export interface EngineEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

const short = (v: unknown, n = 90) => {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

export function describeEvent(e: EngineEvent): string | null {
  const p = e.payload ?? {};
  switch (e.type) {
    case "run_queued":
      return "Queued";
    case "route_decided":
      return `Model: ${p.modelId}${p.mode === "auto" ? " (Auto)" : ""}`;
    case "worker_claimed":
      return "Started";
    case "editor_snapshot_started":
      return "Copying your saved files…";
    case "editor_snapshot":
      return String(p.note ?? "Snapshot taken");
    case "editor_snapshot_failed":
      return `Couldn't copy your folder: ${short(p.error, 140)}`;
    case "model_request":
      return `Asking ${p.modelId ?? "the model"}…`;
    case "tool_call": {
      const args = (p.args ?? {}) as Record<string, unknown>;
      const target = args.path ?? args.command ?? args.query ?? args.id ?? "";
      return `${p.name}${target ? ` ${short(target, 60)}` : ""}`;
    }
    case "tool_result":
      return p.ok === false ? `  ✗ ${short(p.output, 120)}` : null;
    case "verification_started":
      return `Running checks (${p.label ?? ""})…`;
    case "check_result":
      return `  ${String(p.status).toUpperCase()}: ${p.label}`;
    case "tested_recorded":
      return `Recorded what was tested (${p.files} files)`;
    case "not_tested":
      return `Not tested: ${p.reason}`;
    case "constraint_blocked":
      return `Blocked by a rule: ${short(p.reason ?? p.path, 120)}`;
    case "approval_requested":
      return "Needs approval (Approve: Ask shows it below; Auto approves it)";
    case "approval_decided":
      return p.decision === "denied" ? "  ✗ denied" : "  ✓ approved";
    case "model_unavailable":
      return `Model unavailable: ${short(p.error, 140)}`;
    case "message_queued":
      return `Message queued (#${p.position})`;
    case "run_finished":
      return `Finished: ${p.status}${p.verdict ? ` (${p.verdict})` : ""}`;
    case "saved_to_folder": {
      // Milestone 24: a new project started from the website saves each reply into its folder.
      const written = (p.written as string[] | undefined) ?? [];
      const deleted = (p.deleted as string[] | undefined) ?? [];
      const kept = (p.conflicts as string[] | undefined) ?? [];
      return `Saved to the folder: ${written.length} file${written.length === 1 ? "" : "s"} written${deleted.length ? `, ${deleted.length} deleted` : ""}${kept.length ? `; kept your version of ${short(kept.join(", "), 120)}` : ""}`;
    }
    case "save_to_folder_failed":
      return `Couldn't save to the folder: ${short(p.error, 140)}`;
    case "editor_discarded":
      return `Discarded: ${(p.paths as string[] | undefined)?.join(", ")}`;
    default:
      return null;
  }
}

/** The model call that is in flight right now (a request with no response after it), if any. */
export function waitingFor(events: EngineEvent[]): { modelId: string; since: string } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === "model_response" || e.type === "tool_call" || e.type === "run_finished") return null;
    if (e.type === "model_request") return { modelId: String(e.payload.modelId ?? "the model"), since: e.created_at };
  }
  return null;
}
