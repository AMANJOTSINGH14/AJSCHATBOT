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
  /**
   * Where the agent's commands run. "sandbox": a locked-down Docker container per command (no
   * network, Node only; the default). VS Code chats offer "computer" (this computer, your installed
   * tools; you approve EVERY command) and "docker" (one container per reply with network, so
   * packages can be installed; you approve every command outside the safe list).
   */
  commands?: "sandbox" | "computer" | "docker";
  /**
   * VS Code chats only, the user's switch: approve everything this chat would ask about, without asking
   * (the agent decides). Hard denials still apply. Never read from a request (sanitizeSettings drops it);
   * set by the token-protected editor routes and read fresh by the worker while it waits.
   */
  autoApprove?: boolean;
  /**
   * Milestone 24, VS Code chats only, like `commands`: a new project started from the website. Each
   * finished turn is saved into the chat's folder on this computer (never over a file changed there
   * since the turn started). Never read from a request; set by the link command and kept by follow-ups.
   */
  saveToFolder?: boolean;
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
    case "command_output":
      // Reads (or stops) a program this reply started after the user approved it.
      return { decision: "allow", reason: "Output of a program this reply started (or stopping it)." };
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
      const command = String(call.args.command ?? "").trim();
      // This computer / Docker (editor chats): a real shell, so the agent can install and chain
      // steps like in a terminal. The user approves the exact command line.
      if (settings.commands === "computer") {
        if (!command) return { decision: "deny", reason: "Empty command." };
        return { decision: "ask", reason: "Runs in a shell on this computer with your installed tools (starting in the turn's working copy). It can install software. Approve only if you trust this command." };
      }
      if (settings.commands === "docker") {
        if (!command) return { decision: "deny", reason: "Empty command." };
        let plain: string[] | undefined;
        try {
          plain = parseCommand(command);
        } catch {
          plain = undefined;
        }
        if (plain && isApprovedCommand(plain)) return { decision: "allow", reason: "Pre-approved build/test command." };
        return { decision: "ask", reason: "Runs in this reply's Docker container (network on, packages can be installed)." };
      }
      let argv: string[];
      try {
        argv = parseCommand(command);
      } catch (err) {
        return { decision: "deny", reason: (err as Error).message };
      }
      if (isApprovedCommand(argv)) return { decision: "allow", reason: "Pre-approved build/test command." };
      return { decision: "ask", reason: `"${argv.join(" ")}" is not on the approved build/test command list.` };
    }
  }
}
