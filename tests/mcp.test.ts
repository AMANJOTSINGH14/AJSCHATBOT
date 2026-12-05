import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths, repoRoot } from "../src/config";
import { runAgent, type RunEvent } from "../src/core/harness";
import { MemoryJournal } from "../src/core/journal";
import { ScriptedMockProvider } from "../src/core/providers/mock";
import { docsScenario } from "../src/core/providers/mockScenarios";
import { McpClient, minimalEnv } from "../src/mcp/client";
import { connectMcp, loadMcpConfig, selectTools, toToolSpec, validateMcpArgs, type McpToolset } from "../src/mcp/toolset";
import { prepareRunDirs } from "../src/core/workspace";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, FIXTURES, rmrf, tmpDir, waitFor } from "./helpers";

let tmp: string;
beforeAll(() => {
  tmp = tmpDir("hlab-mcp-");
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
});
afterAll(() => rmrf(tmp));

const workspace = (name: string) => prepareRunDirs(path.join(FIXTURES, "hello-service"), path.join(tmp, name)).workspace;

describe("read-only docs server (real MCP over stdio)", () => {
  let client: McpClient;
  beforeAll(async () => {
    client = new McpClient(process.execPath, ["src/mcp/docs-server.mjs", "--root", "docs/reference"], repoRoot);
    await client.connect();
  });
  afterAll(() => client.close());

  it("initializes, lists only read-only tools, searches and reads", async () => {
    expect(client.serverInfo?.name).toBe("handoff-lab-docs");
    const tools = await client.listTools();
    expect(tools.map((t) => [t.name, t.annotations?.readOnlyHint])).toEqual([
      ["search_docs", true],
      ["read_doc", true],
    ]);
    const hits = await client.callTool("search_docs", { query: "IDEMPOTENT" });
    expect(hits.ok).toBe(true);
    expect(hits.text).toMatch(/^event-delivery\.md:\d+: .*idempotent/im);
    const doc = await client.callTool("read_doc", { name: "event-delivery.md" });
    expect(doc.text).toContain("Claim the event atomically");
  });

  it("refuses paths outside its folder, non-document files and unknown tools", async () => {
    for (const name of ["../../package.json", "..\\..\\.env", "/etc/passwd", "C:\\Windows\\win.ini", "alert-format.json"]) {
      const r = await client.callTool("read_doc", { name });
      expect(r.ok, name).toBe(false);
    }
    await expect(client.callTool("write_doc", { name: "x.md" })).rejects.toThrow(/Unknown tool/);
  });

  it("server processes get no credentials", () => {
    const env = minimalEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "sk-ant-x", OPENAI_API_KEY: "sk-x", AWS_SECRET_ACCESS_KEY: "y", SystemRoot: "C:\\Windows" });
    expect(env).toEqual({ PATH: "/bin", SystemRoot: "C:\\Windows" });
  });
});

describe("which MCP tools are offered", () => {
  const server = { name: "docs", description: "", command: "node", args: [], readOnly: true, allowedTools: ["search_docs", "read_doc"] };
  const ro = { readOnlyHint: true };
  it("only tools that are allow-listed AND declared read-only by the server, with simple arguments", () => {
    const { offered, skipped } = selectTools(server, [
      { name: "search_docs", annotations: ro, inputSchema: { properties: { query: { type: "string" } } } },
      { name: "read_doc", annotations: {}, inputSchema: { properties: { name: { type: "string" } } } },
      { name: "delete_doc", annotations: ro },
    ]);
    expect(offered.map((t) => t.name)).toEqual(["search_docs"]);
    expect(skipped).toEqual([
      { tool: "read_doc", reason: "the server does not declare it read-only (readOnlyHint)" },
      { tool: "delete_doc", reason: "not in allowedTools (config/mcp.json)" },
    ]);
    expect(selectTools({ ...server, readOnly: false }, [{ name: "search_docs", annotations: ro }]).offered).toEqual([]);
  });
  it("validates arguments against the tool's schema", () => {
    const spec = toToolSpec("docs", { name: "read_doc", inputSchema: { properties: { name: { type: "string" } }, required: ["name"] } });
    expect(spec.name).toBe("mcp__docs__read_doc");
    expect(validateMcpArgs(spec, { name: "a.md" })).toBeUndefined();
    expect(validateMcpArgs(spec, {})).toMatch(/Missing required/);
    expect(validateMcpArgs(spec, { name: 3 })).toMatch(/must be a string/);
    expect(validateMcpArgs(spec, { name: "a", path: "x" })).toMatch(/Unexpected argument "path"/);
  });
  it("ships one configured server, read-only", () => {
    expect(loadMcpConfig()).toEqual([expect.objectContaining({ name: "docs", readOnly: true, allowedTools: ["search_docs", "read_doc"] })]);
  });
});

describe("MCP in the harness", () => {
  let mcp: McpToolset;
  beforeAll(async () => {
    mcp = await connectMcp();
  });
  afterAll(() => mcp.close());

  it("enabled: tools are offered, calls go through validation, permission, the event log and the journal", async () => {
    const ws = workspace("enabled");
    const events: RunEvent[] = [];
    const journal = new MemoryJournal();
    const provider = new ScriptedMockProvider(docsScenario, "mock-docs-v1");
    const outcome = await runAgent({ task: "Note the idempotency guidance.", provider, workspaceRoot: ws, mcp, journal, onEvent: (e) => events.push(e) });
    expect(outcome.status).toBe("succeeded");
    expect(provider.received[0].tools.map((t) => t.name)).toEqual(expect.arrayContaining(["mcp__docs__search_docs", "mcp__docs__read_doc", "read_file"]));
    expect(fs.readFileSync(path.join(ws, "DOCS_NOTES.md"), "utf8")).toMatch(/Source: event-delivery\.md[\s\S]*Claim the event atomically/);
    const call = events.find((e) => e.type === "tool_call" && e.payload.name === "mcp__docs__search_docs")!;
    expect(events.find((e) => e.type === "permission" && e.payload.callId === call.payload.callId)?.payload).toMatchObject({ decision: "allow" });
    expect(events.find((e) => e.type === "tool_result" && e.payload.callId === call.payload.callId)?.payload).toMatchObject({ ok: true });
    expect(journal.getTool(String(call.payload.callId))?.status).toBe("done");
  });

  it("enabled: bad arguments and tools that were not offered are denied before anything runs", async () => {
    const events: RunEvent[] = [];
    const provider = new ScriptedMockProvider([
      () => ({ toolCalls: [{ name: "mcp__docs__read_doc", args: { name: "a.md", extra: "x" } }] }),
      () => ({ toolCalls: [{ name: "mcp__docs__write_doc", args: { name: "a.md" } }] }),
      () => ({ text: "Done." }),
    ]);
    await runAgent({ task: "x", provider, workspaceRoot: workspace("bad-args"), mcp, onEvent: (e) => events.push(e) });
    const denials = events.filter((e) => e.type === "permission").map((e) => [e.payload.decision, e.payload.reason]);
    expect(denials).toEqual([
      ["deny", 'Unexpected argument "extra".'],
      ["deny", "mcp__docs__write_doc is not an available read-only MCP tool."],
    ]);
  });

  it("disabled: no MCP tools are offered, a forced MCP call is denied, and the run works normally", async () => {
    const ws = workspace("disabled");
    const provider = new ScriptedMockProvider(docsScenario, "mock-docs-v1");
    const outcome = await runAgent({ task: "Note the idempotency guidance.", provider, workspaceRoot: ws });
    expect(outcome.status).toBe("succeeded");
    expect(provider.received[0].tools.some((t) => t.name.startsWith("mcp__"))).toBe(false);
    expect(fs.readFileSync(path.join(ws, "DOCS_NOTES.md"), "utf8")).toMatch(/was not enabled for this run/);

    const events: RunEvent[] = [];
    const forced = new ScriptedMockProvider([() => ({ toolCalls: [{ name: "mcp__docs__search_docs", args: { query: "x" } }] }), () => ({ text: "Done." })]);
    const r = await runAgent({ task: "x", provider: forced, workspaceRoot: workspace("forced"), onEvent: (e) => events.push(e) });
    expect(r.status).toBe("succeeded");
    expect(events.find((e) => e.type === "permission")?.payload).toMatchObject({ decision: "deny", reason: expect.stringMatching(/MCP is not enabled/) });
  });
});

describe("MCP through the app (worker starts the server only when the run asks for it)", () => {
  it("enabled and disabled runs; ordinary runs never write benchmark results", async () => {
    const dataDir = tmpDir("hlab-mcp-app-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox();
    const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 25 });
    try {
      const config = await (await fetch(`${base}/api/config`)).json();
      expect(config.mcp).toEqual([expect.objectContaining({ name: "docs", allowedTools: ["search_docs", "read_doc"] })]);
      expect(config.defaults.mcp).toBe(false);
      const start = async (mcpOn: boolean) =>
        (
          await (
            await fetch(`${base}/api/runs`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ task: "Note the idempotency guidance from the docs.", source: { kind: "fixture", name: "hello-service" }, modelId: "mock-docs-v1", settings: { mcp: mcpOn } }),
            })
          ).json()
        ).runId as string;
      const on = await start(true);
      const off = await start(false);
      await waitFor(() => [on, off].every((id) => ["succeeded", "failed", "checks_failed"].includes(getRun(db, id)!.status)), 30_000, "runs");
      expect(getRun(db, on)!.status).toBe("succeeded");
      expect(getRun(db, off)!.status).toBe("succeeded");
      expect(listEvents(db, on).find((e) => e.type === "mcp_connected")?.payload.tools).toEqual(["mcp__docs__search_docs", "mcp__docs__read_doc"]);
      expect(fs.readFileSync(path.join(getRun(db, on)!.workspace, "DOCS_NOTES.md"), "utf8")).toContain("Claim the event atomically");
      expect(listEvents(db, off).some((e) => e.type.startsWith("mcp_"))).toBe(false);
      expect(fs.readFileSync(path.join(getRun(db, off)!.workspace, "DOCS_NOTES.md"), "utf8")).toMatch(/not enabled/);
      // Ordinary tasks never trigger a benchmark.
      expect((db.prepare(`SELECT COUNT(*) AS n FROM benchmark_results`).get() as { n: number }).n).toBe(0);
      expect((db.prepare(`SELECT COUNT(*) AS n FROM eval_batches`).get() as { n: number }).n).toBe(0);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    }
  }, 60_000);
});
