import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";

// A minimal Model Context Protocol client over stdio (newline-delimited JSON-RPC
// 2.0): initialize → notifications/initialized → tools/list → tools/call.
// The server process gets a MINIMAL environment (no API keys or other secrets).
// Tested against Handoff Lab's own docs server, not against third-party servers.

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: { type?: string; properties?: Record<string, { type?: string; description?: string }>; required?: string[]; additionalProperties?: boolean };
  annotations?: { readOnlyHint?: boolean; title?: string };
}

/** Only what a child process needs to start; never credentials. */
export function minimalEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "LANG"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (source[k] !== undefined) env[k] = source[k];
  return env;
}

export class McpClient {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private stderr = "";
  serverInfo?: { name: string; version: string };

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly cwd: string,
    private readonly timeoutMs = 10_000,
  ) {}

  async connect(): Promise<void> {
    const child = spawn(this.command, this.args, { cwd: this.cwd, env: minimalEnv(), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stderr.on("data", (d) => (this.stderr = (this.stderr + d).slice(-2_000)));
    readline.createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line));
    child.on("exit", (code) => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`MCP server exited (code ${code}). ${this.stderr.trim()}`));
      }
      this.pending.clear();
    });
    child.on("error", (err) => {
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    });
    const init = (await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "handoff-lab", version: "0.7.0" },
    })) as { serverInfo?: { name: string; version: string } };
    this.serverInfo = init.serverInfo;
    this.notify("notifications/initialized", {});
  }

  async listTools(): Promise<McpTool[]> {
    const r = (await this.request("tools/list", {})) as { tools?: McpTool[] };
    return r.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const r = (await this.request("tools/call", { name, arguments: args })) as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
    const text = (r.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type} content not shown]`)).join("\n");
    return { ok: !r.isError, text };
  }

  close(): void {
    this.child?.stdin.end();
    this.child?.kill();
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (!this.child) return Promise.reject(new Error("MCP client is not connected."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out after ${this.timeoutMs} ms.`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private notify(method: string, params: unknown): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private onLine(line: string): void {
    let msg: { id?: number; result?: unknown; error?: { code: number; message: string } };
    try {
      msg = JSON.parse(line);
    } catch {
      return; // servers must only write JSON-RPC to stdout; ignore anything else
    }
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
    else p.resolve(msg.result);
  }
}
