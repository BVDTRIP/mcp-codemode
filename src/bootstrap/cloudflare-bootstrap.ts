import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { backupFileBeforeModify } from "./state-manager.ts";
import { ensureLocalEnvFile, parseEnvFile } from "./config-manager.ts";
import type { CloudflareResourceStatus } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface WranglerExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type WranglerRunner = (
  args: string[],
  opts?: { cwd?: string; input?: string; timeoutMs?: number },
) => Promise<WranglerExecResult>;

export const DEFAULT_WORKER_NAME = "codemode-orchestrator";

export async function runWranglerCommand(
  args: string[],
  opts?: { cwd?: string; input?: string; timeoutMs?: number },
): Promise<WranglerExecResult> {
  const isWin = process.platform === "win32";
  const bin = isWin ? "npx.cmd" : "npx";
  try {
    const child = execFileAsync(bin, ["--yes", "wrangler@4", ...args], {
      cwd: opts?.cwd,
      timeout: opts?.timeoutMs ?? 60_000,
      windowsHide: true,
      shell: isWin,
    });
    if (opts?.input !== undefined && child.child.stdin) {
      child.child.stdin.write(opts.input);
      child.child.stdin.end();
    }
    const { stdout, stderr } = await child;
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      ok: false,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? String(err),
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

export interface CloudflareAuthStatus {
  authenticated: boolean;
  authMethod: "api_token" | "oauth" | "none";
  accountName?: string;
  accountId?: string;
  rawSummary: string;
}

export function parseWhoamiOutput(stdout: string): CloudflareAuthStatus {
  const accountIdMatch =
    stdout.match(/\b([a-f0-9]{32})\b/i) ??
    stdout.match(/Account ID[:\s│|]+([a-f0-9]{32})/i);
  const authenticated =
    /You are logged in/i.test(stdout) ||
    /API Token/i.test(stdout) ||
    Boolean(accountIdMatch);
  const authMethod = /API Token/i.test(stdout)
    ? "api_token"
    : authenticated
      ? "oauth"
      : "none";
  return {
    authenticated,
    authMethod,
    accountId: accountIdMatch?.[1],
    rawSummary: stdout.trim().slice(0, 600),
  };
}

export function getCloudflareResourceMatrix(repoRoot: string): CloudflareResourceStatus[] {
  const hasBundle = fs.existsSync(path.join(repoRoot, "dist", "codemode-worker.mjs"));
  const hasWranglerLocal = fs.existsSync(path.join(repoRoot, "wrangler.local.jsonc"));
  const envPath = path.join(repoRoot, ".env");
  const envValues = fs.existsSync(envPath) ? parseEnvFile(fs.readFileSync(envPath, "utf-8")).values : {};

  return [
    {
      resource: "Cloudflare workerd (Local Miniflare v5)",
      classification: "obligatory_local",
      status: hasBundle ? "ready" : "not_configured",
      detail: hasBundle
        ? "dist/codemode-worker.mjs built; runs locally with LOADER worker-loader binding and zero CF account."
        : "Run `npm run build:worker` to generate dist/codemode-worker.mjs.",
    },
    {
      resource: "Cloudflare Workers + worker_loaders (LOADER)",
      classification: "optional_cloud",
      status: hasWranglerLocal ? "configured" : "not_configured",
      detail: hasWranglerLocal
        ? "wrangler.local.jsonc generated for remote Workers deployment."
        : "Not configured (optional; only required for --mode cloud).",
    },
    {
      resource: "Worker Secrets (BRIDGE_TOKEN) & Vars (BRIDGE_URL)",
      classification: "optional_cloud",
      status: envValues.CODEMODE_CF_BRIDGE_URL ? "configured" : "not_configured",
      detail: envValues.CODEMODE_CF_BRIDGE_URL
        ? `BRIDGE_URL configured (${envValues.CODEMODE_CF_BRIDGE_URL}); BRIDGE_TOKEN provisioned via wrangler secret.`
        : "Provisioned automatically during Cloudflare Cloud bootstrap.",
    },
    {
      resource: "Cloudflare Tunnel (cloudflared) + Access",
      classification: "optional_hybrid",
      status: "not_configured",
      detail: "Optional; required only if a remote Worker must reach local STDIO MCP servers. Never mutates DNS automatically.",
    },
    {
      resource: "KV / D1 / R2 / Durable Objects / Queues / Workflows / AI Gateway",
      classification: "not_used",
      status: "not_applicable",
      detail: "Not used by Code Mode (local registry uses Node 24 built-in node:sqlite WAL).",
    },
  ];
}

export function renderWranglerLocalConfig(
  repoRoot: string,
  params: { workerName: string; bridgeUrl: string; accountId?: string },
): { configPath: string; created: boolean; updated: boolean; backupPath?: string } {
  const templatePath = path.join(repoRoot, "wrangler.jsonc.template");
  const targetPath = path.join(repoRoot, "wrangler.local.jsonc");
  const template = fs.readFileSync(templatePath, "utf-8");

  let rendered = template
    .replaceAll("__CODEMODE_WORKER_NAME__", params.workerName)
    .replaceAll("__CODEMODE_BRIDGE_URL__", params.bridgeUrl);

  if (params.accountId) {
    rendered = rendered.replace(
      `"name": "${params.workerName}",`,
      `"name": "${params.workerName}",\n  "account_id": "${params.accountId}",`,
    );
  }

  if (fs.existsSync(targetPath)) {
    const existing = fs.readFileSync(targetPath, "utf-8");
    if (existing === rendered) {
      return { configPath: targetPath, created: false, updated: false };
    }
    const backup = backupFileBeforeModify(repoRoot, targetPath);
    fs.writeFileSync(targetPath, rendered, "utf-8");
    return { configPath: targetPath, created: false, updated: true, backupPath: backup.backupPath };
  }

  fs.writeFileSync(targetPath, rendered, "utf-8");
  return { configPath: targetPath, created: true, updated: false };
}

export interface CloudflareBootstrapOptions {
  repoRoot: string;
  workerName?: string;
  bridgeUrl?: string;
  accountId?: string;
  dryRun?: boolean;
  nonInteractive?: boolean;
  runner?: WranglerRunner;
  fetchFn?: typeof fetch;
}

export interface CloudflareBootstrapResult {
  ok: boolean;
  dryRun: boolean;
  auth: CloudflareAuthStatus;
  workerName: string;
  wranglerConfigPath?: string;
  workerUrl?: string;
  healthVerified: boolean;
  steps: Array<{ step: string; ok: boolean; detail: string }>;
  error?: string;
}

export async function runCloudflareBootstrap(
  opts: CloudflareBootstrapOptions,
): Promise<CloudflareBootstrapResult> {
  const runner = opts.runner ?? runWranglerCommand;
  const fetchFn = opts.fetchFn ?? fetch;
  const steps: Array<{ step: string; ok: boolean; detail: string }> = [];

  const envPath = path.join(opts.repoRoot, ".env");
  const envValues = fs.existsSync(envPath) ? parseEnvFile(fs.readFileSync(envPath, "utf-8")).values : {};

  const workerName =
    opts.workerName ||
    process.env.CODEMODE_CF_WORKER_NAME ||
    envValues.CODEMODE_CF_WORKER_NAME ||
    DEFAULT_WORKER_NAME;
  const bridgeUrl =
    opts.bridgeUrl ||
    process.env.CODEMODE_CF_BRIDGE_URL ||
    envValues.CODEMODE_CF_BRIDGE_URL ||
    "https://bridge.example.invalid";

  // 1. Verify Wrangler authentication
  const whoami = await runner(["whoami"], { cwd: opts.repoRoot, timeoutMs: 20_000 });
  const auth = parseWhoamiOutput(whoami.stdout + "\n" + whoami.stderr);
  const resolvedAccountId =
    opts.accountId ||
    process.env.CLOUDFLARE_ACCOUNT_ID ||
    envValues.CLOUDFLARE_ACCOUNT_ID ||
    auth.accountId;

  if (!whoami.ok || !auth.authenticated) {
    steps.push({
      step: "cloudflare-auth",
      ok: false,
      detail:
        "Not authenticated with Cloudflare. Run `npx wrangler login` (recommended OAuth) or set a least-privilege CLOUDFLARE_API_TOKEN (Workers Scripts:Edit + Account Settings:Read).",
    });
    return {
      ok: false,
      dryRun: Boolean(opts.dryRun),
      auth,
      workerName,
      healthVerified: false,
      steps,
      error: "Cloudflare authentication required.",
    };
  }
  steps.push({
    step: "cloudflare-auth",
    ok: true,
    detail: `Authenticated via ${auth.authMethod}${resolvedAccountId ? ` (account ${resolvedAccountId.slice(0, 6)}...${resolvedAccountId.slice(-4)})` : ""}.`,
  });

  // 2. Ensure worker bundle exists
  const bundlePath = path.join(opts.repoRoot, "dist", "codemode-worker.mjs");
  if (!fs.existsSync(bundlePath)) {
    steps.push({
      step: "worker-bundle",
      ok: false,
      detail: "dist/codemode-worker.mjs missing. Run `npm run build:worker` first.",
    });
    return {
      ok: false,
      dryRun: Boolean(opts.dryRun),
      auth,
      workerName,
      healthVerified: false,
      steps,
      error: "Worker bundle missing.",
    };
  }
  steps.push({ step: "worker-bundle", ok: true, detail: "dist/codemode-worker.mjs verified." });

  if (opts.dryRun) {
    steps.push({
      step: "dry-run-plan",
      ok: true,
      detail: `Would render wrangler.local.jsonc (worker=${workerName}), push BRIDGE_TOKEN secret via stdin, deploy with --config wrangler.local.jsonc, and verify GET /health. No remote mutations performed.`,
    });
    return {
      ok: true,
      dryRun: true,
      auth,
      workerName,
      healthVerified: false,
      steps,
    };
  }

  // 3. Render idempotent wrangler.local.jsonc (never modifies DNS/domains)
  const rendered = renderWranglerLocalConfig(opts.repoRoot, {
    workerName,
    bridgeUrl,
    accountId: resolvedAccountId,
  });
  steps.push({
    step: "wrangler-config",
    ok: true,
    detail: rendered.created
      ? `Created ${rendered.configPath}`
      : rendered.updated
        ? `Updated ${rendered.configPath} (backup saved)`
        : `Reused existing compatible ${rendered.configPath}`,
  });

  // 4. Provision BRIDGE_TOKEN secret without storing plaintext in versioned files
  const bridgeToken =
    process.env.CODEMODE_CF_BRIDGE_TOKEN ||
    envValues.CODEMODE_CF_BRIDGE_TOKEN ||
    crypto.randomBytes(32).toString("hex");
  const secretPut = await runner(
    ["secret", "put", "BRIDGE_TOKEN", "--config", rendered.configPath],
    { cwd: opts.repoRoot, input: `${bridgeToken}\n`, timeoutMs: 30_000 },
  );
  if (!secretPut.ok) {
    steps.push({
      step: "wrangler-secret",
      ok: false,
      detail: `Failed to push BRIDGE_TOKEN secret: ${secretPut.stderr.trim().slice(0, 300)}`,
    });
    return {
      ok: false,
      dryRun: false,
      auth,
      workerName,
      wranglerConfigPath: rendered.configPath,
      healthVerified: false,
      steps,
      error: "Failed to configure Worker secret BRIDGE_TOKEN.",
    };
  }
  steps.push({ step: "wrangler-secret", ok: true, detail: "BRIDGE_TOKEN secret configured on Cloudflare Worker." });

  // 5. Deploy Worker (idempotent: updates existing worker by name, never duplicates)
  const deploy = await runner(["deploy", "--config", rendered.configPath], {
    cwd: opts.repoRoot,
    timeoutMs: 90_000,
  });
  if (!deploy.ok) {
    steps.push({
      step: "wrangler-deploy",
      ok: false,
      detail: `Wrangler deploy failed: ${deploy.stderr.trim().slice(0, 400)}`,
    });
    return {
      ok: false,
      dryRun: false,
      auth,
      workerName,
      wranglerConfigPath: rendered.configPath,
      healthVerified: false,
      steps,
      error: "Cloudflare Worker deploy failed.",
    };
  }

  const urlMatch = (deploy.stdout + "\n" + deploy.stderr).match(/https:\/\/[a-z0-9-]+\.[a-z0-9.-]+\.workers\.dev/i);
  const workerUrl = urlMatch?.[0];
  steps.push({
    step: "wrangler-deploy",
    ok: true,
    detail: workerUrl ? `Deployed Worker to ${workerUrl}` : `Deployed Worker '${workerName}'.`,
  });

  // 6. Verify /health endpoint
  let healthVerified = false;
  if (workerUrl) {
    try {
      const resp = await fetchFn(`${workerUrl}/health`);
      const body = (await resp.json()) as { ok?: boolean; runtime?: string };
      healthVerified = resp.ok && body?.ok === true;
      steps.push({
        step: "worker-health",
        ok: healthVerified,
        detail: healthVerified
          ? `Verified ${workerUrl}/health (runtime=${body.runtime ?? "cloudflare-workerd"}).`
          : `Health endpoint returned HTTP ${resp.status}.`,
      });
    } catch (err) {
      steps.push({
        step: "worker-health",
        ok: false,
        detail: `Health check error: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 7. Persist non-secret local metadata to .env (never writes API tokens)
  ensureLocalEnvFile(opts.repoRoot, {
    CODEMODE_CF_WORKER_NAME: workerName,
    ...(resolvedAccountId ? { CLOUDFLARE_ACCOUNT_ID: resolvedAccountId } : {}),
  });

  return {
    ok: true,
    dryRun: false,
    auth,
    workerName,
    wranglerConfigPath: rendered.configPath,
    workerUrl,
    healthVerified,
    steps,
  };
}

export async function runCloudflareTeardown(opts: {
  repoRoot: string;
  confirmWorkerName?: string;
  runner?: WranglerRunner;
}): Promise<{ ok: boolean; message: string }> {
  const configPath = path.join(opts.repoRoot, "wrangler.local.jsonc");
  if (!fs.existsSync(configPath)) {
    return { ok: false, message: "No wrangler.local.jsonc found; nothing to tear down." };
  }
  const content = fs.readFileSync(configPath, "utf-8");
  const nameMatch = content.match(/"name"\s*:\s*"([^"]+)"/);
  const workerName = nameMatch?.[1];
  if (!workerName) {
    return { ok: false, message: "Could not determine worker name from wrangler.local.jsonc." };
  }
  if (opts.confirmWorkerName !== workerName) {
    return {
      ok: false,
      message: `Destructive remote Cloudflare deletion blocked. Re-run with --confirm-delete ${workerName} to explicitly delete Worker '${workerName}'.`,
    };
  }
  const runner = opts.runner ?? runWranglerCommand;
  const res = await runner(["delete", "--name", workerName, "--force"], { cwd: opts.repoRoot });
  return {
    ok: res.ok,
    message: res.ok
      ? `Deleted remote Cloudflare Worker '${workerName}'.`
      : `Failed to delete Worker '${workerName}': ${res.stderr.trim().slice(0, 300)}`,
  };
}
