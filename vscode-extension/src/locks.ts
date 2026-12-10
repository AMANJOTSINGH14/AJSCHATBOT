import path from "node:path";
import * as vscode from "vscode";
import type { ChatRule, FolderLock } from "./engine";

// Milestone 20: locks you can see. Files and folders locked for the agent (the folder's locks) and
// paths the open chat's own rules protect ("Do not edit legacy/.") get a lock badge and a greyed
// name in the Explorer, and a banner at the top of the editor. The engine enforces them; this only
// shows them.

export interface LockHit {
  kind: "lock" | "rule";
  /** The lock's or the rule's path ("legacy/" covers everything under it). */
  path: string;
  /** The rule's wording (rules only). */
  text: string;
  ruleId?: string;
}

/** Same rule as the engine: a folder path ("dir/") covers everything under it; case is ignored. */
export function covers(rulePath: string, rel: string): boolean {
  const r = rulePath.toLowerCase();
  const p = rel.toLowerCase();
  return r.endsWith("/") ? p === r.slice(0, -1) || p.startsWith(r) : p === r;
}

export class LockView implements vscode.FileDecorationProvider, vscode.CodeLensProvider {
  private folder: vscode.Uri | null = null;
  private locks: FolderLock[] = [];
  private rules: ChatRule[] = [];
  private signature = "";
  private readonly decorations = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  private readonly lenses = new vscode.EventEmitter<void>();
  readonly onDidChangeFileDecorations = this.decorations.event;
  readonly onDidChangeCodeLenses = this.lenses.event;

  /** New locks or rules: redraw only when something really changed. */
  update(folder: vscode.Uri | null, locks: FolderLock[], rules: ChatRule[]): void {
    const enforced = rules.filter((r) => r.kind === "no_write" && r.paths.length);
    const sig = JSON.stringify([folder?.toString() ?? null, locks.map((l) => l.path), enforced.map((r) => [r.id, r.text, r.paths])]);
    if (sig === this.signature) return;
    this.signature = sig;
    this.folder = folder;
    this.locks = locks;
    this.rules = enforced;
    this.decorations.fire(undefined);
    this.lenses.fire();
  }

  /** The file's path relative to the folder ("/" separators), or null outside it. */
  relOf(uri: vscode.Uri): string | null {
    if (!this.folder || uri.scheme !== "file") return null;
    const rel = path.relative(this.folder.fsPath, uri.fsPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
  }

  /** What protects this file or folder, if anything (a lock wins over a rule). */
  hit(uri: vscode.Uri): LockHit | null {
    const rel = this.relOf(uri);
    if (rel === null) return null;
    const lock = this.locks.find((l) => covers(l.path, rel));
    if (lock) return { kind: "lock", path: lock.path, text: "" };
    for (const r of this.rules) {
      const p = r.paths.find((x) => covers(x, rel));
      if (p) return { kind: "rule", path: p, text: r.text, ruleId: r.id };
    }
    return null;
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const h = this.hit(uri);
    if (!h) return undefined;
    const tooltip = h.kind === "lock" ? `Locked for the Runback agent (${h.path}): it can't change this.` : `Protected by this chat's rule ${h.ruleId}: "${h.text}"`;
    return new vscode.FileDecoration("🔒", tooltip, new vscode.ThemeColor("disabledForeground"));
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const h = this.hit(doc.uri);
    if (!h) return [];
    const top = new vscode.Range(0, 0, 0, 0);
    if (h.kind === "rule") {
      return [new vscode.CodeLens(top, { title: `$(lock) Protected by this chat's rule ${h.ruleId}: "${h.text}" The Runback agent can't change this file.`, command: "runback.focus" })];
    }
    const where = h.path.endsWith("/") ? ` (the folder ${h.path} is locked)` : "";
    return [
      new vscode.CodeLens(top, { title: `$(lock) Locked for the Runback agent${where}: it can't change this file. You can.`, command: "runback.focus" }),
      new vscode.CodeLens(top, { title: "Unlock", command: "runback.unlock", arguments: [h.path] }),
    ];
  }

  dispose(): void {
    this.decorations.dispose();
    this.lenses.dispose();
  }
}
