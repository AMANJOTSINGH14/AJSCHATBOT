import { validateArgs, type ToolOutcome } from "./executor";
import { ToolInputError, resolveInsideWorkspace } from "./paths";
import { evaluatePermission, type PermissionResult, type RunSettings } from "./policy";
import type { ToolCall } from "./types";

// Pre-tool hooks decide whether a call may run (allow / ask / deny).
// Post-tool hooks observe results (event logging, auditing).
// Combination rule: any "deny" wins, otherwise any "ask" wins, otherwise allow.

export interface HookContext {
  workspaceRoot: string;
  settings: RunSettings;
  emit: (type: string, payload: Record<string, unknown>) => void;
}

/** Return undefined for "no opinion". */
export type PreToolHook = (call: ToolCall, ctx: HookContext) => PermissionResult | undefined;
export type PostToolHook = (call: ToolCall, outcome: ToolOutcome, ctx: HookContext) => void;

/** Reject malformed arguments before anything else looks at them. */
export const validateArgsHook: PreToolHook = (call) => {
  if (call.name.startsWith("mcp__")) return undefined; // validated against the MCP tool's own schema by the harness's MCP hook
  try {
    validateArgs(call);
    return undefined;
  } catch (err) {
    return { decision: "deny", reason: (err as Error).message };
  }
};

/** Reject paths that escape the workspace (including via symlinks). */
export const pathGuardHook: PreToolHook = (call, ctx) => {
  for (const key of ["path"]) {
    const value = call.args?.[key];
    if (typeof value !== "string") continue;
    try {
      resolveInsideWorkspace(ctx.workspaceRoot, value);
    } catch (err) {
      if (err instanceof ToolInputError) return { decision: "deny", reason: err.message };
      throw err;
    }
  }
  return undefined;
};

export const permissionHook: PreToolHook = (call, ctx) => evaluatePermission(call, ctx.settings);

export const DEFAULT_PRE_HOOKS: PreToolHook[] = [validateArgsHook, pathGuardHook, permissionHook];

/** Log every tool result as an event (output truncated for the timeline). */
export const logResultHook: PostToolHook = (call, outcome, ctx) => {
  const { result } = outcome;
  ctx.emit("tool_result", {
    callId: call.id,
    name: call.name,
    ok: result.ok,
    output: result.output.length > 8000 ? `${result.output.slice(0, 8000)}\n…[truncated in log]` : result.output,
    recovered: outcome.recovered ?? false,
  });
};

/** Record files changed by subprocesses so later policy (Milestone 5) can check them. */
export const commandAuditHook: PostToolHook = (call, outcome, ctx) => {
  if (call.name === "run_command" && outcome.changedFiles?.length) {
    ctx.emit("command_changed_files", { callId: call.id, files: outcome.changedFiles });
  }
};

export const DEFAULT_POST_HOOKS: PostToolHook[] = [logResultHook, commandAuditHook];

export function runPreToolHooks(hooks: PreToolHook[], call: ToolCall, ctx: HookContext): PermissionResult {
  let ask: PermissionResult | undefined;
  for (const hook of hooks) {
    const r = hook(call, ctx);
    if (!r) continue;
    if (r.decision === "deny") return r;
    if (r.decision === "ask" && !ask) ask = r;
  }
  return ask ?? { decision: "allow", reason: "Allowed by policy." };
}
