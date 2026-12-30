#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const LIFECYCLE_COMMANDS = new Set([
  "setup",
  "verify",
  "doctor",
  "update",
  "repair",
  "uninstall",
  "cloudflare",
  "isolate",
  "register-hosts",
]);

const args = process.argv.slice(2);
const firstArg = args[0];

const targetScript =
  firstArg && LIFECYCLE_COMMANDS.has(firstArg)
    ? path.join(rootDir, "scripts", "setup.mjs")
    : path.join(rootDir, "src", "mcp-gateway", "entry.ts");

const spawnArgs =
  firstArg && LIFECYCLE_COMMANDS.has(firstArg)
    ? [targetScript, ...args]
    : ["--import", "tsx", targetScript, ...args];

const child = spawn(process.execPath, spawnArgs, {
  cwd: rootDir,
  stdio: "inherit",
  windowsHide: true,
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
