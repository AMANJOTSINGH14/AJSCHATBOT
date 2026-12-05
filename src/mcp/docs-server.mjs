#!/usr/bin/env node
// A small, READ-ONLY Model Context Protocol server over stdio (newline-delimited
// JSON-RPC 2.0). It exposes two tools over a folder of Markdown/text documents:
//   search_docs(query)  case-insensitive search, returns "file:line: text"
//   read_doc(name)      returns one document
// It never writes anything, never follows paths outside its root, and declares
// readOnlyHint on every tool. Plain Node, no dependencies.
//
// Usage: node src/mcp/docs-server.mjs --root docs/reference
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const rootArg = process.argv[process.argv.indexOf("--root") + 1];
if (!rootArg || process.argv.indexOf("--root") < 0) {
  process.stderr.write("usage: docs-server.mjs --root <folder>\n");
  process.exit(2);
}
const ROOT = fs.realpathSync(path.resolve(rootArg));
const DOC_EXT = /\.(md|txt)$/i;
const MAX_CHARS = 20_000;

const TOOLS = [
  {
    name: "search_docs",
    description: "Search the project's reference documents for a word or phrase (case-insensitive). Returns matching lines as file:line: text.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Text to search for." } }, required: ["query"], additionalProperties: false },
    annotations: { readOnlyHint: true, title: "Search reference docs" },
  },
  {
    name: "read_doc",
    description: "Read one reference document by its file name (as returned by search_docs).",
    inputSchema: { type: "object", properties: { name: { type: "string", description: "Document file name, e.g. event-delivery.md" } }, required: ["name"], additionalProperties: false },
    annotations: { readOnlyHint: true, title: "Read a reference doc" },
  },
];

function listDocs(dir = ROOT) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...listDocs(full));
    else if (DOC_EXT.test(e.name)) out.push(path.relative(ROOT, full).split(path.sep).join("/"));
  }
  return out.sort();
}

function resolveDoc(name) {
  if (typeof name !== "string" || !name || name.includes("\0") || path.isAbsolute(name) || /^[a-zA-Z]:/.test(name)) throw new Error("Invalid document name.");
  const full = path.resolve(ROOT, name);
  const rel = path.relative(ROOT, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("Document name points outside the docs folder.");
  if (!DOC_EXT.test(full)) throw new Error("Only .md and .txt documents can be read.");
  if (!fs.existsSync(full) || fs.lstatSync(full).isSymbolicLink()) throw new Error(`No document named ${name}.`);
  const real = fs.realpathSync(full);
  if (path.relative(ROOT, real).startsWith("..")) throw new Error("Document name points outside the docs folder.");
  return real;
}

function callTool(name, args) {
  if (name === "search_docs") {
    const q = String(args?.query ?? "").toLowerCase();
    if (!q.trim()) throw new Error("query must not be empty.");
    const hits = [];
    for (const doc of listDocs()) {
      fs.readFileSync(path.join(ROOT, doc), "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (hits.length < 50 && line.toLowerCase().includes(q)) hits.push(`${doc}:${i + 1}: ${line.trim().slice(0, 200)}`);
        });
    }
    return hits.length ? hits.join("\n") : `No matches for "${args.query}". Documents: ${listDocs().join(", ")}`;
  }
  if (name === "read_doc") {
    const text = fs.readFileSync(resolveDoc(args?.name), "utf8");
    return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n…[truncated]` : text;
  }
  throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
}

function reply(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const { id, method, params } = msg;
  if (id === undefined) return; // notification (e.g. notifications/initialized)
  try {
    if (method === "initialize") {
      return reply({
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "handoff-lab-docs", version: "1.0.0" } },
      });
    }
    if (method === "ping") return reply({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") return reply({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    if (method === "tools/call") {
      try {
        const text = callTool(params?.name, params?.arguments ?? {});
        return reply({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } });
      } catch (err) {
        if (err.code === -32602) return reply({ jsonrpc: "2.0", id, error: { code: -32602, message: err.message } });
        return reply({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: err.message }], isError: true } });
      }
    }
    reply({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    reply({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err?.message ?? err) } });
  }
});
