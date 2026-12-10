import path from "node:path";
import * as vscode from "vscode";
import { quickFixTitle, type ProblemFacts } from "./quickFixText";

// Milestone 21: "Fix with Runback" in VS Code's Quick Fix menu (the lightbulb, Ctrl+.) for an error or
// warning in a file of the folder. The action only starts a chat; nothing changes until you Apply.

export const FIX_COMMAND = "runback.fixProblem";

function relIn(folder: string, file: string): string | null {
  const r = path.relative(folder, file);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) return null;
  return r.split(path.sep).join("/");
}

/** What the message needs to know about one diagnostic in one document, or null when it isn't eligible. */
export function problemFacts(folder: string | null, doc: vscode.TextDocument, d: vscode.Diagnostic): ProblemFacts | null {
  if (!folder || doc.uri.scheme !== "file") return null;
  if (d.severity !== vscode.DiagnosticSeverity.Error && d.severity !== vscode.DiagnosticSeverity.Warning) return null;
  const rel = relIn(folder, doc.uri.fsPath);
  if (!rel) return null;
  const code = typeof d.code === "object" && d.code ? String(d.code.value) : d.code === undefined ? undefined : String(d.code);
  return {
    rel,
    line: d.range.start.line + 1,
    severity: d.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning",
    message: d.message,
    source: d.source || undefined,
    code,
    text: doc.getText(),
  };
}

export class RunbackQuickFix implements vscode.CodeActionProvider {
  static readonly kinds = [vscode.CodeActionKind.QuickFix];

  constructor(private readonly folder: () => string | null) {}

  provideCodeActions(doc: vscode.TextDocument, _range: vscode.Range | vscode.Selection, context: vscode.CodeActionContext): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const d of context.diagnostics) {
      if (!problemFacts(this.folder(), doc, d)) continue;
      const action = new vscode.CodeAction(quickFixTitle(d.message), vscode.CodeActionKind.QuickFix);
      action.diagnostics = [d];
      action.command = { command: FIX_COMMAND, title: "Fix with Runback", arguments: [doc.uri, d] };
      actions.push(action);
    }
    return actions;
  }
}
