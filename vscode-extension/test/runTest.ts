import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runTests } from "@vscode/test-electron";
import { CREDENTIAL_ENV_VARS } from "../../src/env";
import { hostedService } from "../../src/hosted/service";

// Milestone 17: `npm run ext:test`. Real VS Code, real Runback (server + worker as separate
// processes, temp data folder, free port, no API keys, scripted $0 models), real Docker checks.
// It downloads VS Code into .vscode-test/ the first time (VSCODE_TEST_VERSION, default "stable").

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, "..");
const repoRoot = path.resolve(extensionPath, "..");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function launch(name: string, file: string, env: NodeJS.ProcessEnv, log: number): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", path.join(repoRoot, file)], { cwd: repoRoot, env, stdio: ["ignore", log, log] });
  child.on("exit", (code, signal) => fs.writeSync(log, `[ext-test] ${name} exited (${signal ?? code})\n`));
  return child;
}

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-ext-ws-"));
  const w = (rel: string, text: string) => fs.writeFileSync(path.join(dir, rel), text);
  w("package.json", JSON.stringify({ name: "ext-test-project", version: "1.0.0", private: true, scripts: { test: "node --test" } }, null, 2) + "\n");
  w("app.js", "const lib = require('./lib.js');\nconsole.log(lib.add(1, 2));\n");
  w("lib.js", "exports.add = (a, b) => a + b;\n");
  w("lib.test.js", "const test = require('node:test');\nconst assert = require('node:assert');\nconst lib = require('./lib.js');\ntest('add', () => assert.strictEqual(lib.add(2, 3), 5));\n");
  w(".gitignore", "node_modules/\n");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return fs.realpathSync.native(dir);
}

/**
 * Milestone 23: a test Runback website (this process, temp folder, scripted models, $0) for
 * "Runback: Link to Runback web". One account signs up and asks for a link code, as a person would
 * on the website; the suite links with it and checks the website's list of that account's computers.
 */
async function testWebsite() {
  const origin = "https://runback-web.test";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-ext-site-"));
  fs.writeFileSync(path.join(dir, "index.html"), "<html><head></head><body></body></html>");
  const site = hostedService({
    directory: path.join(dir, "hosted"),
    webDir: dir,
    origin,
    models: ["mock-chat-v1"],
    limits: { userDailyUsd: 1, serviceUsd: 1, parallel: 1, callsPerMinute: 60 },
    adminEmail: "owner@runback-web.test",
    link: { onlineMs: 5000, maxWaitMs: 1000 },
  });
  const server = site.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const email = "person@runback-web.test";
  const r = await fetch(`${address}/account/signup`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ email, password: "a good password" }) });
  const cookie = r.headers.get("set-cookie")?.match(/(__Host-runback=[\w-]+)/)?.[1];
  if (!cookie) throw new Error(`test website: sign-up failed (${r.status})`);
  const html = await (await fetch(`${address}/`, { headers: { cookie } })).text();
  const account = JSON.parse(html.match(/window\.runbackAccount=(.*?);<\/script>/)![1]).id as string;
  const c = await fetch(`${address}/api/link/codes`, { method: "POST", headers: { origin, cookie, "X-Runback-Account": account } });
  const { code } = (await c.json()) as { code: string };
  if (c.status !== 201 || !code) throw new Error(`test website: no link code (${c.status})`);
  const env = { RUNBACK_TEST_WEB: address, RUNBACK_TEST_WEB_ORIGIN: origin, RUNBACK_TEST_WEB_COOKIE: cookie, RUNBACK_TEST_WEB_ACCOUNT: account, RUNBACK_TEST_WEB_EMAIL: email, RUNBACK_TEST_WEB_CODE: code };
  return {
    env,
    close: async () => {
      server.close();
      await site.close();
    },
  };
}

async function main() {
  console.log("[ext-test] building the extension…");
  execFileSync(process.execPath, [path.join(extensionPath, "build.mjs")], { cwd: repoRoot, stdio: "inherit" });

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-ext-data-"));
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: "0", HANDOFF_LAB_DATA_DIR: dataDir };
  for (const key of CREDENTIAL_ENV_VARS) env[key] = ""; // empty values also stop .env keys from loading
  delete env.HANDOFF_LAB_MOCK_DELAY_MS;
  const logFile = path.join(dataDir, "engine.log");
  const log = fs.openSync(logFile, "a");
  const server = launch("server", "src/server/index.ts", env, log);
  const worker = launch("worker", "src/worker/index.ts", env, log);
  const stop = () => {
    server.kill();
    worker.kill();
  };
  process.on("exit", stop);

  const engineFile = path.join(dataDir, "engine.json");
  for (let i = 0; i < 300 && !fs.existsSync(engineFile); i++) await sleep(100);
  if (!fs.existsSync(engineFile)) throw new Error(`Runback didn't start; see ${logFile}`);
  console.log(`[ext-test] Runback is running (data: ${dataDir}, log: ${logFile})`);
  const website = await testWebsite();
  console.log(`[ext-test] test Runback website: ${website.env.RUNBACK_TEST_WEB}`);

  const workspace = makeProject();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "rb-ext-user-"));
  fs.mkdirSync(path.join(userData, "User"), { recursive: true });
  // A clean profile: no telemetry prompts, no auto save unless a test turns it on.
  fs.writeFileSync(path.join(userData, "User", "settings.json"), JSON.stringify({ "files.autoSave": "off", "workbench.startupEditor": "none", "telemetry.telemetryLevel": "off", "git.enabled": false, "security.workspace.trust.enabled": false }, null, 2));

  // Optional (docs): the suite asks for a screenshot by writing <name>.request; we capture the window.
  const shots = process.argv.includes("--screenshots") ? fs.mkdtempSync(path.join(os.tmpdir(), "rb-ext-shots-")) : "";
  const watcher = shots
    ? setInterval(() => {
        for (const f of fs.readdirSync(shots).filter((x) => x.endsWith(".request"))) {
          const name = f.replace(/\.request$/, "");
          fs.rmSync(path.join(shots, f));
          try {
            execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(here, "screenshot.ps1"), "-Out", path.join(shots, `${name}.png`)], { stdio: "inherit" });
          } catch (err) {
            console.error(`[ext-test] screenshot ${name} failed: ${(err as Error).message}`);
          }
          fs.writeFileSync(path.join(shots, `${name}.done`), "");
        }
      }, 300)
    : null;

  let code = 0;
  try {
    code = await runTests({
      version: process.env.VSCODE_TEST_VERSION ?? "stable",
      extensionDevelopmentPath: extensionPath,
      extensionTestsPath: path.join(extensionPath, "dist", "test", "suite.cjs"),
      launchArgs: [workspace, "--disable-extensions", "--user-data-dir", userData, "--skip-welcome", "--skip-release-notes"],
      extensionTestsEnv: {
        RUNBACK_ENGINE_PATH: repoRoot,
        RUNBACK_DATA_DIR: dataDir,
        RUNBACK_TEST_WORKER_PID: String(worker.pid ?? ""),
        RUNBACK_TEST_WORKSPACE: workspace,
        RUNBACK_TEST_SCREENSHOTS: shots,
        ...website.env,
      },
    });
  } catch (err) {
    console.error(`[ext-test] VS Code tests failed to run: ${(err as Error).message}`);
    code = 1;
  } finally {
    stop();
    if (watcher) clearInterval(watcher);
    await website.close().catch(() => undefined);
  }
  console.log(`[ext-test] engine log: ${logFile}`);
  if (shots) console.log(`[ext-test] screenshots: ${shots}`);
  process.exit(code);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
