// Milestone 21: what a terminal command printed, made fit for a message. Pure (unit-tested without
// VS Code): escape codes removed, progress-bar rewrites collapsed, cut to the end.

export interface TerminalRun {
  /** The command line as VS Code's shell integration reported it. */
  command: string;
  /** undefined: the shell didn't report one. */
  exitCode: number | undefined;
  /** Cleaned output (see cleanTerminalOutput), at most MAX_TERMINAL_CHARS. */
  output: string;
  /** Characters cut from the start. */
  cut: number;
  endedAt: number;
  cwd?: string;
}

export const MAX_TERMINAL_CHARS = 4000;
/** A failed command this recent is attached by default. */
export const RECENT_FAILURE_MS = 10 * 60_000;

/** Remove ANSI/VT escape sequences (colours, cursor moves, titles, shell-integration marks). */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC … BEL / ST (titles, shell integration)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") // CSI (colours, cursor)
    .replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, "") // DCS / SOS / PM / APC
    .replace(/\x1b[@-Z\\-_]/g, "") // other two-character sequences
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, ""); // stray control characters (keeps \t \n \r)
}

/** Escape codes out; a line rewritten with \r (progress bars) keeps only its last version; CRLF → LF. */
export function cleanTerminalOutput(raw: string): string {
  return stripAnsi(raw)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      return parts.filter((p) => p.length > 0).pop() ?? "";
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The end of the text, at most `max` characters, starting at a line when possible. */
export function tailOf(text: string, max = MAX_TERMINAL_CHARS): { text: string; cut: number } {
  if (text.length <= max) return { text, cut: 0 };
  let start = text.length - max;
  const nl = text.indexOf("\n", start);
  if (nl >= 0 && nl - start < 200) start = nl + 1;
  return { text: text.slice(start), cut: start };
}

export function terminalChipLabel(run: TerminalRun): string {
  const cmd = run.command.length > 40 ? `${run.command.slice(0, 37)}…` : run.command;
  return `Terminal: ${cmd}${run.exitCode === undefined ? "" : ` (exit ${run.exitCode})`}`;
}

export function terminalChipText(run: TerminalRun): string {
  const status = run.exitCode === undefined ? "exit code unknown" : `exit code ${run.exitCode}`;
  return [
    `Last terminal command: \`${run.command}\` (${status}).`,
    `Its output${run.cut ? ` (the last ${run.output.length} characters; ${run.cut} cut from the start)` : ""}:`,
    "```",
    run.output || "(no output)",
    "```",
  ].join("\n");
}

/** Attached by default only when the command failed in the last 10 minutes. */
export function terminalChipDefault(run: TerminalRun, now = Date.now()): boolean {
  return run.exitCode !== undefined && run.exitCode !== 0 && now - run.endedAt <= RECENT_FAILURE_MS;
}
