import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist");
fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "worker", "codemode-worker.ts")],
  outfile: path.join(outDir, "codemode-worker.mjs"),
  bundle: true,
  format: "esm",
  target: "es2023",
  platform: "neutral",
  conditions: ["workerd", "worker", "browser", "import"],
  external: ["cloudflare:workers", "node:*"],
  logLevel: "info",
});
