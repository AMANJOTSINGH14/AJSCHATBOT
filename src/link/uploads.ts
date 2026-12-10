import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EditorError } from "../server/editorService";
import { projectName } from "./folders";

// Milestone 26: "Upload folder…" in Code. The browser reads the folder (a phone may pick files or a
// .zip, which the browser unpacks) and sends it in parts. node_modules, .git and .env files are never
// sent. The local app keeps the parts in its data folder; the website keeps them only until the PC
// that runs the task has fetched them, then deletes them. The PC writes the folder into its projects
// folder. A big repository isn't uploaded at all: open it in VS Code on that PC, then pick it in the list.

export const UPLOAD_LIMITS = {
  /** Total size of the files sent (after skipping node_modules, .git and .env files). */
  bytes: 50 * 1024 * 1024,
  files: 5_000,
  /** One request carries at most this much (the browser makes several). */
  partBytes: 6 * 1024 * 1024,
};
/** Folders that are never uploaded, at any depth. */
export const SKIPPED_UPLOAD_DIRS = ["node_modules", ".git"];
/** An upload that isn't fetched within this time is deleted. */
export const UPLOAD_TTL_MS = 60 * 60_000;

export const tooBig = (name: string) =>
  `“${name}” is too big to upload here (the limit is 50 MB and 5,000 files, without node_modules, .git and .env files). Open it in VS Code on your PC, then pick it in the folder list.`;

export interface UploadFile {
  /** "src/app.js": relative, with forward slashes. */
  path: string;
  /** The file's bytes, base64. */
  data: string;
}

export interface UploadMeta {
  id: string;
  /** Who may add to it and use it ("local", or "<account>:<computer>" on the website). */
  owner: string;
  name: string;
  files: number;
  bytes: number;
  parts: number;
  created: number;
}

/** A plain relative path inside the uploaded folder, or a 400. */
export function uploadPath(raw: unknown): string {
  const p = typeof raw === "string" ? raw.replace(/\\/g, "/") : "";
  const parts = p.split("/").filter((s) => s !== "" && s !== ".");
  const bad = () => new EditorError(`Can't upload “${String(raw).slice(0, 200)}”: not a plain file path inside the folder.`, 400);
  if (!parts.length || p.startsWith("/") || /^[a-z]:/i.test(p) || parts.length > 64) throw bad();
  for (const s of parts) {
    if (s === ".." || s.length > 255 || /[\u0000-\u001f:*?"<>|]/.test(s) || /[. ]$/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) throw bad();
  }
  return parts.join("/");
}

/** Not uploaded: anything in node_modules or .git, and .env files (secrets stay on your device). */
export function skippedUpload(rel: string): boolean {
  const parts = rel.split("/");
  const file = parts[parts.length - 1].toLowerCase();
  return parts.slice(0, -1).some((s) => SKIPPED_UPLOAD_DIRS.includes(s.toLowerCase())) || file === ".env" || file.startsWith(".env.");
}

const ID = /^[0-9a-f]{24}$/;

/** Uploads waiting for a PC: one folder each (meta.json + part-N.json), deleted when used or after an hour. */
export class UploadStore {
  constructor(private readonly dir: string, private readonly ttlMs = UPLOAD_TTL_MS) {}

  create(owner: string, rawName: unknown): UploadMeta {
    const name = projectName(rawName);
    this.sweep();
    const id = randomBytes(12).toString("hex");
    fs.mkdirSync(path.join(this.dir, id), { recursive: true });
    const meta: UploadMeta = { id, owner, name, files: 0, bytes: 0, parts: 0, created: Date.now() };
    this.write(meta);
    return meta;
  }

  get(id: unknown, owner?: string): UploadMeta | null {
    if (typeof id !== "string" || !ID.test(id)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(this.dir, id, "meta.json"), "utf8")) as UploadMeta;
      if (owner !== undefined && meta.owner !== owner) return null;
      if (Date.now() - meta.created > this.ttlMs) {
        this.remove(id);
        return null;
      }
      return meta;
    } catch {
      return null;
    }
  }

  /** Add a batch of files. Over the limits, the whole upload is deleted and refused (413). */
  add(id: unknown, owner: string, raw: unknown): UploadMeta {
    const meta = this.get(id, owner);
    if (!meta) throw new EditorError("That upload isn't here (it expired or was used). Choose the folder again.", 404);
    if (!Array.isArray(raw)) throw new EditorError("Send the files as a list.", 400);
    const files: UploadFile[] = [];
    let bytes = 0;
    for (const f of raw as Array<{ path?: unknown; data?: unknown }>) {
      const rel = uploadPath(f?.path);
      if (skippedUpload(rel)) continue;
      if (typeof f.data !== "string") throw new EditorError(`No content for ${rel}.`, 400);
      bytes += Buffer.byteLength(f.data, "base64");
      files.push({ path: rel, data: f.data });
    }
    if (meta.files + files.length > UPLOAD_LIMITS.files || meta.bytes + bytes > UPLOAD_LIMITS.bytes) {
      this.remove(meta.id);
      throw new EditorError(tooBig(meta.name), 413);
    }
    fs.writeFileSync(path.join(this.dir, meta.id, `part-${meta.parts}.json`), JSON.stringify(files));
    const next = { ...meta, files: meta.files + files.length, bytes: meta.bytes + bytes, parts: meta.parts + 1 };
    this.write(next);
    return next;
  }

  part(id: string, n: number): UploadFile[] {
    const meta = this.get(id);
    if (!meta || !Number.isInteger(n) || n < 0 || n >= meta.parts) throw new EditorError("No such part of that upload.", 404);
    return JSON.parse(fs.readFileSync(path.join(this.dir, meta.id, `part-${n}.json`), "utf8")) as UploadFile[];
  }

  remove(id: unknown): void {
    if (typeof id === "string" && ID.test(id)) fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
  }

  /** Uploads waiting whose owner starts with this (one account's, on the website). */
  count(ownerPrefix: string): number {
    let n = 0;
    try {
      for (const id of fs.readdirSync(this.dir)) if (this.get(id)?.owner.startsWith(ownerPrefix)) n++;
    } catch {
      /* none yet */
    }
    return n;
  }

  /** Delete uploads older than the time limit. */
  sweep(now = Date.now()): void {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (!ID.test(n)) continue;
      let created = 0;
      try {
        created = (JSON.parse(fs.readFileSync(path.join(this.dir, n, "meta.json"), "utf8")) as UploadMeta).created;
      } catch {
        /* unreadable: treat as old */
      }
      if (now - created > this.ttlMs) this.remove(n);
    }
  }

  private write(meta: UploadMeta): void {
    fs.writeFileSync(path.join(this.dir, meta.id, "meta.json"), JSON.stringify(meta));
  }
}

/** Where an upload's parts come from: this computer's own store, or the website. */
export interface UploadSource {
  parts: number;
  read: (n: number) => Promise<UploadFile[]> | UploadFile[];
}

/**
 * Write an uploaded folder as <projectsDir>/<name>. It's written under a hidden temporary name and
 * renamed when complete, so a failure never leaves half a folder. The caller has checked that no
 * folder of that name exists (then it uses that one instead, and nothing is written).
 */
export async function writeUploadedFolder(projectsDir: string, rawName: unknown, source: UploadSource): Promise<{ folder: string; files: number; bytes: number }> {
  const name = projectName(rawName);
  fs.mkdirSync(projectsDir, { recursive: true });
  const target = path.join(projectsDir, name);
  if (fs.existsSync(target)) throw new EditorError(`“${name}” already exists in the projects folder: nothing was uploaded into it.`, 409);
  const tmp = path.join(projectsDir, `.runback-upload-${randomBytes(6).toString("hex")}`);
  fs.mkdirSync(tmp);
  try {
    let files = 0;
    let bytes = 0;
    for (let n = 0; n < source.parts; n++) {
      for (const f of await source.read(n)) {
        const rel = uploadPath(f.path);
        if (skippedUpload(rel)) continue;
        const buf = Buffer.from(String(f.data ?? ""), "base64");
        files++;
        bytes += buf.length;
        if (files > UPLOAD_LIMITS.files || bytes > UPLOAD_LIMITS.bytes) throw new EditorError(tooBig(name), 413);
        const file = path.join(tmp, ...rel.split("/"));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, buf);
      }
    }
    if (fs.existsSync(target)) throw new EditorError(`“${name}” appeared in the projects folder meanwhile: nothing was uploaded into it.`, 409);
    fs.renameSync(tmp, target);
    return { folder: fs.realpathSync.native(target), files, bytes };
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}
