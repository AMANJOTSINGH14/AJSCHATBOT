import type { ToolSpec } from "./types";

// Tool catalogue offered to the model. All paths are relative to the workspace root.

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: "list_files",
    description: "List files (recursively) under a directory of the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Directory relative to the workspace root. Use '.' for the root." } },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description: "Search file contents for a literal string. Returns matching lines as path:line: text.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Literal text to search for (case-sensitive)." },
        path: { type: "string", description: "Optional directory to limit the search. Defaults to '.'." },
      },
      required: ["query"],
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 text file from the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "File path relative to the workspace root." } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Create a new file (fails if it exists; then use edit_file).",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root." },
        content: { type: "string", description: "Full new file contents." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Patch a file by replacing one exact occurrence of old_text with new_text. old_text must appear exactly once.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to the workspace root." },
        old_text: { type: "string", description: "Exact existing text to replace (must be unique in the file)." },
        new_text: { type: "string", description: "Replacement text." },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "replace_file",
    description: "Replace a whole existing file. Needs the user's approval.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Existing file path." },
        content: { type: "string", description: "Full new contents." },
        reason: { type: "string", description: "Why edit_file is not enough." },
      },
      required: ["path", "content", "reason"],
    },
  },
  {
    name: "run_command",
    description:
      "Run a build or test command in an isolated sandbox (no network). Give the command as space-separated words, e.g. 'npm test'. No shell features (pipes, &&, redirects).",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "Command line, e.g. 'npm test' or 'node --test'." } },
      required: ["command"],
    },
  },
  {
    name: "get_reference",
    description:
      "Read the full text of an earlier tool output that was moved out of the conversation to save context (shown as 'Stored as reference ref_N').",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Reference id, e.g. 'ref_3'." } },
      required: ["id"],
    },
  },
];

/** Tools that change files in the workspace. */
export const MUTATING_TOOLS = new Set(["write_file", "edit_file", "replace_file"]);

/** True for every tool that writes a file (write_file, edit_file, replace_file). */
export function isFileWrite(name: string): boolean {
  return MUTATING_TOOLS.has(name);
}

/**
 * Offered only when the run's command runner is a real shell (this computer / the reply's Docker
 * container, VS Code chats): run_command can start a program that keeps running, and
 * command_output reads or stops it.
 */
export const BACKGROUND_PARAM = {
  type: "string" as const,
  description: "'true' for a program that keeps running (a web server, a watcher): returns after its first output and keeps it running. Omit otherwise.",
};

export const COMMAND_OUTPUT_TOOL: ToolSpec = {
  name: "command_output",
  description: "Output and state of a program started with run_command background 'true' (by its id, e.g. 'bg_1'); stop 'true' stops it (and what it started).",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "The background program's id, e.g. 'bg_1'." },
      stop: { type: "string", description: "'true' to stop it." },
    },
    required: ["id"],
  },
};

/** run_command with the background option (shell runners only). */
export function withBackground(spec: ToolSpec): ToolSpec {
  return { ...spec, parameters: { ...spec.parameters, properties: { ...spec.parameters.properties, background: BACKGROUND_PARAM } } };
}

export function findToolSpec(name: string): ToolSpec | undefined {
  // Argument checking accepts the background option everywhere; the executor refuses it when the
  // runner can't keep a program running (the locked sandbox).
  if (name === "run_command") return withBackground(TOOL_SPECS.find((t) => t.name === name)!);
  if (name === COMMAND_OUTPUT_TOOL.name) return COMMAND_OUTPUT_TOOL;
  return TOOL_SPECS.find((t) => t.name === name);
}
