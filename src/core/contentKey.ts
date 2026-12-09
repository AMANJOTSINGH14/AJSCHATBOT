import crypto from "node:crypto";

// Milestone 17: one way to say "these two versions of a file are the same", shared by the engine
// and the VS Code extension. Text files compare with Windows (CRLF) and Unix (LF) line endings
// treated as equal, because VS Code may keep a document's own line endings when it applies text.
// A leading UTF-8 byte-order mark is ignored too (an open editor's text never includes it).
// Binary files (any NUL byte) compare byte for byte.

/** True when the bytes look like binary content (same rule as the rest of the app: any NUL byte). */
export function isBinaryContent(buf: Uint8Array): boolean {
  return buf.includes(0);
}

/** Content key: sha256 of the bytes, with every CRLF turned into LF (and no leading BOM) for text. */
export function contentKey(buf: Uint8Array): string {
  if (isBinaryContent(buf)) return `b:${crypto.createHash("sha256").update(buf).digest("hex")}`;
  const out = Buffer.allocUnsafe(buf.length);
  let n = 0;
  const start = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  for (let i = start; i < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) continue;
    out[n++] = buf[i];
  }
  return `t:${crypto.createHash("sha256").update(out.subarray(0, n)).digest("hex")}`;
}

/** Content key of a text string (what an open VS Code editor holds). */
export function textKey(text: string): string {
  return contentKey(Buffer.from(text, "utf8"));
}
