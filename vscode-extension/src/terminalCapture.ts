import path from "node:path";
import * as vscode from "vscode";
import { cleanTerminalOutput, tailOf, type TerminalRun } from "./terminalText";

// Milestone 21: the last command run in a VS Code terminal, through VS Code's shell integration
// (VS Code 1.93+). Without shell integration (some shells) nothing is captured and there's no chip.

const MAX_RAW_CHARS = 200_000;

function inFolder(folder: string, file: string): boolean {
  const r = path.relative(folder, file);
  return !r || (!r.startsWith("..") && !path.isAbsolute(r));
}

export class TerminalCapture implements vscode.Disposable {
  /** The latest finished command in this folder (or with no known folder). */
  latest: TerminalRun | null = null;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly reading = new Map<vscode.TerminalShellExecution, { raw: string; done: Promise<void> }>();
  private readonly disposables: vscode.Disposable[] = [this.changed];

  constructor(private readonly folder: () => string | null) {
    // Both events exist from VS Code 1.93; guard anyway so an older host just has no terminal chip.
    if (typeof vscode.window.onDidStartTerminalShellExecution !== "function") return;
    this.disposables.push(
      vscode.window.onDidStartTerminalShellExecution((e) => this.started(e.execution)),
      vscode.window.onDidEndTerminalShellExecution((e) => void this.ended(e.execution, e.exitCode)),
    );
  }

  private started(execution: vscode.TerminalShellExecution): void {
    // read() must be called right away, or the start of the output is lost.
    const stream = execution.read();
    const entry = { raw: "", done: Promise.resolve() };
    entry.done = (async () => {
      try {
        for await (const chunk of stream) {
          entry.raw += chunk;
          if (entry.raw.length > MAX_RAW_CHARS) entry.raw = entry.raw.slice(-MAX_RAW_CHARS);
        }
      } catch {
        /* the terminal went away */
      }
    })();
    this.reading.set(execution, entry);
  }

  private async ended(execution: vscode.TerminalShellExecution, exitCode: number | undefined): Promise<void> {
    const entry = this.reading.get(execution);
    this.reading.delete(execution);
    if (entry) await Promise.race([entry.done, new Promise((r) => setTimeout(r, 1500))]);
    const folder = this.folder();
    const cwd = execution.cwd?.scheme === "file" ? execution.cwd.fsPath : undefined;
    if (folder && cwd && !inFolder(folder, cwd)) return; // another project's terminal
    const command = execution.commandLine.value.trim();
    if (!command) return;
    const { text, cut } = tailOf(cleanTerminalOutput(entry?.raw ?? ""));
    this.latest = { command, exitCode, output: text, cut, endedAt: Date.now(), cwd };
    this.changed.fire();
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.reading.clear();
  }
}
