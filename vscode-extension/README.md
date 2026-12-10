# Runback for VS Code

Chat with Runback about the folder you have open. The agent works on a copy of your saved files. You review its changes in VS Code's diff view and apply them. Nothing in your folder changes until you press Apply.

## What you need

- The Runback folder (the repository), with its dependencies installed (`npm install`).
- Node.js 18.19 or newer on PATH.
- Docker Desktop, if commands should run in a container ("Commands: Docker").

## Install

```
npm run ext:package
code --install-extension vscode-extension/runback-0.1.0.vsix
```

The first time, the Runback panel asks where Runback is. Use **Where is Runback?** to choose the repository folder. The choice is stored in the `runback.enginePath` setting.

## Starting Runback

When the panel finds no running Runback, it starts the server and the worker in the background (setting `runback.autoStart`, on by default). Their output goes to the **Runback** output channel. A Runback started this way stops when the VS Code window closes. A Runback you started yourself (`npm run demo`, or **Start Runback**, which opens a terminal) is never stopped.

## What's in it

- **Chat**, with the file, selection, problems, Git changes and the last terminal command as context you can attach or remove.
- **Changes**: VS Code's diff view, then Apply everything, one file or one part. Your unsaved edits are never overwritten.
- **Fix with Runback** in the Quick Fix menu (the lightbulb, or Ctrl+.) on an error or warning.
- **Locks**: files the agent can't change. Right-click a file and choose "Runback: Lock for the agent".
- **Timeline**: compare with any checkpoint, rewind, or branch a new chat from any message.

The full guide is `docs/VSCODE.md` in the Runback repository.
