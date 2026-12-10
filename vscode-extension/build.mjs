// Milestone 17: builds the extension host (esbuild, CommonJS for VS Code) and the chat panel (Vite, React).
import { build as esbuild } from "esbuild";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as vite } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");

await esbuild({
  entryPoints: [path.join(here, "src/extension.ts")],
  outfile: path.join(here, "dist/extension.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  sourcemap: true,
  logLevel: "info",
});

await esbuild({
  entryPoints: [path.join(here, "test/suite/index.ts")],
  outfile: path.join(here, "dist/test/suite.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  sourcemap: true,
  logLevel: "info",
});

// Milestone 21: the smoke test that runs inside a VS Code with the installed .vsix (test/runPackaged.ts).
await esbuild({
  entryPoints: [path.join(here, "test/smoke/index.ts")],
  outfile: path.join(here, "dist/test/smoke.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  sourcemap: true,
  logLevel: "info",
});

await vite({
  configFile: false,
  root: path.join(here, "webview"),
  plugins: [react()],
  logLevel: "warn",
  build: {
    outDir: path.join(here, "dist/webview"),
    emptyOutDir: true,
    watch: watch ? {} : null,
    minify: false, // readable stack traces in the Runback output channel; the panel is loaded locally
    rollupOptions: {
      input: path.join(here, "webview/main.tsx"),
      output: { entryFileNames: "main.js", assetFileNames: "main[extname]", format: "es" },
    },
  },
});
console.log("Built vscode-extension/dist");
