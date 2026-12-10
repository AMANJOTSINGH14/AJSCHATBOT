import type { AppPaths } from "../config";
import type { Db } from "../store/db";
import { decideApproval, getApproval, requestCancel } from "../store/queue";
import { chatHistory, postMessage } from "../server/chat";
import { chatTurns, EditorError, setEditorAgent, startEditorChat } from "../server/editorService";
import { createProjectFolder, defaultProjectsDir, folderNamed, inProjectsFolder, offeredFolder, projectName } from "./folders";
import { writeUploadedFolder, type UploadSource } from "./uploads";

// Milestone 23: what the website may ask a linked computer to do. Each request is checked here
// again (the website checks too): only this computer's VS Code chats, only in "View and continue".
// Milestone 24: a new chat only in a folder this computer offers, and a new project only as a plain
// name inside its projects folder. The website never names a path that is used as is.
// Milestone 26: the same start for "This computer" in the local app, an uploaded folder, and a name
// that's already there: then the task runs in that folder (nothing is uploaded, made or overwritten).

export type LinkMode = "continue" | "view";

export interface LinkCommand {
  id: number;
  kind: "message" | "approval" | "stop" | "newChat" | "newProject" | "upload";
  payload: Record<string, unknown>;
}

const agent = (v: unknown) => (v === "auto" || v === "direct" || v === "team" ? v : undefined);
const model = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const commandsChoice = (v: unknown) => (v === "docker" || v === "computer" ? v : undefined);

/** Where commands of a chat started from the website run, when the request doesn't say: as in the folder's latest chat, else this computer (as VS Code's default). */
function commandsFor(db: Db, folder: string, wanted: unknown): "docker" | "computer" {
  const asked = commandsChoice(wanted);
  if (asked) return asked;
  const last = db.prepare(`SELECT settings FROM runs WHERE editor_folder = ? COLLATE NOCASE ORDER BY created_at DESC LIMIT 1`).get(folder) as { settings: string } | undefined;
  return last && (JSON.parse(last.settings) as { commands?: string }).commands === "docker" ? "docker" : "computer";
}

export interface CodeTaskResult extends Record<string, unknown> {
  chatId: string;
  runId: string;
  folder: string;
  /** A folder with that name was already on this computer: the task runs there; nothing was uploaded or made. */
  reused: boolean;
  /** A new folder was made in the projects folder (empty, or from the upload). */
  created: boolean;
  /** Each reply is saved into the folder (folders in the projects folder); else review and Apply in VS Code. */
  savesToFolder: boolean;
  uploaded?: { files: number; bytes: number };
}

/**
 * Start a Code task on this computer (a chat like one started in VS Code, so it shows there too).
 * - `folder`: one this computer offers (see folders.ts).
 * - `name`: a new folder in the projects folder; with `uploadId`, filled from the upload. If a folder
 *   with that name is already here, the task runs in it: nothing is uploaded, made or overwritten.
 *   `upload: true` without `uploadId`: the browser expected that folder here (it sent nothing).
 * Folders in the projects folder get each reply saved into them (never over your own edits); other
 * folders are worked on in a copy, and you apply the changes in VS Code.
 */
export async function startCodeTask(db: Db, paths: AppPaths, projectsDir: string, p: Record<string, unknown>, upload?: (id: string) => Promise<UploadSource>): Promise<CodeTaskResult> {
  const message = String(p.message ?? "").trim();
  if (!message) throw new EditorError("Write what the agent should do.", 400);
  if (message.length > 100_000) throw new EditorError("That message is too long.", 400);
  let folder: string;
  let reused = false;
  let created = false;
  let uploaded: CodeTaskResult["uploaded"];
  if (p.folder !== undefined && p.folder !== null && p.folder !== "") {
    folder = offeredFolder(db, projectsDir, p.folder).folder;
  } else {
    const name = projectName(p.name);
    const existing = folderNamed(db, projectsDir, name);
    if (existing) {
      folder = existing;
      reused = true;
    } else if (typeof p.uploadId === "string" && p.uploadId) {
      if (!upload) throw new EditorError("This computer can't take uploads here.", 400);
      const written = await writeUploadedFolder(projectsDir, name, await upload(p.uploadId));
      folder = written.folder;
      uploaded = { files: written.files, bytes: written.bytes };
      created = true;
    } else if (p.upload === true) {
      throw new EditorError(`“${name}” isn't on this computer any more, so nothing was started. Upload it again.`, 409);
    } else {
      folder = createProjectFolder(projectsDir, name);
      created = true;
    }
  }
  const savesToFolder = inProjectsFolder(projectsDir, folder);
  const r = startEditorChat(db, paths, {
    folder,
    message,
    modelId: model(p.modelId) ?? "auto",
    orchestration: agent(p.orchestration) ?? "auto",
    commands: created ? commandsChoice(p.commands) ?? "computer" : commandsFor(db, folder, p.commands),
    // Never "Approve: Auto" from the browser: every command outside the safe list waits for you.
    autoApprove: false,
    saveToFolder: savesToFolder,
  });
  return { chatId: r.runId, runId: r.runId, folder, reused, created, savesToFolder, ...(uploaded ? { uploaded } : {}) };
}

/** Run one relayed request on this computer. Throws with a message the website shows. */
export async function runLinkCommand(
  db: Db,
  paths: AppPaths,
  mode: LinkMode,
  cmd: LinkCommand,
  opts: { projectsDir?: string; upload?: (id: string) => Promise<UploadSource> } = {},
): Promise<Record<string, unknown>> {
  if (mode !== "continue") throw new EditorError("This computer is linked as View only: it doesn't take requests from the website.", 403);
  const p = cmd.payload ?? {};
  const projectsDir = opts.projectsDir ?? defaultProjectsDir();
  switch (cmd.kind) {
    case "message": {
      const { latest } = chatTurns(db, String(p.chatId ?? "")); // only VS Code chats
      const choice = agent(p.orchestration);
      if (choice) setEditorAgent(db, String(p.chatId), choice);
      const r = postMessage(db, paths, latest.id, p.message, model(p.modelId));
      return r.queued ? { queued: true, position: r.position } : { queued: false, runId: r.runId };
    }
    case "approval": {
      const chatId = String(p.chatId ?? "");
      chatTurns(db, chatId);
      const approval = getApproval(db, Number(p.approvalId));
      // The approval must belong to a message of THIS chat.
      if (!approval || chatHistory(db, approval.run_id)[0]?.id !== chatId) throw new EditorError("That approval isn't part of this chat.", 404);
      const decision = p.decision === "approved" || p.decision === "denied" ? p.decision : null;
      if (!decision) throw new EditorError("decision must be approved or denied", 400);
      if (!decideApproval(db, approval.id, decision)) throw new EditorError(`Already ${approval.status}.`, 409);
      return { decision };
    }
    case "stop": {
      const { latest } = chatTurns(db, String(p.chatId ?? ""));
      return { result: requestCancel(db, latest.id) };
    }
    case "newChat":
      // Only in a folder this computer offers (see folders.ts): the website never names a new path.
      if (typeof p.folder !== "string" || !p.folder.trim()) throw new EditorError("Choose a folder.", 400);
      return startCodeTask(db, paths, projectsDir, { ...p, name: undefined, uploadId: undefined });
    case "newProject":
      // A new folder in the projects folder, or the one already there with that name.
      return startCodeTask(db, paths, projectsDir, { ...p, folder: undefined, uploadId: undefined });
    case "upload":
      // An uploaded folder (fetched from the website now), or the one already there with that name.
      return startCodeTask(db, paths, projectsDir, { ...p, folder: undefined, upload: true }, opts.upload);
    default:
      throw new EditorError("Unknown request.", 400);
  }
}
