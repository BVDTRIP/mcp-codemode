import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { backupFileBeforeModify } from "./state-manager.ts";
import { ensureLocalEnvFile, parseEnvFile } from "./config-manager.ts";
import { resolveOrCreateBridgeSecret } from "../security/bridge-secret.ts";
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

const PLACEHOLDER_BRIDGE_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0.0.0.0",
  "example.com",
  "example.org",
  "example.net",
  "bridge.example.com",
  "bridge.example.invalid",
]);

export function validateBridgeUrl(
  rawUrl: string | undefined,
  mode: "cloud" | "hybrid",
): { ok: boolean; normalizedUrl?: string; error?: string } {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    if (mode === "cloud") {
      return { ok: true, normalizedUrl: "" };
    }
    return {
      ok: false,
      error:
        "Hybrid Mode requires an explicit HTTPS bridge URL (e.g., via Cloudflare Tunnel: --bridge-url https://bridge.yourdomain.tld).",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid bridge URL '${trimmed}'. Must be a valid https:// URL.` };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      error: `Bridge URL '${trimmed}' must use https:// (found '${parsed.protocol}').`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    PLACEHOLDER_BRIDGE_HOSTS.has(host) ||
    host.endsWith(".invalid") ||
    host.endsWith(".example") ||
    host.endsWith(".example.com") ||
    host.endsWith(".example.org") ||
    host.endsWith(".example.net") ||
    host.endsWith(".localhost")
  ) {
    return {
      ok: false,
      error: `Bridge URL '${trimmed}' points to a placeholder or loopback host ('${host}'). Configure a real HTTPS Tunnel endpoint before deploying.`,
    };
  }

  return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, "") };
}

export function renderWranglerLocalConfig(
  repoRoot: string,
  params: { workerName: string; bridgeUrl: string; executionMode?: "cloud" | "hybrid"; accountId?: string },
): { configPath: string; created: boolean; updated: boolean; backupPath?: string } {
  const templatePath = path.join(repoRoot, "wrangler.jsonc.template");
  const targetPath = path.join(repoRoot, "wrangler.local.jsonc");
  const template = fs.readFileSync(templatePath, "utf-8");

  let rendered = template
    .replaceAll("__CODEMODE_WORKER_NAME__", params.workerName)
    .replaceAll("__CODEMODE_BRIDGE_URL__", params.bridgeUrl)
    .replaceAll("__CODEMODE_EXECUTION_MODE__", params.executionMode ?? "hybrid");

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
  mode?: "cloud" | "hybrid";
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
  mode: "cloud" | "hybrid";
  auth: CloudflareAuthStatus;
  workerName: string;
  wranglerConfigPath?: string;
  workerUrl?: string;
  deployed: boolean;
  healthVerified: boolean;
  bridgeSecretPath?: string;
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

  const rawBridgeUrl =
    opts.bridgeUrl ??
    process.env.CODEMODE_CF_BRIDGE_URL ??
    envValues.CODEMODE_CF_BRIDGE_URL ??
    "";
  const resolvedMode: "cloud" | "hybrid" =
    opts.mode ?? (rawBridgeUrl.trim().length > 0 ? "hybrid" : "cloud");

  const workerName =
    opts.workerName ||
    process.env.CODEMODE_CF_WORKER_NAME ||
    envValues.CODEMODE_CF_WORKER_NAME ||
    DEFAULT_WORKER_NAME;

  // 1. Validate Bridge URL BEFORE touching Wrangler or remote resources
  const bridgeValidation = validateBridgeUrl(rawBridgeUrl, resolvedMode);
  if (!bridgeValidation.ok) {
    steps.push({
      step: "bridge-url-validation",
      ok: false,
      detail: bridgeValidation.error ?? "Invalid bridge URL.",
    });
    return {
      ok: false,
      dryRun: Boolean(opts.dryRun),
      mode: resolvedMode,
      auth: { authenticated: false, authMethod: "none", rawSummary: "" },
      workerName,
      deployed: false,
      healthVerified: false,
      steps,
      error: bridgeValidation.error ?? "Invalid bridge URL.",
    };
  }
  const bridgeUrl = bridgeValidation.normalizedUrl ?? "";
  steps.push({
    step: "bridge-url-validation",
    ok: true,
    detail:
      resolvedMode === "hybrid"
        ? `Validated HTTPS bridge URL (${bridgeUrl}).`
        : bridgeUrl
          ? `Cloud mode with optional HTTPS bridge URL (${bridgeUrl}).`
          : "Cloud mode (stateless remote Worker without local bridge).",
  });

  // 2. Verify Wrangler authentication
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
      mode: resolvedMode,
      auth,
      workerName,
      deployed: false,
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

  // 3. Ensure worker bundle exists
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
      mode: resolvedMode,
      auth,
      workerName,
      deployed: false,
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
      detail: `Would render wrangler.local.jsonc (worker=${workerName}, mode=${resolvedMode}), sync shared BRIDGE_TOKEN to .codemode-bridge.secret and Cloudflare secret, deploy, and require verified GET /health. No remote mutations performed.`,
    });
    return {
      ok: true,
      dryRun: true,
      mode: resolvedMode,
      auth,
      workerName,
      deployed: false,
      healthVerified: false,
      steps,
    };
  }

  // 4. Render idempotent wrangler.local.jsonc (never modifies DNS/domains)
  const rendered = renderWranglerLocalConfig(opts.repoRoot, {
    workerName,
    bridgeUrl,
    executionMode: resolvedMode,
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

  // 5. Provision shared BRIDGE_TOKEN secret (synchronized with local .codemode-bridge.secret)
  const sharedSecret = resolveOrCreateBridgeSecret(
    opts.repoRoot,
    process.env.CODEMODE_CF_BRIDGE_TOKEN || envValues.CODEMODE_CF_BRIDGE_TOKEN,
  );
  const secretPut = await runner(
    ["secret", "put", "BRIDGE_TOKEN", "--config", rendered.configPath],
    { cwd: opts.repoRoot, input: `${sharedSecret.token}\n`, timeoutMs: 30_000 },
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
      mode: resolvedMode,
      auth,
      workerName,
      wranglerConfigPath: rendered.configPath,
      deployed: false,
      healthVerified: false,
      bridgeSecretPath: sharedSecret.secretPath,
      steps,
      error: "Failed to configure Worker secret BRIDGE_TOKEN.",
    };
  }
  steps.push({
    step: "wrangler-secret",
    ok: true,
    detail: `BRIDGE_TOKEN secret configured on Cloudflare Worker and synced to local gitignored ${path.basename(sharedSecret.secretPath)}.`,
  });

  // 6. Deploy Worker (idempotent: updates existing worker by name, never duplicates)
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
      mode: resolvedMode,
      auth,
      workerName,
      wranglerConfigPath: rendered.configPath,
      deployed: false,
      healthVerified: false,
      bridgeSecretPath: sharedSecret.secretPath,
      steps,
      error: "Cloudflare Worker deploy failed.",
    };
  }

  const urlMatch = (deploy.stdout + "\n" + deploy.stderr).match(
    /https:\/\/[a-z0-9-]+\.[a-z0-9.-]+\.workers\.dev/i,
  );
  const workerUrl = urlMatch?.[0];
  const deployed = true;
  steps.push({
    step: "wrangler-deploy",
    ok: true,
    detail: workerUrl ? `Deployed Worker to ${workerUrl}` : `Deployed Worker '${workerName}' (no workers.dev URL emitted).`,
  });

  // 7. Fail-closed /health verification (deployed !== verified)
  let healthVerified = false;
  let healthError: string | undefined;
  if (!workerUrl) {
    healthError =
      "Worker deployed, but Wrangler did not emit a verifiable workers.dev URL. Cannot mark deployment verified.";
    steps.push({ step: "worker-health", ok: false, detail: healthError });
  } else {
    try {
      const resp = await fetchFn(`${workerUrl}/health`);
      const body = (await resp.json()) as { ok?: boolean; runtime?: string };
      healthVerified = resp.ok && body?.ok === true;
      if (!healthVerified) {
        healthError = `Health endpoint ${workerUrl}/health returned HTTP ${resp.status} (ok=${String(body?.ok)}).`;
      }
      steps.push({
        step: "worker-health",
        ok: healthVerified,
        detail: healthVerified
          ? `Verified ${workerUrl}/health (runtime=${body.runtime ?? "cloudflare-workerd"}).`
          : healthError!,
      });
    } catch (err) {
      healthError = `Health check error for ${workerUrl}/health: ${err instanceof Error ? err.message : String(err)}`;
      steps.push({ step: "worker-health", ok: false, detail: healthError });
    }
  }

  // 8. Persist non-secret local metadata to .env ONLY when health is verified (never writes tokens)
  if (healthVerified && workerUrl) {
    ensureLocalEnvFile(opts.repoRoot, {
      CODEMODE_EXECUTION_MODE: resolvedMode,
      CODEMODE_CF_WORKER_NAME: workerName,
      CODEMODE_CF_WORKER_URL: workerUrl,
      ...(bridgeUrl ? { CODEMODE_CF_BRIDGE_URL: bridgeUrl } : {}),
      ...(resolvedAccountId ? { CLOUDFLARE_ACCOUNT_ID: resolvedAccountId } : {}),
    });
  }

  return {
    ok: deployed && Boolean(workerUrl) && healthVerified,
    dryRun: false,
    mode: resolvedMode,
    auth,
    workerName,
    wranglerConfigPath: rendered.configPath,
    workerUrl,
    deployed,
    healthVerified,
    bridgeSecretPath: sharedSecret.secretPath,
    steps,
    ...(healthVerified ? {} : { error: healthError ?? "Deployment health verification failed." }),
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
