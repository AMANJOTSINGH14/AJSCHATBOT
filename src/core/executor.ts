import fs from "node:fs";
import path from "node:path";
import type { RunJournal } from "./journal";
import { ToolInputError, resolveInsideWorkspace } from "./paths";
import { isSensitivePath, parseCommand, type RunSettings } from "./policy";

/** Shortest time limit for a command run by a real-shell runner: installs take minutes. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;

function missingProgramHint(output: string, sandbox: Sandbox): string {
  const name = missingProgram(output);
  if (!name) return "";
  const how = sandbox.installHint?.(name);
  return (
    `--- note from Runback ---\n"${name}" is not installed here. ` +
    (how ? `${how} ` : "") +
    "Your next step: run that install command (the user gets an Approve button), then run your command again. " +
    "Do not stop here, do not switch to a different language or tool, and do not claim it ran. If the user denies the install, tell them what to install."
  );
}

function describeBackground(st: BackgroundStatus): string {
  const state = st.running
    ? `RUNNING in the background as ${st.id} (for ${Math.round(st.runningForMs / 1000)} s). Check it with command_output id '${st.id}'; it stops when your reply ends.`
    : `EXITED with code ${st.exitCode} (${st.id}).`;
  return [state, st.stdout ? `--- stdout ---\n${tail(st.stdout)}` : "", st.stderr ? `--- stderr ---\n${tail(st.stderr)}` : ""].filter(Boolean).join("\n");
}
import { findToolSpec, MUTATING_TOOLS } from "./tools";
import type { ToolCall, ToolResult } from "./types";
import { changedPaths, hashFile, sha256, snapshotHashes, walkFiles } from "./workspace";
import { SandboxUnavailableError, type Sandbox } from "../sandbox/docker";
import { missingProgram } from "./missingProgram";
export { missingProgram };
import type { BackgroundStatus } from "../sandbox/background";

// Executes ALREADY-PERMITTED tool calls. Permission decisions happen earlier,
// in the pre-tool hooks (see hooks.ts). File tools run in harness code against
// the workspace copy; run_command runs generated code in the Docker sandbox.

export interface ToolContext {
  workspaceRoot: string;
  sandbox: Sandbox;
  settings: RunSettings;
  journal: RunJournal;
  signal?: AbortSignal;
  /** Workspace-relative paths mounted read-only in the sandbox (pinned constraints). */
  readOnlyPaths?: string[];
  /** Full text of an earlier tool output moved out of the conversation (context manager). */
  getReference?: (id: string) => { output: string; name: string; target: string } | undefined;
  /** Read-only MCP tools for this run (Milestone 7), when enabled. */
  mcp?: { call(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; output: string }> };
  /**
   * The files as they were when this turn started. write_file may not overwrite a file that had
   * content there; a file the agent created itself in this turn may be rewritten. Without it, any
   * existing non-empty file is protected.
   */
  baselineRoot?: string;
}

export interface ToolOutcome {
  result: ToolResult;
  /** True when the result came from the journal instead of re-executing (crash recovery). */
  recovered?: boolean;
  /** Files a subprocess created/modified/deleted (run_command only). */
  changedFiles?: string[];
}

export type ToolExecutor = (call: ToolCall, ctx: ToolContext) => Promise<ToolOutcome>;

const MAX_OUTPUT_CHARS = 20_000;
const MAX_SEARCH_MATCHES = 200;
const MAX_READ_BYTES = 512 * 1024;

export { ToolInputError };

/** Thrown when a sandboxed command is killed because the run was cancelled or interrupted. */
export class CommandAborted extends Error {
  constructor() {
    super("Command aborted (run cancelled or worker shutting down).");
  }
}

/** Check a call's arguments against its tool spec. Returns the validated string args. */
export function validateArgs(call: ToolCall): Record<string, string> {
  const spec = findToolSpec(call.name);
  if (!spec) throw new ToolInputError(`Unknown tool "${call.name}".`);
  const args = call.args ?? {};
  if (typeof args !== "object" || Array.isArray(args)) throw new ToolInputError("Arguments must be an object.");
  const out: Record<string, string> = {};
  for (const key of Object.keys(args)) {
    if (!(key in spec.parameters.properties)) throw new ToolInputError(`Unexpected argument "${key}".`);
    if (typeof args[key] !== "string") throw new ToolInputError(`Argument "${key}" must be a string.`);
    out[key] = args[key] as string;
  }
  for (const key of spec.parameters.required) {
    if (!(key in out)) throw new ToolInputError(`Missing required argument "${key}".`);
  }
  return out;
}

export { resolveInsideWorkspace };

/** The default executor. */
export const executeTool: ToolExecutor = async (call, ctx) => {
  // Crash recovery: a call that already finished is never executed again.
  const record = ctx.journal.getTool(call.id);
  if (record?.status === "done" && record.result) return { result: record.result, recovered: true };

  try {
    if (call.name.startsWith("mcp__")) {
      if (!ctx.mcp) return { result: fail(call, "MCP is not enabled for this run.") };
      const r = await ctx.mcp.call(call.name, call.args ?? {});
      const result = { callId: call.id, name: call.name, ok: r.ok, output: truncate(r.output || "(no output)") };
      ctx.journal.finishTool(call.id, result);
      return { result };
    }
    const args = validateArgs(call);
    if (MUTATING_TOOLS.has(call.name)) return applyMutation(call, args, ctx);
    const outcome = await runReadOrCommand(call, args, ctx, record?.status === "started");
    ctx.journal.finishTool(call.id, outcome.result);
    return outcome;
  } catch (err) {
    if (err instanceof CommandAborted) throw err;
    const result = fail(call, err instanceof ToolInputError ? `Rejected: ${err.message}` : `Error: ${(err as Error).message}`);
    ctx.journal.finishTool(call.id, result);
    return { result };
  }
};

async function runReadOrCommand(
  call: ToolCall,
  args: Record<string, string>,
  ctx: ToolContext,
  rerunAfterCrash: boolean,
): Promise<ToolOutcome> {
  const root = ctx.workspaceRoot;
  switch (call.name) {
    case "list_files": {
      const dir = resolveInsideWorkspace(root, args.path);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { result: fail(call, `Not a directory: ${args.path}`) };
      const entries = walkFiles(dir).map((e) => (e.kind === "symlink" ? `${e.path} (symlink)` : e.path));
      return { result: ok(call, truncate(entries.length ? entries.join("\n") : "(empty directory)")) };
    }
    case "search_files": {
      const dir = resolveInsideWorkspace(root, args.path ?? ".");
      if (!args.query) return { result: fail(call, "Query must not be empty.") };
      const matches: string[] = [];
      let skipped = 0;
      for (const e of walkFiles(dir)) {
        if (e.kind !== "file") continue;
        const rel = path.relative(root, path.join(dir, e.path)).split(path.sep).join("/");
        if (isSensitivePath(rel)) {
          skipped++;
          continue;
        }
        const buf = fs.readFileSync(path.join(dir, e.path));
        if (buf.length > MAX_READ_BYTES || buf.includes(0)) continue;
        buf
          .toString("utf8")
          .split("\n")
          .forEach((line, i) => {
            if (matches.length < MAX_SEARCH_MATCHES && line.includes(args.query)) {
              matches.push(`${rel}:${i + 1}: ${line.slice(0, 300)}`);
            }
          });
      }
      const note = skipped ? `\n(${skipped} sensitive file(s) not searched; read them explicitly to request approval)` : "";
      return { result: ok(call, (matches.length ? matches.join("\n") : "No matches.") + note) };
    }
    case "read_file": {
      const file = resolveInsideWorkspace(root, args.path);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return { result: fail(call, `File not found: ${args.path}`) };
      const buf = fs.readFileSync(file);
      if (buf.includes(0)) return { result: fail(call, `Binary file not shown: ${args.path}`) };
      return { result: ok(call, truncate(buf.toString("utf8"))) };
    }
    case "get_reference": {
      const ref = ctx.getReference?.(args.id);
      if (!ref) return { result: fail(call, `No stored reference "${args.id}".`) };
      return { result: ok(call, truncate(`Stored output of ${ref.name} ${ref.target}:\n${ref.output}`)) };
    }
    case "command_output": {
      if (!ctx.sandbox.background) return { result: fail(call, "No background programs in this run.") };
      const st = await ctx.sandbox.background(args.id, args.stop === "true");
      if (!st) return { result: fail(call, `No background program "${args.id}".`) };
      return { result: ok(call, describeBackground(st)) };
    }
    case "run_command": {
      if (args.background === "true") {
        if (!ctx.sandbox.startBackground) return { result: fail(call, "Background programs are not available here: run commands that finish.") };
        let st;
        try {
          st = await ctx.sandbox.startBackground(String(args.command ?? "").trim(), {
            workspace: root,
            timeoutMs: INSTALL_TIMEOUT_MS,
            network: ctx.settings.network,
            signal: ctx.signal,
            readOnlyPaths: ctx.readOnlyPaths,
          });
        } catch (err) {
          if (err instanceof SandboxUnavailableError) return { result: fail(call, `Sandbox unavailable, command NOT executed: ${err.message}`) };
          return { result: fail(call, (err as Error).message) };
        }
        if (ctx.signal?.aborted) throw new CommandAborted();
        const started = st.running || st.exitCode === 0;
        return { result: { callId: call.id, name: call.name, ok: started, output: `$ ${st.command}   (${ctx.sandbox.where?.(ctx.settings.network) ?? "sandbox"}, background)\n${describeBackground(st)}` } };
      }
      // A runner with a real shell (this computer / the reply's Docker container) gets the whole
      // command line; the locked sandbox gets plain words only.
      const shell = ctx.sandbox.runShell ? String(args.command ?? "").trim() : undefined;
      const argv = shell === undefined ? parseCommand(args.command) : undefined;
      // Installs take minutes: shell runners get at least INSTALL_TIMEOUT_MS (Stop still works).
      const timeoutMs = shell === undefined ? ctx.settings.commandTimeoutMs : Math.max(ctx.settings.commandTimeoutMs, INSTALL_TIMEOUT_MS);
      ctx.journal.startTool(call.id);
      const before = snapshotHashes(root);
      let res;
      try {
        const runOpts = {
          workspace: root,
          timeoutMs,
          network: ctx.settings.network,
          signal: ctx.signal,
          readOnlyPaths: ctx.readOnlyPaths,
        };
        res = shell !== undefined ? await ctx.sandbox.runShell!(shell, runOpts) : await ctx.sandbox.runCommand(argv!, runOpts);
      } catch (err) {
        if (err instanceof SandboxUnavailableError) {
          return {
            result: fail(call, `Sandbox unavailable, command NOT executed: ${err.message}`),
          };
        }
        throw err;
      }
      // Killed by cancel/shutdown: don't journal it as done, so a resumed run re-runs it.
      if (res.cancelled) throw new CommandAborted();
      const changedFiles = changedPaths(before, snapshotHashes(root));
      const status = res.timedOut
        ? `TIMED OUT after ${timeoutMs} ms`
        : res.cancelled
          ? "CANCELLED"
          : `exit code ${res.exitCode}`;
      const output = [
        `$ ${shell ?? argv!.join(" ")}   (${ctx.sandbox.where?.(ctx.settings.network) ?? `sandbox: network ${ctx.settings.network ? "on" : "off"}`})`,
        rerunAfterCrash ? "(re-run after worker restart)" : "",
        status,
        res.stdout ? `--- stdout ---\n${tail(res.stdout)}` : "",
        res.stderr ? `--- stderr ---\n${tail(res.stderr)}` : "",
        changedFiles.length ? `--- files changed by the command ---\n${changedFiles.join("\n")}` : "",
        // A program that isn't installed: say so plainly, with how to install it here (real models
        // otherwise tend to give up or quietly switch to another language).
        shell !== undefined && res.exitCode !== 0 ? missingProgramHint(res.stdout + "\n" + res.stderr, ctx.sandbox) : "",
      ]
        .filter(Boolean)
        .join("\n");
      const passed = res.exitCode === 0 && !res.timedOut && !res.cancelled;
      return { result: { callId: call.id, name: call.name, ok: passed, output }, changedFiles };
    }
    default:
      return { result: fail(call, `Tool "${call.name}" has no executor.`) };
  }
}

/**
 * write_file on an existing file is refused (recoverable: the agent re-reads it and uses edit_file),
 * because a whole-file write silently drops whatever the agent didn't reproduce. Allowed: new files,
 * empty files, and files the agent itself created earlier in this turn.
 */
function existingContentError(file: string, rel: string, ctx: ToolContext): string | undefined {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile() || fs.statSync(file).size === 0) return undefined;
  if (ctx.baselineRoot) {
    let original: string;
    try {
      original = resolveInsideWorkspace(ctx.baselineRoot, rel);
    } catch {
      return undefined;
    }
    if (!fs.existsSync(original)) return undefined; // created by the agent in this turn
  }
  return (
    `${rel} already exists, so write_file did not change it (write_file only creates new files). ` +
    `Read it with read_file, then change only what the task needs with edit_file (exact, unique old_text). ` +
    `Only if the whole file really must be replaced, use replace_file with a reason: the user is asked to approve it.`
  );
}

/** write_file / edit_file / replace_file, made idempotent across crashes with pre/post hashes. */
function applyMutation(call: ToolCall, args: Record<string, string>, ctx: ToolContext): ToolOutcome {
  const file = resolveInsideWorkspace(ctx.workspaceRoot, args.path);
  const record = ctx.journal.getTool(call.id);
  const current = hashFile(file);

  if (record?.status === "started" && record.intent) {
    if (current === record.intent.postHash) {
      const result = ok(call, `Change to ${args.path} was already applied before a restart; not applied again.`);
      ctx.journal.finishTool(call.id, result);
      return { result, recovered: true };
    }
    if (current !== record.intent.preHash) {
      const result = fail(call, `Conflict: ${args.path} changed unexpectedly during a restart; edit not applied.`);
      ctx.journal.finishTool(call.id, result);
      return { result };
    }
  }

  let next: string;
  if (call.name === "write_file") {
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) throw new ToolInputError(`${args.path} is a directory.`);
    const refused = existingContentError(file, args.path, ctx);
    if (refused) throw new ToolInputError(refused);
    next = args.content;
  } else if (call.name === "replace_file") {
    // Only reached after the user approved this whole-file replacement (policy: always "ask").
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ToolInputError(`File not found: ${args.path}. Use write_file to create a new file.`);
    next = args.content;
  } else {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ToolInputError(`File not found: ${args.path}`);
    const text = fs.readFileSync(file, "utf8");
    if (!args.old_text) throw new ToolInputError("old_text must not be empty.");
    const count = text.split(args.old_text).length - 1;
    if (count === 0) throw new ToolInputError(`old_text not found in ${args.path}.`);
    if (count > 1) throw new ToolInputError(`old_text appears ${count} times in ${args.path}; include more context.`);
    next = text.replace(args.old_text, () => args.new_text);
  }

  ctx.journal.startTool(call.id, { path: args.path, preHash: current, postHash: sha256(Buffer.from(next, "utf8")) });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next, "utf8");
  const verb = call.name === "write_file" ? `Wrote ${Buffer.byteLength(next)} bytes to` : call.name === "replace_file" ? `Replaced the whole file (${Buffer.byteLength(next)} bytes):` : "Patched";
  const result = ok(call, `${verb} ${args.path}`);
  ctx.journal.finishTool(call.id, result);
  return { result };
}

function truncate(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated]` : text;
}
function tail(text: string, max = 8000): string {
  return text.length > max ? `…[earlier output truncated]\n${text.slice(-max)}` : text;
}
function ok(call: ToolCall, output: string): ToolResult {
  return { callId: call.id, name: call.name, ok: true, output };
}
function fail(call: ToolCall, output: string): ToolResult {
  return { callId: call.id, name: call.name, ok: false, output };
}
