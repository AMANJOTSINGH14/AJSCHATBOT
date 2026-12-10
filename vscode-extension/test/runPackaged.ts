import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { downloadAndUnzipVSCode, runTests, runVSCodeCommand } from "@vscode/test-electron";
import { CREDENTIAL_ENV_VARS } from "../../src/env";
import { buildPackage, packageFiles, zipNames } from "../package.mjs";

// Milestone 21: `npm run ext:test:packaged`. Builds the .vsix, checks what is in it, installs it with
// `code --install-extension` into an EMPTY extensions folder of the test VS Code (never your own VS
// Code's), then opens that VS Code with no Runback running: the installed extension must start Runback
// by itself, connect, render the panel and run a scripted ($0) turn. Afterwards the processes it
// started must be gone.

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, "..");
const repoRoot = path.resolve(extensionPath, "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const EXPECTED = ["[Content_Types].xml", "extension.vsixmanifest", "extension/package.json", "extension/README.md", "extension/dist/extension.cjs", "extension/dist/webview/main.css", "extension/dist/webview/main.js", "extension/media/runback.svg"];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-pkg-ws-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pkg-test-project", version: "1.0.0", private: true }, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "app.js"), "console.log(1 + 2);\n");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return fs.realpathSync.native(dir);
}

async function main() {
  let failed = 0;
  const check = (ok: boolean, label: string, detail = "") => {
    console.log(`  ${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
    if (!ok) failed++;
  };

  console.log("[ext-pkg] building and packaging…");
  const { file: vsix, names } = buildPackage();
  const inZip = zipNames(fs.readFileSync(vsix));
  check(JSON.stringify([...inZip].sort()) === JSON.stringify([...EXPECTED].sort()), "the .vsix holds exactly the built extension, the panel, its icon, README and manifests", inZip.join(", "));
  check(JSON.stringify(inZip) === JSON.stringify(names) && packageFiles().length === EXPECTED.length - 2, "what was written is what was read back");
  console.log(`  ${path.basename(vsix)}: ${(fs.statSync(vsix).size / 1024).toFixed(0)} KB`);

  const version = process.env.VSCODE_TEST_VERSION ?? "stable";
  const exe = await downloadAndUnzipVSCode(version);
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-pkg-ext-"));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "rb-pkg-user-"));
  const profile = ["--extensions-dir", extDir, "--user-data-dir", userData];
  const install = await runVSCodeCommand(["--install-extension", vsix, ...profile], { version, reuseMachineInstall: true });
  console.log(`  ${install.stdout.trim().split(/\r?\n/).join(" / ")}`);
  const listed = (await runVSCodeCommand(["--list-extensions", "--show-versions", ...profile], { version, reuseMachineInstall: true })).stdout.trim();
  check(listed.split(/\r?\n/).includes("local.runback@0.1.0"), "installed with code --install-extension into an empty extensions folder and listed", listed);
  const installed = fs.readdirSync(extDir).find((d) => d.toLowerCase().startsWith("local.runback-"));
  check(Boolean(installed), "the install folder exists", installed ?? "(missing)");
  if (failed || !installed) process.exit(1);

  // A clean profile that knows where Runback is (as "Where is Runback?" would store it) and a fresh data folder.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-pkg-data-"));
  fs.mkdirSync(path.join(userData, "User"), { recursive: true });
  fs.writeFileSync(
    path.join(userData, "User", "settings.json"),
    JSON.stringify({ "runback.enginePath": repoRoot, "runback.dataDir": dataDir, "files.autoSave": "off", "workbench.startupEditor": "none", "telemetry.telemetryLevel": "off", "git.enabled": false, "security.workspace.trust.enabled": false, "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false }, null, 2),
  );
  // An empty extension under development: runTests needs one, and Runback itself must load from the install folder.
  const host = fs.mkdtempSync(path.join(os.tmpdir(), "rb-pkg-host-"));
  fs.writeFileSync(path.join(host, "package.json"), JSON.stringify({ name: "runback-smoke-host", publisher: "local", version: "0.0.0", engines: { vscode: "^1.93.0" } }));

  // The usual port is taken, so the automatic start has to retry on a free one.
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const blockedPort = (blocker.address() as net.AddressInfo).port;

  for (const key of CREDENTIAL_ENV_VARS) process.env[key] = ""; // no API keys: scripted models only ($0); empty also stops .env keys
  for (const key of ["HANDOFF_LAB_MOCK_DELAY_MS", "HANDOFF_LAB_DATA_DIR", "RUNBACK_ENGINE_PATH", "RUNBACK_DATA_DIR", "HANDOFF_LAB_PARENT_PID"]) delete process.env[key];
  const workspace = makeProject();
  const pidFile = path.join(dataDir, "smoke-pids.json");

  let code = 0;
  try {
    code = await runTests({
      vscodeExecutablePath: exe,
      extensionDevelopmentPath: host,
      extensionTestsPath: path.join(extensionPath, "dist", "test", "smoke.cjs"),
      launchArgs: [workspace, ...profile, "--skip-welcome", "--skip-release-notes"],
      extensionTestsEnv: { PORT: String(blockedPort), RUNBACK_TEST_WORKSPACE: workspace, RUNBACK_SMOKE_EXT_DIR: extDir, RUNBACK_SMOKE_PIDS: pidFile, RUNBACK_SMOKE_BLOCKED_PORT: String(blockedPort) },
    });
  } catch (err) {
    console.error(`[ext-pkg] VS Code tests failed: ${(err as Error).message}`);
    code = 1;
  } finally {
    blocker.close();
  }
  if (code) failed++;

  const pids: number[] = fs.existsSync(pidFile) ? JSON.parse(fs.readFileSync(pidFile, "utf8")) : [];
  check(pids.length === 2, "the extension reported the two processes it started", JSON.stringify(pids));
  const t0 = Date.now();
  while (pids.some(alive) && Date.now() - t0 < 15_000) await sleep(250);
  const left = pids.filter(alive);
  check(left.length === 0, "the server and worker it started are gone after VS Code closed", left.length ? `still running: ${left.join(", ")}` : `gone within ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  for (const pid of left) {
    try {
      process.kill(pid); // only the processes this test's VS Code started
    } catch {
      /* gone meanwhile */
    }
  }
  console.log(`[ext-pkg] data: ${dataDir}`);
  console.log(failed ? `[ext-pkg] ${failed} check(s) failed` : "[ext-pkg] all packaged checks passed");
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
