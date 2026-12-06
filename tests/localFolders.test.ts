import { createHash, webcrypto } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { isEmptyFolder, readFolder, writeTurnFiles, type TurnFile } from "../src/web/localFolders";

// The browser side of hosted Empty-folder projects, against an in-memory stand-in for a folder the
// person picked on their computer (File System Access API shape).

beforeAll(() => {
  if (!(globalThis as { crypto?: unknown }).crypto) (globalThis as { crypto?: unknown }).crypto = webcrypto;
});

type Node = Map<string, Node | Uint8Array>;
function fakeDir(tree: Node, name = "my-folder"): FileSystemDirectoryHandle {
  const dir = {
    kind: "directory",
    name,
    async getDirectoryHandle(n: string, o?: { create?: boolean }) {
      let sub = tree.get(n);
      if (!sub) {
        if (!o?.create) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
        sub = new Map();
        tree.set(n, sub);
      }
      if (sub instanceof Uint8Array) throw new Error("not a directory");
      return fakeDir(sub, n);
    },
    async getFileHandle(n: string, o?: { create?: boolean }) {
      if (!tree.has(n)) {
        if (!o?.create) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
        tree.set(n, new Uint8Array());
      }
      return {
        kind: "file",
        name: n,
        async getFile() { const b = tree.get(n) as Uint8Array; return { size: b.length, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }; },
        async createWritable() { let next: Uint8Array = new Uint8Array(); return { async write(d: Uint8Array) { next = d; }, async close() { tree.set(n, next); } }; },
      };
    },
    async removeEntry(n: string) { tree.delete(n); },
    async *entries() { for (const [n, v] of tree) yield [n, v instanceof Uint8Array ? { kind: "file", name: n, getFile: async () => ({ size: v.length, arrayBuffer: async () => v.buffer.slice(v.byteOffset, v.byteOffset + v.length) }) } : fakeDir(v, n)]; },
  };
  return dir as unknown as FileSystemDirectoryHandle;
}
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Node | Uint8Array | undefined) => new TextDecoder().decode(b as Uint8Array);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const b64 = (s: string) => Buffer.from(s).toString("base64");

it("writes a reply's new, changed and deleted files into the person's folder; their own edits are kept (conflict)", async () => {
  const tree: Node = new Map<string, Node | Uint8Array>([
    ["app.js", bytes("title v1\n")],
    ["old.txt", bytes("remove me\n")],
    ["mine.txt", bytes("I edited this myself\n")], // changed by the person since the reply started
  ]);
  const files: TurnFile[] = [
    { path: "venky.txt", change: "added", baseSha256: null, sha256: sha("Hello, Venky!\n"), data: b64("Hello, Venky!\n") },
    { path: "src/util.js", change: "added", baseSha256: null, sha256: sha("export {}\n"), data: b64("export {}\n") },
    { path: "app.js", change: "modified", baseSha256: sha("title v1\n"), sha256: sha("title v2\n"), data: b64("title v2\n") },
    { path: "old.txt", change: "deleted", baseSha256: sha("remove me\n"), sha256: null },
    { path: "mine.txt", change: "modified", baseSha256: sha("original\n"), sha256: sha("AJS version\n"), data: b64("AJS version\n") },
  ];
  const result = await writeTurnFiles(fakeDir(tree), files);
  expect(result).toEqual({ written: ["venky.txt", "src/util.js", "app.js"], deleted: ["old.txt"], unchanged: [], conflicts: ["mine.txt"] });
  expect(text(tree.get("venky.txt"))).toBe("Hello, Venky!\n");
  expect(text((tree.get("src") as Node).get("util.js"))).toBe("export {}\n");
  expect(text(tree.get("app.js"))).toBe("title v2\n");
  expect(tree.has("old.txt")).toBe(false);
  expect(text(tree.get("mine.txt"))).toBe("I edited this myself\n"); // never overwritten
  // Saving the same reply again changes nothing.
  const again = await writeTurnFiles(fakeDir(tree), files.slice(0, 3));
  expect(again).toMatchObject({ written: [], unchanged: ["venky.txt", "src/util.js", "app.js"] });
});

it("reads the folder (skipping .git and node_modules) to send before a follow-up; empty means only .git/node_modules", async () => {
  const tree: Node = new Map<string, Node | Uint8Array>([
    ["a.txt", bytes("A")],
    ["sub", new Map([["b.txt", bytes("B")]])],
    [".git", new Map([["HEAD", bytes("ref")]])],
    ["node_modules", new Map([["x.js", bytes("x")]])],
  ]);
  expect(await readFolder(fakeDir(tree))).toEqual([{ path: "a.txt", data: b64("A") }, { path: "sub/b.txt", data: b64("B") }]);
  expect(await isEmptyFolder(fakeDir(tree))).toBe(false);
  expect(await isEmptyFolder(fakeDir(new Map([[".git", new Map()]])))).toBe(true);
});
