// Hosted Empty-folder projects on the person's OWN computer (Chrome / Edge: File System Access API).
// The agent works on the server; the person's browser keeps their folder in step:
//   - after each finished reply it writes that reply's new / changed / deleted files into the folder,
//     never overwriting a file the person changed there themselves (same rule as the server's save);
//   - before each follow-up it sends the folder's current files, so the next turn starts from them.
// The folder handle is remembered per chat in IndexedDB (the browser asks again for permission
// after a restart). Nothing here can reach anything outside the folder the person picked.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Dir = FileSystemDirectoryHandle;

export const canPickFolder = typeof window !== "undefined" && "showDirectoryPicker" in window;

export async function pickFolder(): Promise<Dir> {
  return (window as any).showDirectoryPicker({ mode: "readwrite", id: "ajs-project" });
}

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open("ajs-folders", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("handles");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export async function saveFolder(chatId: string, handle: Dir): Promise<void> {
  const db = await idb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("handles", "readwrite");
    tx.objectStore("handles").put(handle, chatId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
export async function loadFolder(chatId: string): Promise<Dir | undefined> {
  try {
    const db = await idb();
    return await new Promise((resolve) => {
      const r = db.transaction("handles").objectStore("handles").get(chatId);
      r.onsuccess = () => resolve(r.result as Dir | undefined);
      r.onerror = () => resolve(undefined);
    });
  } catch {
    return undefined;
  }
}

/** True when the browser already allows read/write (no prompt). With `ask`, prompts (needs a click). */
export async function folderPermission(handle: Dir, ask: boolean): Promise<boolean> {
  const h = handle as any;
  if ((await h.queryPermission?.({ mode: "readwrite" })) === "granted") return true;
  if (!ask) return false;
  return (await h.requestPermission?.({ mode: "readwrite" })) === "granted";
}

const SKIP = new Set([".git", "node_modules"]);

export async function isEmptyFolder(handle: Dir): Promise<boolean> {
  for await (const [name] of (handle as any).entries()) if (!SKIP.has(name)) return false;
  return true;
}

/** Every file in the folder (except .git / node_modules), base64, up to 25 MB in total. */
export async function readFolder(handle: Dir): Promise<Array<{ path: string; data: string }>> {
  const out: Array<{ path: string; data: string }> = [];
  let bytes = 0;
  const walk = async (dir: Dir, prefix: string) => {
    for await (const [name, entry] of (dir as any).entries()) {
      if (SKIP.has(name)) continue;
      if (entry.kind === "directory") await walk(entry, `${prefix}${name}/`);
      else {
        const file: File = await entry.getFile();
        bytes += file.size;
        if (bytes > 25 * 1024 * 1024) throw new Error("Your folder is larger than 25 MB, too large to send.");
        out.push({ path: `${prefix}${name}`, data: toBase64(new Uint8Array(await file.arrayBuffer())) });
      }
    }
  };
  await walk(handle, "");
  return out;
}

export interface TurnFile { path: string; change: "added" | "modified" | "deleted"; baseSha256: string | null; sha256: string | null; data?: string }
export interface FolderSaveResult { written: string[]; deleted: string[]; unchanged: string[]; conflicts: string[] }

/** Write one reply's files into the folder. A file the person changed since the reply started is left as they have it (conflict). */
export async function writeTurnFiles(handle: Dir, files: TurnFile[]): Promise<FolderSaveResult> {
  const result: FolderSaveResult = { written: [], deleted: [], unchanged: [], conflicts: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    const name = parts.pop()!;
    let dir: Dir = handle;
    try {
      for (const seg of parts) dir = await dir.getDirectoryHandle(seg, { create: f.change !== "deleted" });
    } catch {
      if (f.change === "deleted") { result.unchanged.push(f.path); continue; }
      result.conflicts.push(f.path);
      continue;
    }
    let current: string | null = null;
    try {
      const file = await (await dir.getFileHandle(name)).getFile();
      current = await sha256(new Uint8Array(await file.arrayBuffer()));
    } catch {
      current = null; // not there
    }
    if (current === f.sha256) { result.unchanged.push(f.path); continue; }
    if (current !== f.baseSha256) { result.conflicts.push(f.path); continue; } // the person changed it: keep theirs
    if (f.change === "deleted") {
      await dir.removeEntry(name);
      result.deleted.push(f.path);
    } else {
      const writable = await (await dir.getFileHandle(name, { create: true }) as any).createWritable();
      await writable.write(fromBase64(f.data ?? ""));
      await writable.close();
      result.written.push(f.path);
    }
  }
  return result;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
