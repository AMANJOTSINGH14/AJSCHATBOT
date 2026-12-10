// Milestone 26: "Upload folder…" in the browser. A folder (desktop browsers), or files or a .zip (phones),
// read here. node_modules, .git and .env files are left out, then the size is checked against the PC's
// limit before anything is sent. A .zip is unpacked here (DecompressionStream), so the PC only gets files.

export interface UploadLimits { bytes: number; files: number }
export const DEFAULT_UPLOAD_LIMITS: UploadLimits = { bytes: 50 * 1024 * 1024, files: 5_000 };
/** One request carries at most this much (before base64). */
const PART_BYTES = 6 * 1024 * 1024;

export interface PickedFile { path: string; size: number; read: () => Promise<Uint8Array> }
export interface Picked {
  /** The folder's name on the PC (the picked folder's, the .zip's, or typed for loose files). */
  name: string;
  files: PickedFile[];
  bytes: number;
  /** Files left out (node_modules, .git, .env files). */
  skipped: number;
  from: "folder" | "zip" | "files";
}

const SKIP_DIRS = ["node_modules", ".git"];
export function skipped(rel: string): boolean {
  const parts = rel.split("/");
  const file = parts[parts.length - 1].toLowerCase();
  return parts.slice(0, -1).some((s) => SKIP_DIRS.includes(s.toLowerCase())) || file === ".env" || file.startsWith(".env.");
}

/** A folder name the PC accepts (as its projectName check). */
export function plainName(name: string): string | null {
  const n = name.trim();
  if (!n) return "Give the folder a name.";
  if (n.length > 60) return "Use a folder name of at most 60 characters.";
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(n) || n.startsWith(".") || /[. ]$/.test(n)) return "A folder name is a plain name: no slashes or other path characters, and not starting with a dot.";
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(n)) return "That name is reserved on Windows. Choose another one.";
  return null;
}

const fileReader = (f: File) => async () => new Uint8Array(await f.arrayBuffer());

/** What the user picked: a folder (webkitdirectory), one .zip, or loose files. */
export async function readPicked(list: File[]): Promise<Picked> {
  if (list.length === 1 && /\.zip$/i.test(list[0].name) && !(list[0] as File & { webkitRelativePath?: string }).webkitRelativePath) return readZip(list[0]);
  const rel = (f: File) => (f as File & { webkitRelativePath?: string }).webkitRelativePath || "";
  const fromFolder = list.some((f) => rel(f).includes("/"));
  const name = fromFolder ? rel(list.find((f) => rel(f).includes("/"))!).split("/")[0] : "";
  const files: PickedFile[] = [];
  let bytes = 0;
  let left = 0;
  for (const f of list) {
    const p = fromFolder ? rel(f).split("/").slice(1).join("/") : f.name;
    if (!p) continue;
    if (skipped(p)) { left++; continue; }
    files.push({ path: p, size: f.size, read: fileReader(f) });
    bytes += f.size;
  }
  return { name, files, bytes, skipped: left, from: fromFolder ? "folder" : "files" };
}

/** A .zip's files (stored or deflated; no Zip64, no encryption). One top folder inside is the folder itself. */
export async function readZip(zip: File): Promise<Picked> {
  const buf = new Uint8Array(await zip.arrayBuffer());
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error(`“${zip.name}” isn't a .zip file this page can read.`);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff) throw new Error(`“${zip.name}” is too large a .zip (Zip64). Open the folder in VS Code on your PC instead.`);
  const utf8 = new TextDecoder();
  const entries: Array<{ path: string; method: number; size: number; compressed: number; local: number }> = [];
  for (let n = 0; n < count; n++) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error(`“${zip.name}” is damaged.`);
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLen = view.getUint16(at + 28, true);
    const extra = view.getUint16(at + 30, true);
    const comment = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const path = utf8.decode(buf.subarray(at + 46, at + 46 + nameLen)).replace(/\\/g, "/");
    at += 46 + nameLen + extra + comment;
    if (path.endsWith("/")) continue; // a folder entry
    if (flags & 1) throw new Error(`“${zip.name}” is password-protected: this page can't read it.`);
    if (method !== 0 && method !== 8) throw new Error(`“${zip.name}” uses a compression this page can't read. Zip it again with the standard (deflate) method.`);
    entries.push({ path, method, size, compressed, local });
  }
  // One top folder for every file (as when you zip a folder): that's the folder; its name is the default.
  const tops = new Set(entries.map((e) => (e.path.includes("/") ? e.path.split("/")[0] : "")));
  const top = tops.size === 1 && !tops.has("") ? [...tops][0] : "";
  const name = top || zip.name.replace(/\.zip$/i, "");
  const files: PickedFile[] = [];
  let bytes = 0;
  let left = 0;
  for (const e of entries) {
    const rel = top ? e.path.slice(top.length + 1) : e.path;
    if (!rel || rel.startsWith("__MACOSX/")) continue;
    if (skipped(rel)) { left++; continue; }
    bytes += e.size;
    files.push({
      path: rel,
      size: e.size,
      read: async () => {
        const nameLen = view.getUint16(e.local + 26, true);
        const extra = view.getUint16(e.local + 28, true);
        const data = buf.subarray(e.local + 30 + nameLen + extra, e.local + 30 + nameLen + extra + e.compressed);
        if (e.method === 0) return data;
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw" as CompressionFormat));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      },
    });
  }
  return { name, files, bytes, skipped: left, from: "zip" };
}

export const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;

/** Too big for the PC's limit: the reason (Send stays off), else null. */
export function tooBig(p: Picked, limits: UploadLimits): string | null {
  if (p.bytes <= limits.bytes && p.files.length <= limits.files) return null;
  return `“${p.name || "This folder"}” is too big to upload (${mb(p.bytes)}, ${p.files.length.toLocaleString()} files; the limit is ${mb(limits.bytes)} and ${limits.files.toLocaleString()} files, without node_modules, .git and .env files). Open it in VS Code on your PC, then pick it in the folder list.`;
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Send the files in parts of up to 6 MB to `post` (it adds them to the upload made for this task). */
export async function sendParts(p: Picked, post: (files: Array<{ path: string; data: string }>) => Promise<unknown>, progress?: (sent: number) => void): Promise<void> {
  let batch: Array<{ path: string; data: string }> = [];
  let size = 0;
  let sent = 0;
  const flush = async () => {
    if (!batch.length) return;
    await post(batch);
    batch = [];
    size = 0;
  };
  for (const f of p.files) {
    if (size + f.size > PART_BYTES && batch.length) await flush();
    const bytes = await f.read();
    batch.push({ path: f.path, data: base64(bytes) });
    size += bytes.length;
    sent += bytes.length;
    progress?.(sent);
  }
  await flush();
}
