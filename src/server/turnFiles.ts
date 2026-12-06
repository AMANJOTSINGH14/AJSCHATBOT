import fs from "node:fs";
import path from "node:path";
import { hashFile, walkFiles } from "../core/workspace";

// What a browser needs to save a turn's result into a folder on the person's OWN computer
// (hosted Empty-folder projects), and a zip of the whole project for browsers that can't.

export interface TurnFile {
  path: string;
  change: "added" | "modified" | "deleted";
  /** sha256 of the version this turn started from (null = the file was new). */
  baseSha256: string | null;
  /** sha256 of the turn's version (null = deleted). */
  sha256: string | null;
  /** The turn's version, base64 (added / modified only). */
  data?: string;
  size: number;
}

/** Above this, the browser is told to use the zip instead. */
export const MAX_TURN_FILES_BYTES = 25 * 1024 * 1024;

export function turnFiles(baseline: string, workspace: string): { files: TurnFile[]; tooLarge: boolean } {
  const before = new Map(walkFiles(baseline).filter((e) => e.kind === "file").map((e) => [e.path, hashFile(path.join(baseline, ...e.path.split("/")))]));
  const after = new Map(walkFiles(workspace).filter((e) => e.kind === "file").map((e) => [e.path, hashFile(path.join(workspace, ...e.path.split("/")))]));
  const files: TurnFile[] = [];
  let bytes = 0;
  for (const p of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const b = before.get(p) ?? null;
    const a = after.get(p) ?? null;
    if (a === b) continue;
    if (a === null) {
      files.push({ path: p, change: "deleted", baseSha256: b, sha256: null, size: 0 });
      continue;
    }
    const data = fs.readFileSync(path.join(workspace, ...p.split("/")));
    bytes += data.length;
    files.push({ path: p, change: b === null ? "added" : "modified", baseSha256: b, sha256: a, data: data.toString("base64"), size: data.length });
  }
  if (bytes > MAX_TURN_FILES_BYTES) return { files: files.map(({ data: _d, ...f }) => f), tooLarge: true };
  return { files, tooLarge: false };
}

// ---- A minimal ZIP writer (stored, no compression): no dependency, readable by every OS. ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Every file of a folder as one .zip (symlinks skipped). */
export function zipFolder(dir: string, rootName: string): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const entries = walkFiles(dir).filter((e) => e.kind === "file");
  for (const e of entries) {
    const data = fs.readFileSync(path.join(dir, ...e.path.split("/")));
    const name = Buffer.from(`${rootName}/${e.path}`, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/**
 * Replace a project folder's contents with files sent by the person's browser (the current state of
 * the folder on THEIR computer), so the next turn starts from their own edits. Paths are checked;
 * nothing can be written outside `dir`.
 */
export function replaceFolderContents(dir: string, files: unknown): { files: number; bytes: number } {
  if (!Array.isArray(files) || files.length > 5000) throw new Error("Send at most 5,000 files.");
  const clean: Array<{ rel: string; data: Buffer }> = [];
  let bytes = 0;
  for (const f of files as Array<{ path?: unknown; data?: unknown }>) {
    const rel = typeof f?.path === "string" ? f.path.replace(/\\/g, "/") : "";
    if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.split("/").some((s) => s === ".." || s === "." || s === "" || s === ".git" || s === "node_modules")) throw new Error(`Invalid file path: ${String(f?.path).slice(0, 200)}`);
    if (typeof f.data !== "string") throw new Error(`Missing file data: ${rel}`);
    const data = Buffer.from(f.data, "base64");
    bytes += data.length;
    if (bytes > MAX_TURN_FILES_BYTES) throw new Error("The folder is too large to send (25 MB limit).");
    clean.push({ rel, data });
  }
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  for (const name of fs.readdirSync(root)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  for (const { rel, data } of clean) {
    const target = path.resolve(root, ...rel.split("/"));
    if (!target.startsWith(root + path.sep)) throw new Error(`Invalid file path: ${rel}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  return { files: clean.length, bytes };
}
