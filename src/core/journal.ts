import type { BlockedAttempt } from "./constraints";
import type { ActionRecord, StoredReference } from "./contextManager";
import type { Message, TokenUsage, ToolResult } from "./types";

// Durable run state. The harness saves state after every completed action, and
// records each tool call before and after it executes. After a crash, the
// harness reloads the state and uses tool records to avoid applying an edit twice.

export interface RunState {
  messages: Message[];
  usage: TokenUsage;
  /** Completed model responses. */
  steps: number;
  /** Model calls attempted, including retries. */
  modelCalls: number;
  costUsd: number;
  /** Active run time so far (excludes time waiting for human approval). */
  activeMs: number;
  /** Context session: 1 = original; +1 after each notes compaction or rollover (Milestone 5). */
  session?: number;
  /** Full outputs moved out of the conversation; readable again with get_reference. */
  references?: Record<string, StoredReference>;
  /** Compact record of every tool call (source for handoff notes). Never compacted. */
  actions?: ActionRecord[];
  /** Attempts blocked by pinned constraints. */
  blocked?: BlockedAttempt[];
  context?: { compactions: number; rollovers: number };
}

/** What a mutating tool intended to do, recorded BEFORE touching the file. */
export interface MutationIntent {
  path: string;
  preHash: string;
  postHash: string;
}

export interface ToolRecord {
  callId: string;
  status: "started" | "done";
  intent?: MutationIntent;
  result?: ToolResult;
}

export interface RunJournal {
  loadState(): RunState | undefined;
  saveState(state: RunState): void;
  getTool(callId: string): ToolRecord | undefined;
  startTool(callId: string, intent?: MutationIntent): void;
  finishTool(callId: string, result: ToolResult): void;
}

/** In-memory journal for tests and one-off runs. The worker uses the SQLite journal. */
export class MemoryJournal implements RunJournal {
  state?: RunState;
  readonly tools = new Map<string, ToolRecord>();

  loadState() {
    return this.state ? structuredClone(this.state) : undefined;
  }
  saveState(state: RunState) {
    this.state = structuredClone(state);
  }
  getTool(callId: string) {
    return this.tools.get(callId);
  }
  startTool(callId: string, intent?: MutationIntent) {
    this.tools.set(callId, { callId, status: "started", intent });
  }
  finishTool(callId: string, result: ToolResult) {
    const prev = this.tools.get(callId);
    this.tools.set(callId, { callId, status: "done", intent: prev?.intent, result });
  }
}
