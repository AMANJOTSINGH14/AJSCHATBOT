import type { ApplyResultView } from "./viewTypes";
import type { ChangeFile, ChatSummary, ChatView, ModelChoice, TestedSummary } from "./engine";

// Milestone 17: everything the chat panel shows. The extension host owns it and posts it to the
// webview after every change; the webview only renders it and sends back user actions.

export type FileState = "ready" | "applied" | "conflict" | "unsaved" | "not_applicable";

export interface ChipView {
  id: string;
  kind: "selection" | "activeFile" | "problems" | "git";
  label: string;
  tokens: number;
  enabled: boolean;
}

export interface LiveView {
  runId: string;
  status: string;
  modelId: string;
  startedAt: string | null;
  createdAt: string;
  lines: Array<{ seq: number; text: string; at: string }>;
  waiting: { modelId: string; since: string } | null;
  /** No worker heartbeat for longer than the engine's own stale threshold. */
  stuck: boolean;
  workerOffline: boolean;
  checkOnly: boolean;
  /** Tool calls waiting for you: shown with Approve / Deny. */
  approvals: Array<{ id: number; tool: string; summary: string; reason: string }>;
}

export interface ViewState {
  connection: { state: "connected" | "not_running" | "not_found" | "error"; message?: string; enginePath?: string | null; port?: number };
  folder: string | null;
  folderInfo: { files: number; large: boolean; largeAbove: number; git: boolean } | null;
  chats: ChatSummary[];
  chat: ChatView | null;
  live: LiveView | null;
  changes: {
    runId: string | null;
    applyAllowed: boolean;
    status: string;
    dropped: Array<{ path: string; reason: string }>;
    files: Array<ChangeFile & { state: FileState; reason?: string }>;
  } | null;
  tested: {
    tested: TestedSummary | null;
    comparison: { match: boolean; differ: string[]; onlyYours: string[]; onlyTested: string[] } | null;
    /** Open files with unsaved edits: not counted in the comparison. */
    unsaved: string[];
  } | null;
  models: ModelChoice[];
  modelId: string;
  /** Where the agent's commands run: this computer (you approve each) or a Docker container per reply. */
  commands: "computer" | "docker";
  /** "Approve: Auto": everything the agent would ask about runs without asking. */
  autoApprove: boolean;
  chips: ChipView[];
  preview: { modelId: string; explanation: string; firstCallMaxCostUsd?: number; maxCostUsd?: number } | null;
  lastApply: ApplyResultView | null;
  docker: { available: boolean; detail: string } | null;
  busy: string | null;
  notice: string | null;
  error: string | null;
}

export type ViewAction =
  | { type: "ready" }
  | { type: "panelError"; message: string }
  | { type: "newChat" }
  | { type: "openChat"; id: string }
  | { type: "send"; message: string }
  | { type: "setModel"; modelId: string }
  | { type: "setCommands"; commands: "computer" | "docker" }
  | { type: "setAutoApprove"; autoApprove: boolean }
  | { type: "draft"; message: string }
  | { type: "toggleChip"; id: string }
  | { type: "stop" }
  | { type: "approval"; id: number; decision: "approved" | "denied" }
  | { type: "retry" }
  | { type: "openDiff"; path: string; which?: "agent" | "yours" }
  | { type: "applyAll" }
  | { type: "applyFile"; path: string }
  | { type: "discard"; paths: string[] }
  | { type: "recheck" }
  | { type: "refresh" }
  | { type: "startEngine" }
  | { type: "locateEngine" }
  | { type: "openAgentCopy"; path: string };
