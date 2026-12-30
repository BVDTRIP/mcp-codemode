import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ExistingInstallDetection,
  PreflightCheck,
  PreflightReport,
  SetupMode,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export const MIN_NODE_MAJOR = 24;

export function getNodeInstallRecommendation(platform: NodeJS.Platform): string {
  switch (platform) {
    case "win32":
      return "Install Node.js 24+ via `winget install OpenJS.NodeJS.LTS` or re-run `.\\setup.ps1 -AutoInstallNode`.";
    case "darwin":
      return "Install Node.js 24+ via `brew install node@24`, `fnm install 24`, or `./setup.sh --auto-install-node`.";
    default:
      return "Install Node.js 24+ via `fnm install 24`, `nvm install 24`, or `./setup.sh --auto-install-node` (https://nodejs.org/).";
  }
}

export interface CommandProbeResult {
  found: boolean;
  version?: string;
  error?: string;
}

export async function probeCommand(
  cmd: string,
  args: string[],
  timeoutMs = 8_000,
): Promise<CommandProbeResult> {
  try {
    const resolvedCmd = process.platform === "win32" && (cmd === "npm" || cmd === "npx") ? `${cmd}.cmd` : cmd;
    const { stdout, stderr } = await execFileAsync(resolvedCmd, args, {
      timeout: timeoutMs,
      windowsHide: true,
      shell: process.platform === "win32" && resolvedCmd.endsWith(".cmd"),
    });
    const out = (stdout || stderr || "").trim().split(/\r?\n/)[0]?.trim();
    return { found: true, version: out || "detected" };
  } catch (err) {
    return {
      found: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function detectExistingInstallation(repoRoot: string): ExistingInstallDetection {
  const hasNodeModules = fs.existsSync(path.join(repoRoot, "node_modules"));
  const hasWorkerBundle = fs.existsSync(path.join(repoRoot, "dist", "codemode-worker.mjs"));
  const hasLocalEnv = fs.existsSync(path.join(repoRoot, ".env"));
  const hasLocalServersConfig = fs.existsSync(path.join(repoRoot, "config", "servers.local.json"));
  const hasLegacyServersJson = fs.existsSync(path.join(repoRoot, "config", "servers.json"));
  const hasRegistryDb = fs.existsSync(path.join(repoRoot, "data", "registry.sqlite"));
  const hasWranglerLocal = fs.existsSync(path.join(repoRoot, "wrangler.local.jsonc"));

  const detected =
    hasNodeModules ||
    hasWorkerBundle ||
    hasLocalEnv ||
    hasLocalServersConfig ||
    hasLegacyServersJson ||
    hasRegistryDb;

  const notes: string[] = [];
  if (hasLegacyServersJson && !hasLocalServersConfig) {
    notes.push("Legacy config/servers.json detected; setup will preserve it and layer config/servers.local.json safely.");
  }
  if (hasLocalEnv) {
    notes.push("Existing .env detected; user values will be preserved.");
  }
  if (hasWorkerBundle) {
    notes.push("Existing dist/codemode-worker.mjs detected.");
  }
  if (hasRegistryDb) {
    notes.push("Existing SQLite registry detected; schema and enrichments will be preserved.");
  }

  return {
    detected,
    hasNodeModules,
    hasWorkerBundle,
    hasLocalEnv,
    hasLocalServersConfig,
    hasRegistryDb,
    hasLegacyServersJson,
    hasWranglerLocal,
    compatible: true,
    notes,
  };
}

export function checkWritePermissions(repoRoot: string): boolean {
  const probeFile = path.join(repoRoot, `.codemode-write-probe-${process.pid}.tmp`);
  try {
    fs.writeFileSync(probeFile, "ok", "utf-8");
    fs.rmSync(probeFile, { force: true });
    return true;
  } catch {
    return false;
  }
}

export async function runPreflight(
  repoRoot: string,
  mode: SetupMode = "local",
  opts?: { probe?: typeof probeCommand },
): Promise<PreflightReport> {
  const runProbe = opts?.probe ?? probeCommand;
  const checks: PreflightCheck[] = [];

  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split(".")[0] ?? "0", 10);
  checks.push({
    id: "node-version",
    label: `Node.js >= ${MIN_NODE_MAJOR}.0.0`,
    ok: nodeMajor >= MIN_NODE_MAJOR,
    severity: "required",
    version: `v${nodeVersion}`,
    path: process.execPath,
    message:
      nodeMajor >= MIN_NODE_MAJOR
        ? `Node.js v${nodeVersion} satisfies >=${MIN_NODE_MAJOR}.0.0 (built-in node:sqlite available).`
        : `Node.js v${nodeVersion} is too old; Code Mode requires >=${MIN_NODE_MAJOR}.0.0 for node:sqlite.`,
    remediation:
      nodeMajor < MIN_NODE_MAJOR
        ? getNodeInstallRecommendation(process.platform)
        : undefined,
  });

  const [npmProbe, gitProbe, wranglerProbe, cloudflaredProbe] = await Promise.all([
    runProbe("npm", ["--version"]),
    runProbe("git", ["--version"]),
    runProbe("npx", ["--no-install", "wrangler", "--version"]).then(async (localRes) =>
      localRes.found ? localRes : runProbe("wrangler", ["--version"]),
    ),
    runProbe("cloudflared", ["--version"]),
  ]);

  checks.push({
    id: "npm-cli",
    label: "npm package manager",
    ok: npmProbe.found,
    severity: "required",
    version: npmProbe.version,
    message: npmProbe.found ? `npm ${npmProbe.version} available.` : "npm CLI not found on PATH.",
    remediation: npmProbe.found ? undefined : "Reinstall Node.js 24+ with npm included.",
  });

  checks.push({
    id: "git-cli",
    label: "Git CLI",
    ok: gitProbe.found,
    severity: "optional",
    version: gitProbe.version,
    message: gitProbe.found ? `${gitProbe.version} available.` : "git CLI not found (optional for runtime, needed for updates).",
  });

  const writable = checkWritePermissions(repoRoot);
  checks.push({
    id: "workspace-write",
    label: "Repository write permissions",
    ok: writable,
    severity: "required",
    path: repoRoot,
    message: writable ? `Writable repository root: ${repoRoot}` : `Cannot write to ${repoRoot}.`,
    remediation: writable ? undefined : "Run from a user-writable clone directory.",
  });

  const needsCloudflare = mode === "cloud" || mode === "hybrid";
  checks.push({
    id: "wrangler-cli",
    label: "Cloudflare Wrangler CLI",
    ok: wranglerProbe.found,
    severity: needsCloudflare ? "required" : "optional",
    version: wranglerProbe.version,
    message: wranglerProbe.found
      ? `Wrangler available (${wranglerProbe.version}).`
      : needsCloudflare
        ? `Wrangler not found; required for --mode ${mode} provisioning.`
        : "Wrangler not installed (not required for Local Mode; Miniflare v5 runs workerd locally).",
    remediation:
      !wranglerProbe.found && needsCloudflare
        ? "Install Wrangler with `npm install -D wrangler` or `npx wrangler@latest`."
        : undefined,
  });

  checks.push({
    id: "cloudflared-cli",
    label: "Cloudflare Tunnel (cloudflared)",
    ok: cloudflaredProbe.found,
    severity: "info",
    version: cloudflaredProbe.version,
    message: cloudflaredProbe.found
      ? `cloudflared available (${cloudflaredProbe.version}).`
      : "cloudflared not installed (only needed for Hybrid Cloud Worker -> local STDIO MCP bridge).",
  });

  const existingInstall = detectExistingInstallation(repoRoot);
  const ok = checks.every((c) => c.severity !== "required" || c.ok);

  return {
    ok,
    mode,
    platform: process.platform,
    arch: process.arch,
    nodeVersion,
    checks,
    existingInstall,
  };
}
