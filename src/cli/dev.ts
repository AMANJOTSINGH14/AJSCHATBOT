import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { repoRoot } from "../config";
import { DockerSandbox } from "../sandbox/docker";

// `npm run demo`: starts the web server and the worker as two separate processes.
// Type "rs" + Enter to hard-kill and restart the worker (to try crash recovery),
// "q" + Enter (or Ctrl+C) to quit.

const port = process.env.PORT ?? "5317";

function launch(name: string, file: string): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", path.join(repoRoot, file)], {
    cwd: repoRoot,
    env: { ...process.env, PORT: port, HANDOFF_LAB_PARENT_PID: String(process.pid) },
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.on("exit", (code, signal) => {
    if (quitting) return;
    console.log(`[demo] ${name} exited (${signal ?? code})`);
    if (name === "server") {
      console.log("[demo] the web server stopped, so the demo is shutting down.");
      quit();
    }
  });
  return child;
}

let quitting = false;
const sandbox = new DockerSandbox();
const status = await sandbox.status();
console.log("");
console.log("  AJS — MOCK DEMO (scripted models: no API keys, no network calls, $0)");
console.log(`  Sandbox: ${status.available ? "READY" : "UNAVAILABLE"} — ${status.detail}`);
if (!status.available && status.detail.includes("missing")) {
  console.log(`  Pulling ${sandbox.image} so commands can run in the sandbox...`);
  await new Promise((resolve) => spawn("docker", ["pull", sandbox.image], { stdio: "inherit" }).on("exit", resolve));
}
console.log(`  Open http://localhost:${port} and click "Try the demo" (walkthrough: docs/DEMO.md)`);
console.log('  Type "rs" + Enter to kill -9 and restart the worker, "q" + Enter to quit.');
console.log("");

const server = launch("server", "src/server/index.ts");
let worker = launch("worker", "src/worker/index.ts");

const quit = () => {
  quitting = true;
  server.kill();
  worker.kill();
  setTimeout(() => process.exit(0), 300);
};
process.on("SIGINT", quit);

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = line.trim();
  if (cmd === "rs") {
    console.log("[demo] killing worker (SIGKILL, no cleanup) and starting a new one...");
    worker.kill("SIGKILL");
    worker = launch("worker", "src/worker/index.ts");
  } else if (cmd === "q") {
    quit();
  }
});
