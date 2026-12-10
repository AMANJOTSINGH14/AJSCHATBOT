import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, evaluatePermission } from "../src/core/policy";
import { DockerSandbox } from "../src/sandbox/docker";
import { DockerSessionSandbox } from "../src/sandbox/dockerSession";
import { freshWindowsPath, HostSandbox, hostCommandEnv, windowsArgv, windowsCommandLine } from "../src/sandbox/host";
import { executeTool, INSTALL_TIMEOUT_MS, missingProgram } from "../src/core/executor";
import { sanitizeSettings } from "../src/server/runService";

// Where the agent's commands run (VS Code chats): this computer, or one Docker container per reply.

const cmd = (command: string) => ({ id: "c1", name: "run_command", args: { command } });
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rb-runners-"));
const opts = { workspace: ws, timeoutMs: 20_000, network: false };

describe("who asks before a command", () => {
  it("this computer: every command, even npm test", () => {
    const s = { ...DEFAULT_SETTINGS, commands: "computer" as const };
    expect(evaluatePermission(cmd("npm test"), s).decision).toBe("ask");
    expect(evaluatePermission(cmd("python app.py"), s).decision).toBe("ask");
    // A real shell, like a terminal: chains and installs are asked about (the user sees the exact line).
    expect(evaluatePermission(cmd('gem install rails && rails new app --skip-git'), s).decision).toBe("ask");
    expect(evaluatePermission(cmd('git commit -m "first"'), s).decision).toBe("ask");
    expect(evaluatePermission(cmd("   "), s).decision).toBe("deny");
  });
  it("Docker per reply: the safe list runs, everything else asks", () => {
    const s = { ...DEFAULT_SETTINGS, commands: "docker" as const };
    expect(evaluatePermission(cmd("npm test"), s).decision).toBe("allow");
    expect(evaluatePermission(cmd("apk add --no-cache python3"), s).decision).toBe("ask");
    expect(evaluatePermission(cmd("npm test && rm -rf /"), s).decision).toBe("ask"); // not the safe list any more
  });
  it("the web app's locked sandbox still refuses shell syntax", () => {
    expect(evaluatePermission(cmd("npm test && rm x"), DEFAULT_SETTINGS).decision).toBe("deny");
  });
  it("a request can never choose 'this computer' (the hosted service shares this code)", () => {
    expect(sanitizeSettings({ commands: "computer" } as never).commands).toBeUndefined();
    expect(sanitizeSettings({ commands: "docker" } as never).commands).toBeUndefined();
  });
  it("the web app's locked sandbox is unchanged", () => {
    expect(evaluatePermission(cmd("npm test"), DEFAULT_SETTINGS).decision).toBe("allow");
    expect(evaluatePermission(cmd("node app.js"), DEFAULT_SETTINGS).decision).toBe("ask");
  });
});

describe("this computer", () => {
  const host = new HostSandbox();
  it("runs with your installed tools, in the working copy", async () => {
    fs.writeFileSync(path.join(ws, "hello.js"), "console.log('hi from ' + require('path').basename(process.cwd()))\n");
    const r = await host.runCommand(["node", "hello.js"], opts);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe(`hi from ${path.basename(ws)}`);
  });
  it("starts npm (npm.cmd on Windows)", async () => {
    const r = await host.runCommand(["npm", "--version"], opts);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+/);
  });
  it("hides API keys, tokens and secrets from the command", async () => {
    expect(hostCommandEnv({ PATH: "x", OPENAI_API_KEY: "k", GITHUB_TOKEN: "t", MY_SECRET: "s", NGROK_AUTHTOKEN: "n", HOME: "h" })).toEqual({ PATH: "x", HOME: "h", CI: "1" });
    process.env.RB_TEST_API_KEY = "should-not-leak";
    fs.writeFileSync(path.join(ws, "env.js"), "console.log(String(process.env.RB_TEST_API_KEY))\n");
    const r = await host.runCommand(["node", "env.js"], opts);
    delete process.env.RB_TEST_API_KEY;
    expect(r.stdout.trim()).toBe("undefined");
  });
  it("stops a command at its time limit (whole process tree)", async () => {
    fs.writeFileSync(path.join(ws, "wait.js"), "setTimeout(() => {}, 60000)\n");
    const t = Date.now();
    const r = await host.runCommand(["node", "wait.js"], { ...opts, timeoutMs: 1000 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t).toBeLessThan(15_000);
  });
  it.runIf(process.platform === "win32")("automatic checks (plain words) still refuse characters cmd.exe would expand", async () => {
    const r = await host.runCommand(["echo", "%PATH%"], opts);
    expect(r.exitCode).toBeNull();
    expect(r.stderr).toMatch(/not allowed/);
  });
});

describe("this computer: the agent's command line runs in a real shell", () => {
  const host = new HostSandbox();
  it("chains, quotes, pipes and redirects work, like a terminal", async () => {
    fs.writeFileSync(path.join(ws, "sum.js"), "console.log(process.argv.slice(2).join('|'))\n");
    const r = await host.runShell('node sum.js "two words" x && node sum.js done > out.txt && node -e "console.log(1+2)"', opts);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/two words\|x/);
    expect(r.stdout).toMatch(/\b3\b/);
    expect(fs.readFileSync(path.join(ws, "out.txt"), "utf8").trim()).toBe("done");
  });
  it("a command waiting for keyboard input gets end-of-input instead of hanging", async () => {
    fs.writeFileSync(path.join(ws, "ask.js"), "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log('eof:'+d.length))\n");
    const r = await host.runShell("node ask.js", { ...opts, timeoutMs: 15_000 });
    expect(r.timedOut).toBe(false);
    expect(r.stdout.trim()).toBe("eof:0");
  });
  it("hides credentials here too", async () => {
    process.env.RB_TEST_API_KEY = "should-not-leak";
    const r = await host.runShell("node env.js", opts);
    delete process.env.RB_TEST_API_KEY;
    expect(r.stdout.trim()).toBe("undefined");
  });
  it.runIf(process.platform === "win32")("Windows: ./program and python3 work; a just-installed tool is found (PATH re-read from the registry)", async () => {
    fs.writeFileSync(path.join(ws, "hi.cmd"), "@echo hi-from-cmd\r\n");
    expect((await host.runShell("./hi", opts)).stdout.trim()).toBe("hi-from-cmd");
    expect(windowsCommandLine("g++ a.cpp -o a && ./a --x")).toBe("g++ a.cpp -o a && .\\a --x");
    expect(windowsCommandLine("python3 -m pip install x && pip3 list")).toBe("python -m pip install x && pip list");
    expect(windowsCommandLine('echo "./not-a-command"')).toBe('echo "./not-a-command"');
    // The registry's PATH comes first, then whatever else this process had.
    const fresh = freshWindowsPath({ Path: "C:\\only-in-this-process" }).split(";");
    expect(fresh.at(-1)).toBe("C:\\only-in-this-process");
    expect(fresh.some((p) => /system32/i.test(p))).toBe(true);
  });
  it("stops at its time limit and on Stop (whole process tree)", async () => {
    const t = Date.now();
    const r = await host.runShell("node wait.js && node wait.js", { ...opts, timeoutMs: 1000 });
    expect(r.timedOut).toBe(true);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    const s = await host.runShell("node wait.js", { ...opts, signal: ac.signal });
    expect(s.cancelled).toBe(true);
    expect(Date.now() - t).toBeLessThan(20_000);
  });
});

describe("the run_command tool uses the shell runner's whole line and a 10-minute floor", () => {
  it("passes the command line through untouched; the locked sandbox still gets plain words", async () => {
    const seen: { shell?: string; argv?: string[]; timeoutMs: number }[] = [];
    const fake = {
      status: async () => ({ available: true, kind: "host" as const, image: "", detail: "", limits: { memory: "", cpus: "", pids: 0, user: "" } }),
      runCommand: async (argv: string[], o: { timeoutMs: number }) => (seen.push({ argv, timeoutMs: o.timeoutMs }), { exitCode: 0, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 1 }),
      runShell: async (shell: string, o: { timeoutMs: number }) => (seen.push({ shell, timeoutMs: o.timeoutMs }), { exitCode: 0, stdout: "ok", stderr: "", timedOut: false, cancelled: false, durationMs: 1 }),
    };
    const journal = { getTool: () => undefined, startTool() {}, finishTool() {} };
    const ctx = { workspaceRoot: ws, sandbox: fake, settings: { ...DEFAULT_SETTINGS, commands: "computer" as const }, journal };
    const out = await executeTool({ id: "c1", name: "run_command", args: { command: 'gem install rails && rails new app' } }, ctx as never);
    expect(seen[0]).toEqual({ shell: "gem install rails && rails new app", timeoutMs: INSTALL_TIMEOUT_MS });
    expect(out.result.output).toMatch(/^\$ gem install rails && rails new app/);
    const { runShell: _drop, ...locked } = fake;
    await executeTool({ id: "c2", name: "run_command", args: { command: "npm test" } }, { ...ctx, sandbox: locked, settings: DEFAULT_SETTINGS } as never);
    expect(seen[1]).toEqual({ argv: ["npm", "test"], timeoutMs: DEFAULT_SETTINGS.commandTimeoutMs });
  });
});

const dockerUp = await new DockerSandbox().status().then((s) => s.available, () => false);

describe.skipIf(!dockerUp)("Docker: one container per reply", () => {
  const session = new DockerSessionSandbox("test-run-0001");
  afterAll(() => session.dispose());
  it("keeps what one command did for the next command, sees the working copy, and is removed at the end", async () => {
    expect((await session.runCommand(["mkdir", "/opt/runback-test"], opts)).exitCode).toBe(0); // root, writable system
    expect((await session.runCommand(["ls", "-d", "/opt/runback-test"], opts)).exitCode).toBe(0); // still there
    expect((await session.runCommand(["touch", "/workspace/made-in-docker.txt"], opts)).exitCode).toBe(0);
    expect(fs.existsSync(path.join(ws, "made-in-docker.txt"))).toBe(true);
    // The agent's whole command line runs in the container's shell.
    const sh = await session.runShell('echo "two words" | wc -w > /workspace/n.txt && cat /workspace/n.txt', opts);
    expect(sh.exitCode).toBe(0);
    expect(sh.stdout.trim()).toBe("2");
    await session.dispose();
    const left = execFileSync("docker", ["ps", "-a", "--filter", "label=runback.run=test-run-0001", "--format", "{{.Names}}"]).toString().trim();
    expect(left).toBe("");
  }, 60_000);
});

describe("who takes a VS Code chat's run", () => {
  it("the hosted service's worker (editorRuns: false) never claims it; the local worker does", async () => {
    const { openDb, insertRun } = await import("../src/store/db");
    const { claimNextRun } = await import("../src/store/queue");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-claim-"));
    const db = openDb(path.join(dir, "t.db"));
    const base = {
      task: "t", model_id: "mock-editor-v1", provider: "mock", settings: "{}", source_kind: "path", source_label: "x", source_note: null,
      run_dir: dir, baseline: dir, workspace: dir, route: null, data_policy: null,
    };
    insertRun(db, { ...base, id: "editor-run", editor_folder: dir } as never);
    expect(claimNextRun(db, "hosted", 1, { editorRuns: false })).toBeUndefined();
    insertRun(db, { ...base, id: "web-run" } as never);
    expect(claimNextRun(db, "hosted", 1, { editorRuns: false })?.id).toBe("web-run");
    expect(claimNextRun(db, "local", 2)?.id).toBe("editor-run");
    db.close();
  });
});

describe("naming a program on Windows (cmd.exe)", () => {
  it("starts a program built in the working copy however the model names it; python3 becomes python", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-argv-"));
    fs.writeFileSync(path.join(dir, "game.exe"), "");
    fs.mkdirSync(path.join(dir, "build"));
    fs.writeFileSync(path.join(dir, "build", "app.exe"), "");
    expect(windowsArgv(["./game"], dir)).toEqual([".\\game"]);
    expect(windowsArgv(["game", "--x"], dir)).toEqual([".\\game", "--x"]);
    expect(windowsArgv(["game.exe"], dir)).toEqual([".\\game.exe"]);
    expect(windowsArgv(["./build/app"], dir)).toEqual([".\\build\\app"]);
    expect(windowsArgv(["g++", "game.cpp"], dir)).toEqual(["g++", "game.cpp"]);
    expect(windowsArgv(["./missing"], dir)).toEqual(["./missing"]);
    expect(windowsArgv(["../outside"], dir)).toEqual(["../outside"]);
    expect(windowsArgv(["python3", "a.py"], dir)).toEqual(["python", "a.py"]);
    expect(windowsArgv(["pip3", "install", "x"], dir)).toEqual(["pip", "install", "x"]);
  });
});

const serverJs = "require('http').createServer((q,r)=>r.end('hello-from-server')).listen(Number(process.argv[2]),()=>console.log('listening on '+process.argv[2]))\n";
// A port the OS says is free. A random one can fall in a range Windows reserves (Hyper-V / Docker),
// where listening fails at once.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}
const fetchJs = "fetch('http://127.0.0.1:'+process.argv[2]).then(r=>r.text()).then(t=>console.log(t),e=>{console.log('DOWN');})\n";

describe("programs that keep running (servers)", () => {
  it("this computer: starts in the background, answers other commands, shows output, stops (tree), and stops when the reply ends", async () => {
    const host = new HostSandbox();
    fs.writeFileSync(path.join(ws, "server.js"), serverJs);
    fs.writeFileSync(path.join(ws, "fetch.js"), fetchJs);
    const port = await freePort();
    const st = await host.startBackground(`node server.js ${port}`, opts);
    expect(st.running).toBe(true);
    expect(st.stdout).toMatch(new RegExp(`listening on ${port}`));
    expect((await host.runShell(`node fetch.js ${port}`, opts)).stdout.trim()).toBe("hello-from-server");
    expect((await host.background(st.id, false))!.running).toBe(true);
    const stopped = await host.background(st.id, true);
    expect(stopped!.running).toBe(false);
    expect((await host.runShell(`node fetch.js ${port}`, opts)).stdout.trim()).toBe("DOWN");
    // dispose (end of reply) stops whatever is still running
    const port2 = await freePort();
    const second = await host.startBackground(`node server.js ${port2}`, opts);
    expect(second.running).toBe(true);
    await host.dispose();
    expect((await host.background(second.id, false))!.running).toBe(false);
    expect((await host.runShell(`node fetch.js ${port2}`, opts)).stdout.trim()).toBe("DOWN");
  }, 60_000);
  it("a program that exits at once is reported as exited, with its output", async () => {
    const host = new HostSandbox();
    const st = await host.startBackground("node -e \"console.log('quick')\"", opts);
    expect(st.running).toBe(false);
    expect(st.exitCode).toBe(0);
    expect(st.stdout.trim()).toBe("quick");
  });
  it.skipIf(!dockerUp)("Docker: a server in the reply's container answers, then stops", async () => {
    const session = new DockerSessionSandbox("test-run-bg01");
    try {
      const st = await session.startBackground("node server.js 3000", opts);
      expect(st.running).toBe(true);
      expect((await session.runShell("node fetch.js 3000", opts)).stdout.trim()).toBe("hello-from-server");
      const stopped = await session.background(st.id, true);
      expect(stopped!.running).toBe(false);
      expect((await session.runShell("node fetch.js 3000", opts)).stdout.trim()).toBe("DOWN");
    } finally {
      await session.dispose();
    }
  }, 120_000);
  it("the tool: background 'true' starts it; command_output reads and stops it; the locked sandbox refuses", async () => {
    const host = new HostSandbox();
    const journal = { getTool: () => undefined, startTool() {}, finishTool() {} };
    const ctx = { workspaceRoot: ws, sandbox: host, settings: { ...DEFAULT_SETTINGS, commands: "computer" as const }, journal };
    const port = 40000 + Math.floor(Math.random() * 20000);
    const a = await executeTool({ id: "b1", name: "run_command", args: { command: `node server.js ${port}`, background: "true" } }, ctx as never);
    expect(a.result.ok).toBe(true);
    expect(a.result.output).toMatch(/RUNNING in the background as bg_1/);
    const b = await executeTool({ id: "b2", name: "command_output", args: { id: "bg_1", stop: "true" } }, ctx as never);
    expect(b.result.output).toMatch(/EXITED/);
    const locked = { status: host.status, runCommand: host.runCommand };
    const c = await executeTool({ id: "b3", name: "run_command", args: { command: "npm start", background: "true" } }, { ...ctx, sandbox: locked, settings: DEFAULT_SETTINGS } as never);
    expect(c.result.ok).toBe(false);
    expect(c.result.output).toMatch(/not available here/);
    await host.dispose();
  }, 60_000);
});

describe("a missing program: the model is told to install it, not to switch languages", () => {
  it("recognises sh, bash, cmd.exe and PowerShell wording", () => {
    expect(missingProgram("sh: go: not found")).toBe("go");
    expect(missingProgram("/bin/sh: line 1: cargo: not found")).toBe("cargo");
    expect(missingProgram("bash: rustc: command not found")).toBe("rustc");
    expect(missingProgram("'ruby' is not recognized as an internal or external command,")).toBe("ruby");
    expect(missingProgram("The term 'php' is not recognized as the name of a cmdlet")).toBe("php");
    expect(missingProgram("Error: Cannot find module 'express'")).toBeUndefined();
  });
  it("adds the runner's install command to the failed command's result", async () => {
    const journal = { getTool: () => undefined, startTool() {}, finishTool() {} };
    const docker = new DockerSessionSandbox("hint-test");
    const fake = {
      status: async () => ({ available: true, kind: "docker" as const, image: "", detail: "", limits: { memory: "", cpus: "", pids: 0, user: "" } }),
      runCommand: async () => ({ exitCode: 127, stdout: "", stderr: "sh: go: not found", timedOut: false, cancelled: false, durationMs: 1 }),
      runShell: async () => ({ exitCode: 127, stdout: "", stderr: "sh: go: not found", timedOut: false, cancelled: false, durationMs: 1 }),
      installHint: (p: string) => docker.installHint(p),
    };
    const out = await executeTool({ id: "m1", name: "run_command", args: { command: "go run main.go" } }, { workspaceRoot: ws, sandbox: fake, settings: { ...DEFAULT_SETTINGS, commands: "docker" as const }, journal } as never);
    expect(out.result.output).toMatch(/"go" is not installed here\. In this container \(Alpine Linux, root\) run: apk add --no-cache go/);
    expect(out.result.output).toMatch(/do not switch to a different language/);
    expect(new HostSandbox().installHint("go")).toMatch(process.platform === "win32" ? /winget install --id GoLang\.Go -e/ : /package manager/);
  });
});

describe("build output the model's tools create is not offered as a change", () => {
  it("follows .gitignore files in the working copy (e.g. cargo's target/) and hides Python caches, even outside Git", async () => {
    const { agentChanges } = await import("../src/core/editorSnapshot");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rb-ignore-test-"));
    const [folder, baseline, workspace] = ["folder", "baseline", "workspace"].map((d) => path.join(root, d));
    for (const d of [folder, baseline, workspace]) fs.mkdirSync(d);
    const put = (rel: string, text = "x") => {
      fs.mkdirSync(path.dirname(path.join(workspace, rel)), { recursive: true });
      fs.writeFileSync(path.join(workspace, rel), text);
    };
    put(".gitignore", "/target\n");
    put("Cargo.toml", "[package]\n");
    put("src/main.rs", "fn main() {}\n");
    put("target/debug/app.d", "dep");
    put("target/.rustc_info.json", "{}");
    put("tool/__pycache__/m.cpython-312.pyc", "pyc");
    put(".venv/bin/python", "py");
    const paths = agentChanges(baseline, workspace, folder, false).map((c) => c.path);
    expect(paths).toEqual([".gitignore", "Cargo.toml", "src/main.rs"]);
  });
});

describe("what the model is told about commands", () => {
  it("a real-shell runner gets the install-what-is-missing prompt; the locked sandbox keeps its own", async () => {
    const { sessionPrefix, SYSTEM_PROMPT } = await import("../src/core/harness");
    const shell = (sessionPrefix({ task: "t", ledger: [], workspaceRoot: ws, shell: true })[0] as { content: string }).content;
    const locked = (sessionPrefix({ task: "t", ledger: [], workspaceRoot: ws })[0] as { content: string }).content;
    expect(shell).toMatch(/install it with a command \(the user approves each command\) and continue/);
    expect(shell).not.toMatch(/without network access/);
    expect(locked.startsWith(SYSTEM_PROMPT)).toBe(true);
    expect(locked).toMatch(/without network access/);
  });
});

describe("long, duplicated turns and false 'failed' checks (real run: Rust on this computer, GPT-6.2 Sol)", () => {
  it("with a real-shell runner, one agent does the work (no planner + coder + test writer asking twice)", async () => {
    const { chooseStrategy } = await import("../src/core/orchestrator");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-strategy-"));
    fs.writeFileSync(path.join(dir, "app.js"), "console.log(1)\n");
    const task = "create a new file for rust and write the code for number of islands and run it with sample tests";
    expect(chooseStrategy(task, dir, "auto", true, false).strategy).toBe("team"); // web app / locked sandbox: unchanged
    expect(chooseStrategy(task, dir, "auto", true, true).strategy).toBe("direct");
    expect(chooseStrategy(task, dir, "team", true, true).strategy).toBe("team"); // an explicit choice still wins
  });
  it("a check that fails only because a program is missing where checks run is 'not run', never failed or passed", async () => {
    const { runVerification, verdictOf } = await import("../src/core/verify");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rb-verify-missing-"));
    const [baseline, workspace, scratch] = ["baseline", "workspace", "scratch"].map((d) => path.join(root, d));
    for (const d of [baseline, workspace]) {
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
      fs.writeFileSync(path.join(d, "lib.test.js"), "test('x', () => {})\n");
    }
    fs.writeFileSync(path.join(workspace, "islands.test.js"), "spawnSync('rustc')\n");
    const sandbox = {
      status: async () => ({ available: true, kind: "docker" as const, image: "", detail: "", limits: { memory: "", cpus: "", pids: 0, user: "" } }),
      runCommand: async (argv: string[]) =>
        argv.includes("islands.test.js")
          ? { exitCode: 1, stdout: "not ok 1 - compiles\n  error: 'spawnSync rustc ENOENT'", stderr: "", timedOut: false, cancelled: false, durationMs: 1 }
          : { exitCode: 0, stdout: "ok", stderr: "", timedOut: false, cancelled: false, durationMs: 1 },
    };
    const checks = await runVerification({ baseline, workspace, scratchDir: scratch, sandbox, timeoutMs: 10_000 });
    const by = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(by.existing_tests.status).toBe("passed");
    expect(by.agent_tests.status).toBe("not_run");
    expect(by.agent_tests.detail).toMatch(/need "rustc", which Runback's check sandbox doesn't have\. This is not a failure of the code/);
    expect(by.agent_tests_fail_before.status).toBe("not_run");
    expect(verdictOf(checks)).toBe("unverified"); // not "checks_failed": no repair round for a missing compiler
  });
});

describe("Approve: Auto (VS Code chats)", () => {
  it("approves at once when on, waits when off, and approves a waiting request when switched on", async () => {
    const { openDb, insertRun, getRun } = await import("../src/store/db");
    const { DbApprovalGate } = await import("../src/worker/worker");
    const { setEditorAutoApprove } = await import("../src/server/editorService");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-auto-"));
    const db = openDb(path.join(dir, "t.db"));
    const base = {
      task: "t", model_id: "mock-editor-v1", provider: "mock", source_kind: "path", source_label: "x", source_note: null,
      run_dir: dir, baseline: dir, workspace: dir, route: null, data_policy: null, editor_folder: dir,
    };
    const call = (id: string) => ({ id, name: "run_command", args: { command: "npm install" } });
    insertRun(db, { ...base, id: "auto-on", settings: JSON.stringify({ commands: "computer", autoApprove: true }) } as never);
    expect(await new DbApprovalGate(db, "auto-on", "main", 20).request(call("a"), "asks")).toBe("approved");

    insertRun(db, { ...base, id: "auto-off", settings: JSON.stringify({ commands: "computer" }) } as never);
    const waiting = new DbApprovalGate(db, "auto-off", "main", 20).request(call("b"), "asks");
    const early = await Promise.race([waiting, new Promise((r) => setTimeout(() => r("still waiting"), 200))]);
    expect(early).toBe("still waiting");
    expect(getRun(db, "auto-off")!.status).toBe("awaiting_approval");
    // The panel's switch (the chat's latest turn is this run).
    expect(setEditorAutoApprove(db, "auto-off", true)).toEqual({ autoApprove: true });
    expect(await waiting).toBe("approved");
    expect(() => setEditorAutoApprove(db, "auto-off", "yes")).toThrow(/true or false/);
    db.close();
  });
  it("can't be switched on from a web request (the hosted service shares this code)", () => {
    expect(sanitizeSettings({ autoApprove: true } as never).autoApprove).toBeUndefined();
  });
  it("a web-app run (no VS Code folder) never auto-approves, even if its settings say so", async () => {
    const { openDb, insertRun } = await import("../src/store/db");
    const { DbApprovalGate } = await import("../src/worker/worker");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-auto-web-"));
    const db = openDb(path.join(dir, "t.db"));
    insertRun(db, {
      id: "web", task: "t", model_id: "m", provider: "mock", source_kind: "path", source_label: "x", source_note: null,
      run_dir: dir, baseline: dir, workspace: dir, route: null, data_policy: null, settings: JSON.stringify({ autoApprove: true }),
    } as never);
    const stop = new AbortController();
    const pending = new DbApprovalGate(db, "web", "main", 20).request({ id: "w", name: "run_command", args: { command: "node x" } }, "asks", stop.signal).catch(() => "cancelled");
    const r = await Promise.race([pending, new Promise((res) => setTimeout(() => res("still waiting"), 200))]);
    expect(r).toBe("still waiting");
    stop.abort();
    expect(await pending).toBe("cancelled");
    db.close();
  });
});
