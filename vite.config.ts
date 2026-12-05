import react from "@vitejs/plugin-react";
import path from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  root: path.resolve(__dirname, "src/web"),
  plugins: [react()],
  build: { outDir: path.resolve(__dirname, "dist/web"), emptyOutDir: true },
  server: { port: 5318, proxy: { "/api": "http://127.0.0.1:5317" } },
});
