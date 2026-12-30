#!/usr/bin/env node
/**
 * Code Mode Self-Setup Entrypoint (Zero external dependencies before npm ci).
 * Runs natively on Node.js >= 24.0.0.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
if (nodeMajor < 24) {
  console.error(
    `[codemode-setup] ERROR: Node.js >= 24.0.0 is required (found v${process.versions.node}).`,
  );
  console.error(
    "Install Node.js 24+: https://nodejs.org/ (Windows: winget install OpenJS.NodeJS.LTS)",
  );
  process.exit(1);
}

const argv = process.argv.slice(2);
const validCommands = new Set([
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

let command = "setup";
let flagArgs = argv;
if (argv[0] && validCommands.has(argv[0])) {
  command = argv[0];
  flagArgs = argv.slice(1);
}

function hasFlag(name) {
  return flagArgs.includes(name);
}

function getFlag(name) {
  const idx = flagArgs.indexOf(name);
  if (idx >= 0 && idx + 1 < flagArgs.length) {
    return flagArgs[idx + 1];
  }
  const prefixed = flagArgs.find((a) => a.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : undefined;
}

if (hasFlag("--help") || hasFlag("-h")) {
  console.log(`Code Mode Self-Setup & Lifecycle CLI

Usage:
  node scripts/setup.mjs [command] [options]

Commands:
  setup        Full idempotent bootstrap (default)
  verify       Run full health & workerd sandbox verification
  doctor       Diagnose runtime, config, build, MCP, and Cloudflare status
  update       Reinstall dependencies, rebuild worker, and re-verify
  repair       Force clean rebuild and re-verify
  uninstall    Remove only local installer-managed build/data/logs/state
  cloudflare   Provision or verify optional Cloudflare Cloud Worker
  isolate         Unified host context isolation: route Gemini & Codex MCPs -> Code Mode & offload skills -> CapWiki
  register-hosts  Auto-register Code Mode in detected MCP hosts (Antigravity/Gemini, Codex, Claude Desktop, Cursor) with backup & rollback

Options:
  --mode <local|cloud|hybrid>      Execution & deployment mode (default: local)
  --profile <name>                 Active MCP profile (default: core)
  --enable <id1,id2>               Enable optional MCP integrations from catalog
  --isolate-context                During setup, also extract host MCPs -> Code Mode & host skills -> CapWiki
  --action <audit|apply|restore>   Action for `isolate` command (default: audit)
  --keep-direct <id1,id2>          MCP servers to keep directly exposed in host context
  --keep-skills <s1,s2>            Host skills to keep pinned in host context
  --gemini-dir <path>              Custom ~/.gemini directory for MCP isolation
  --skill-source-dirs <p1,p2>      Host skill directories to extract into CapWiki cold storage
  --cold-skills-dir <path>         Target CapWiki cold skills directory
  --resume                         Resume from last checkpoint in .codemode-setup-state.json
  --dry-run                        Preview actions without modifying files or remote resources
  --non-interactive                Never prompt; fail fast if user input is needed
  --json                           Emit machine-readable JSON output
  --worker-name <name>             Cloudflare Worker name (cloud mode)
  --bridge-url <url>               Cloudflare Tunnel bridge URL (hybrid cloud mode)
  --account-id <id>                Cloudflare Account ID override
  --confirm-delete <workerName>    Explicit confirmation for remote Cloudflare Worker deletion
`);
  process.exit(0);
}

const dryRun = hasFlag("--dry-run");
const jsonOutput = hasFlag("--json");
const skipInstall = hasFlag("--skip-install");

// Bootstrap npm dependencies BEFORE importing TypeScript modules that may need node_modules
const nodeModulesDir = path.join(repoRoot, "node_modules");
if (
  (command === "setup" || command === "repair" || command === "update") &&
  !dryRun &&
  !skipInstall &&
  (!fs.existsSync(nodeModulesDir) || command === "repair" || command === "update")
) {
  if (!jsonOutput) {
    console.log(`[codemode-setup] Installing npm dependencies in ${repoRoot}...`);
  }
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const npmArgs = fs.existsSync(path.join(repoRoot, "package-lock.json"))
    ? ["ci", "--no-audit", "--no-fund"]
    : ["install", "--no-audit", "--no-fund"];
  execFileSync(npmBin, npmArgs, {
    cwd: repoRoot,
    stdio: jsonOutput ? "pipe" : "inherit",
    shell: process.platform === "win32",
  });
}

// Re-exec under tsx once node_modules is installed so TypeScript parameter properties
// in core runtime modules (e.g. workerd-host.ts) load cleanly under Node 24.
if (
  process.env.CODEMODE_SETUP_TSX_REEXEC !== "1" &&
  fs.existsSync(path.join(repoRoot, "node_modules", "tsx"))
) {
  try {
    execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), ...argv], {
      cwd: repoRoot,
      stdio: "inherit",
      env: { ...process.env, CODEMODE_SETUP_TSX_REEXEC: "1" },
    });
    process.exit(0);
  } catch (err) {
    process.exit(typeof err?.status === "number" ? err.status : 1);
  }
}

const { runLifecycle } = await import("../src/bootstrap/orchestrator.ts");

const splitCsv = (raw) =>
  raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

const enableIntegrations = splitCsv(getFlag("--enable"));
const isolateActionRaw = getFlag("--action") ?? (hasFlag("--apply") ? "apply" : hasFlag("--restore") ? "restore" : "audit");

const rawMode = getFlag("--mode");
const resolvedMode = rawMode === "cloud" || rawMode === "hybrid" ? rawMode : "local";

const result = await runLifecycle({
  repoRoot,
  command,
  mode: resolvedMode,
  profile: getFlag("--profile"),
  enableIntegrations,
  resume: hasFlag("--resume"),
  dryRun,
  nonInteractive: hasFlag("--non-interactive"),
  json: jsonOutput,
  skipInstall: true, // Already handled above before dynamic import
  confirmCloudflareDelete: getFlag("--confirm-delete"),
  workerName: getFlag("--worker-name"),
  bridgeUrl: getFlag("--bridge-url"),
  accountId: getFlag("--account-id"),
  registerHosts: hasFlag("--register-hosts"),
  rollbackHosts: hasFlag("--rollback"),
  isolateContext: hasFlag("--isolate-context"),
  isolateAction: isolateActionRaw === "apply" || isolateActionRaw === "restore" ? isolateActionRaw : "audit",
  geminiDir: getFlag("--gemini-dir"),
  codexDir: getFlag("--codex-dir"),
  keepDirectServers: splitCsv(getFlag("--keep-direct")),
  skillSourceDirs: splitCsv(getFlag("--skill-source-dirs")),
  coldSkillsDir: getFlag("--cold-skills-dir"),
  keepSkills: splitCsv(getFlag("--keep-skills")),
});

if (jsonOutput) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const statusTag = result.ok ? "OK" : "FAIL";
  console.log(`[codemode-setup] [${statusTag}] ${result.summary}`);
  if (command === "doctor" || command === "verify") {
    const checks = result.details?.checks ?? [];
    for (const c of checks) {
      const icon = c.ok ? "PASS" : c.severity === "critical" ? "FAIL" : "WARN";
      console.log(`  [${icon}] ${c.id}: ${c.message}`);
      if (!c.ok && c.remediation) {
        console.log(`         -> ${c.remediation}`);
      }
    }
  } else if (Array.isArray(result.details?.nextSteps) && result.ok) {
    console.log("\nNext steps:");
    for (const step of result.details.nextSteps) {
      console.log(`  - ${step}`);
    }
  }
}

process.exit(result.ok ? 0 : 1);
