import * as vscode from "vscode";
import { contentKey, textKey } from "../../src/core/contentKey";
import { isUtf8, plan, smallestEdit, type FileFacts } from "./applyRules";
import type { ChangeFile, EngineClient } from "./engine";

// Milestone 17: Apply, exactly as specified.
//   1. Every modified text file whose current text (open editor incl. unsaved edits, else disk) still
//      equals the turn's starting version goes into ONE text-only WorkspaceEdit. VS Code applies a
//      text-only edit all-or-nothing; if it fails, nothing changed and Apply stops.
//   2. New files are created one by one (separate edits), never over an existing file.
//   3. Deleted files are deleted one by one, only if unchanged and not open with unsaved edits.
//   4. Binary / non-UTF-8 files are never applied. Conflicts are left untouched. Nothing is merged.
// Files that had no unsaved edits before Apply are saved after it (so the disk holds what you see);
// files you had unsaved edits in stay unsaved.

export interface ApplyResult {
  at: string;
  applied: string[];
  created: string[];
  deleted: string[];
  already: string[];
  conflicts: Array<{ path: string; reason: string }>;
  notApplied: Array<{ path: string; reason: string }>;
  failed: Array<{ path: string; reason: string }>;
}

export const fileUri = (folder: vscode.Uri, rel: string) => vscode.Uri.joinPath(folder, ...rel.split("/"));

export function openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === uri.toString());
}

/** Your version of a file now: the open editor's text (unsaved edits included) or the file on disk. */
export async function currentVersion(uri: vscode.Uri): Promise<{ key: string | null; dirty: boolean; text?: string }> {
  const doc = openDocument(uri);
  if (doc) return { key: textKey(doc.getText()), dirty: doc.isDirty, text: doc.getText() };
  try {
    return { key: contentKey(await vscode.workspace.fs.readFile(uri)), dirty: false };
  } catch {
    return { key: null, dirty: false };
  }
}

export async function factsFor(client: EngineClient, runId: string, folder: vscode.Uri, files: ChangeFile[]): Promise<{ facts: FileFacts[]; agentBytes: Map<string, Uint8Array> }> {
  const agentBytes = new Map<string, Uint8Array>();
  const facts: FileFacts[] = [];
  for (const f of files) {
    const cur = await currentVersion(fileUri(folder, f.path));
    let agentIsUtf8 = true;
    if (f.agentKey !== null && !f.binary) {
      const bytes = await client.bytes(`/api/editor/runs/${runId}/file?side=agent&path=${encodeURIComponent(f.path)}`);
      agentBytes.set(f.path, bytes);
      agentIsUtf8 = isUtf8(bytes);
    }
    facts.push({ path: f.path, change: f.change, binary: f.binary, baseKey: f.baseKey, agentKey: f.agentKey, currentKey: cur.key, dirty: cur.dirty, agentIsUtf8 });
  }
  return { facts, agentBytes };
}

export async function applyChanges(client: EngineClient, runId: string, folder: vscode.Uri, files: ChangeFile[]): Promise<ApplyResult> {
  const result: ApplyResult = { at: new Date().toISOString(), applied: [], created: [], deleted: [], already: [], conflicts: [], notApplied: [], failed: [] };
  const { facts, agentBytes } = await factsFor(client, runId, folder, files);
  const p = plan(facts);
  result.already.push(...p.already);
  result.conflicts.push(...p.conflicts.map((c) => ({ path: c.path, reason: "reason" in c.decision ? c.decision.reason : "" })));
  result.notApplied.push(...p.notApplied.map((c) => ({ path: c.path, reason: "reason" in c.decision ? c.decision.reason : "" })));
  const byPath = new Map(facts.map((f) => [f.path, f]));

  // 1. Text files: one all-or-nothing edit.
  if (p.textEdits.length) {
    const edit = new vscode.WorkspaceEdit();
    const toSave: vscode.TextDocument[] = [];
    const included: string[] = [];
    for (const rel of p.textEdits) {
      const uri = fileUri(folder, rel);
      const doc = await vscode.workspace.openTextDocument(uri);
      // Re-check right before editing: you may have typed since the plan was made.
      if (textKey(doc.getText()) !== byPath.get(rel)!.baseKey) {
        result.conflicts.push({ path: rel, reason: "You changed this file while Apply was starting." });
        continue;
      }
      if (!doc.isDirty) toSave.push(doc);
      const e = smallestEdit(doc.getText(), new TextDecoder("utf-8").decode(agentBytes.get(rel)!), doc.eol === vscode.EndOfLine.CRLF ? "crlf" : "lf");
      if (e) edit.replace(uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text);
      included.push(rel);
    }
    if (included.length) {
      const ok = await vscode.workspace.applyEdit(edit);
      if (!ok) {
        for (const rel of included) result.failed.push({ path: rel, reason: "VS Code rejected the edit; nothing was changed." });
        return result; // all-or-nothing: stop here
      }
      result.applied.push(...included);
      for (const doc of toSave) await doc.save();
    }
  }

  // 2. New files, each on its own.
  for (const rel of p.creates) {
    const e = new vscode.WorkspaceEdit();
    e.createFile(fileUri(folder, rel), { overwrite: false, ignoreIfExists: false, contents: agentBytes.get(rel) ?? new Uint8Array() });
    if (await vscode.workspace.applyEdit(e)) result.created.push(rel);
    else result.failed.push({ path: rel, reason: "Couldn't create the file (it may exist now)." });
  }

  // 3. Deleted files, each on its own.
  for (const rel of p.deletes) {
    const e = new vscode.WorkspaceEdit();
    e.deleteFile(fileUri(folder, rel), { ignoreIfNotExists: false });
    if (await vscode.workspace.applyEdit(e)) result.deleted.push(rel);
    else result.failed.push({ path: rel, reason: "Couldn't delete the file." });
  }
  return result;
}

