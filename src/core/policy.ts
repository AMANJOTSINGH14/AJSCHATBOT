import { normaliseRelPath } from "./paths";
import type { ToolCall } from "./types";

// Permission policy: decides allow / ask / deny for each validated tool call.
// "ask" routes the call through the approval queue (a human decides).

export type Decision = "allow" | "ask" | "deny";

export interface PermissionResult {
  decision: Decision;
  reason: string;
}

export interface RunSettings {
  maxSteps: number;
  /** Active run time limit (time spent waiting for approval is not counted). */
  maxDurationMs: number;
  maxCostUsd: number;
  /** Extra attempts for a failed model call (retryable errors only). */
  maxModelRetries: number;
  /** "auto": ordinary edits run without asking. "ask": every file change needs approval. */
  writePolicy: "auto" | "ask";
  /** Sandbox network access for commands. Off by default. */
  network: boolean;
  /** "auto": the orchestrator picks direct or team; or force one. */
  orchestration: "auto" | "direct" | "team";
  commandTimeoutMs: number;
  /**
   * Harness-side context budget in tokens (request + reserved output). 0 = the
   * model's own context window. Set it small (e.g. 2000) to force compaction and
   * a context rollover for testing.
   */
  contextBudgetTokens: number;
  /** Offer the read-only MCP tools from config/mcp.json (Milestone 7). Off by default. */
  mcp: boolean;
}

export const DEFAULT_SETTINGS: RunSettings = {
  maxSteps: 30,
  maxDurationMs: 15 * 60_000,
  maxCostUsd: 1,
  maxModelRetries: 2,
  writePolicy: "auto",
  network: false,
  orchestration: "auto",
  commandTimeoutMs: 120_000,
  contextBudgetTokens: 0,
  mcp: false,
};

/** Files whose contents may hold secrets. Reading or changing them always needs approval. */
const SENSITIVE_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\..*)?$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /\.(pem|key|p12|pfx)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|\/)credentials(\.json)?$/i,
  /(^|\/)secrets?(\.[a-z]+)?$/i,
];

/** Changing these affects build/CI configuration, so edits need approval. */
const SENSITIVE_WRITE_PATTERNS: RegExp[] = [/(^|\/)\.github\//, /(^|\/)\.git(\/|$)/, /(^|\/)package-lock\.json$/];

export function isSensitivePath(relPath: string): boolean {
  const p = normaliseRelPath(relPath);
  return SENSITIVE_PATTERNS.some((re) => re.test(p));
}

/** Build/test commands that may run in the sandbox without asking. Matched as argv prefixes. */
export const APPROVED_COMMANDS: string[][] = [
  ["npm", "test"],
  ["npm", "run", "test"],
  ["npm", "run", "build"],
  ["npm", "run", "lint"],
  ["npm", "run", "typecheck"],
  ["node", "--test"],
  ["npx", "tsc", "--noEmit"],
];

const SAFE_EXTRA_ARG = /^[\w.\/=:@,+-]+$/;

/** Split a command line into argv. Rejects shell syntax because no shell is used. */
export function parseCommand(command: string): string[] {
  if (/[|&;<>`$(){}\\"'*?~\n]/.test(command)) {
    throw new Error("Shell syntax is not supported. Give one command as plain words, e.g. 'npm test'.");
  }
  const argv = command.trim().split(/\s+/).filter(Boolean);
  if (argv.length === 0) throw new Error("Empty command.");
  return argv;
}

export function isApprovedCommand(argv: string[]): boolean {
  return APPROVED_COMMANDS.some(
    (prefix) =>
      prefix.every((word, i) => argv[i] === word) && argv.slice(prefix.length).every((a) => SAFE_EXTRA_ARG.test(a)),
  );
}

export function evaluatePermission(call: ToolCall, settings: RunSettings): PermissionResult {
  const p = typeof call.args.path === "string" ? normaliseRelPath(call.args.path) : undefined;
  switch (call.name) {
    case "list_files":
    case "search_files":
      return { decision: "allow", reason: "Read-only listing/search inside the workspace." };
    default:
      if (call.name.startsWith("mcp__")) {
        // Only reachable when the run enabled MCP: the harness's MCP hook denies everything else
        // and validates the arguments against the tool's schema.
        return { decision: "allow", reason: "Read-only MCP tool, allow-listed in config/mcp.json." };
      }
      return { decision: "deny", reason: `Unknown tool "${call.name}".` };
    case "get_reference":
      // Sensitive references are escalated to "ask" by the harness's reference hook.
      return { decision: "allow", reason: "Re-reading an earlier tool output stored by the harness." };
    case "read_file":
      if (p && isSensitivePath(p)) return { decision: "ask", reason: `"${p}" may contain secrets.` };
      return { decision: "allow", reason: "Read-only access inside the workspace." };
    case "write_file":
    case "edit_file":
      if (p && isSensitivePath(p)) return { decision: "ask", reason: `"${p}" may contain secrets.` };
      if (p && SENSITIVE_WRITE_PATTERNS.some((re) => re.test(p))) {
        return { decision: "ask", reason: `"${p}" is build/CI/VCS configuration.` };
      }
      if (settings.writePolicy === "ask") return { decision: "ask", reason: "This run asks before every file change." };
      return { decision: "allow", reason: "Edit inside the disposable workspace copy." };
    case "replace_file":
      // Deliberate whole-file replacement: always the user's decision (targeted edits use edit_file).
      if (p && isSensitivePath(p)) return { decision: "ask", reason: `"${p}" may contain secrets.` };
      return {
        decision: "ask",
        reason: `Replaces the WHOLE of "${p ?? "?"}"${typeof call.args.reason === "string" && call.args.reason.trim() ? ` (agent's reason: ${call.args.reason.trim().slice(0, 300)})` : ""}. Ordinary changes use targeted edits, which don't ask.`,
      };
    case "run_command": {
      let argv: string[];
      try {
        argv = parseCommand(String(call.args.command ?? ""));
      } catch (err) {
        return { decision: "deny", reason: (err as Error).message };
      }
      if (isApprovedCommand(argv)) return { decision: "allow", reason: "Pre-approved build/test command." };
      return { decision: "ask", reason: `"${argv.join(" ")}" is not on the approved build/test command list.` };
    }
  }
}
