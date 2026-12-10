import crypto from "node:crypto";
import * as vscode from "vscode";
import { Controller } from "./controller";
import type { ViewAction } from "./viewState";

// Milestone 17: Runback in VS Code. The chat panel is a webview that only renders state and sends
// back user actions; every call to Runback is made here, in the extension host, with the token.

export interface RunbackApi {
  controller: Controller;
}

export async function activate(context: vscode.ExtensionContext): Promise<RunbackApi> {
  const controller = new Controller(context);
  context.subscriptions.push(controller);
  const provider = new ChatViewProvider(context.extensionUri, controller);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("runback.chat", provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("runback.focus", () => vscode.commands.executeCommand("runback.chat.focus")),
    vscode.commands.registerCommand("runback.start", () => controller.start()),
    vscode.commands.registerCommand("runback.locate", () => controller.locate()),
    vscode.commands.registerCommand("runback.newChat", () => controller.newChat()),
    vscode.commands.registerCommand("runback.applyAll", () => controller.apply()),
    vscode.commands.registerCommand("runback.recheck", () => controller.recheck()),
    // Milestone 20: from the Explorer (one or several selected), the editor tab, the panel or the palette.
    vscode.commands.registerCommand("runback.lock", (uri?: vscode.Uri | string, uris?: vscode.Uri[]) => controller.lock(uris && uris.length > 1 ? uris : uri)),
    vscode.commands.registerCommand("runback.unlock", (uri?: vscode.Uri | string) => controller.unlock(uri)),
    // Milestone 21: run by the "Fix with Runback" quick fix (the lightbulb on an error or warning).
    vscode.commands.registerCommand("runback.fixProblem", (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) => controller.fixProblem(uri, diagnostic)),
    // Milestone 23: see and continue this computer's VS Code chats on a Runback website.
    vscode.commands.registerCommand("runback.linkWeb", (args?: { address?: string; code?: string; mode?: "continue" | "view" }) => controller.linkWeb(args)),
    vscode.commands.registerCommand("runback.unlinkWeb", (confirm?: boolean) => controller.unlinkWeb(confirm !== false)),
  );
  await controller.connect();
  return { controller };
}

export function deactivate(): void {}

class ChatViewProvider implements vscode.WebviewViewProvider {
  constructor(private readonly extensionUri: vscode.Uri, private readonly controller: Controller) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    const dist = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
    view.webview.options = { enableScripts: true, localResourceRoots: [dist] };
    const nonce = crypto.randomBytes(16).toString("base64");
    const script = view.webview.asWebviewUri(vscode.Uri.joinPath(dist, "main.js"));
    const style = view.webview.asWebviewUri(vscode.Uri.joinPath(dist, "main.css"));
    const csp = view.webview.cspSource;
    // Strict policy: only this extension's own script (by nonce) and styles; no network access at all.
    view.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${csp} data:; style-src ${csp}; font-src ${csp}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>Runback</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}">
  // Report anything that stops the panel from working (a script that fails to load included) to the extension.
  window.__runbackVscode = acquireVsCodeApi();
  const report = (message) => window.__runbackVscode.postMessage({ type: "panelError", message: String(message) });
  window.addEventListener("error", (e) => report(e.error && e.error.stack ? e.error.stack : e.message || (e.target && (e.target.src || e.target.href) ? "Couldn't load " + (e.target.src || e.target.href) : "error")), true);
  window.addEventListener("unhandledrejection", (e) => report(e.reason && e.reason.stack ? e.reason.stack : e.reason));
</script>
<script type="module" nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
    const sub = this.controller.onState((state) => void view.webview.postMessage({ type: "state", state }));
    view.webview.onDidReceiveMessage((a: ViewAction) => void this.controller.handle(a));
    view.onDidDispose(() => sub.dispose());
  }
}
