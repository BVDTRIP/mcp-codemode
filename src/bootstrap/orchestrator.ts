import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  getCloudflareResourceMatrix,
  runCloudflareBootstrap,
  runCloudflareTeardown,
} from "./cloudflare-bootstrap.ts";
import {
  ensureLocalEnvFile,
  ensureLocalServersConfig,
  loadDotEnvIntoProcess,
  validateConfiguration,
} from "./config-manager.ts";
import { runDoctor } from "./doctor.ts";
import { enableOptionalIntegrations } from "./mcp-integrations.ts";
import { NativeCapWikiStore } from "../native/capwiki/skill-store.ts";
import { runPreflight } from "./preflight.ts";
import {
  createInitialSetupState,
  getStateFilePath,
  loadSetupState,
  recordStep,
  saveSetupState,
  trackManagedFile,
} from "./state-manager.ts";
import type { SetupMode, SetupState } from "./types.ts";

const execFileAsync = promisify(execFile);

export type LifecycleCommand =
  | "setup"
  | "verify"
  | "doctor"
  | "update"
  | "repair"
  | "uninstall"
  | "cloudflare";

export interface OrchestratorOptions {
  repoRoot: string;
  command: LifecycleCommand;
  mode?: SetupMode;
  profile?: string;
  enableIntegrations?: string[];
  resume?: boolean;
  dryRun?: boolean;
  nonInteractive?: boolean;
  json?: boolean;
  skipInstall?: boolean;
  confirmCloudflareDelete?: string;
  workerName?: string;
  bridgeUrl?: string;
  accountId?: string;
  runShell?: (cmd: string, args: string[], cwd: string) => Promise<{ ok: boolean; output: string }>;
}

async function defaultRunShell(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ ok: boolean; output: string }> {
  const isWin = process.platform === "win32";
  const resolved = isWin && (cmd === "npm" || cmd === "npx") ? `${cmd}.cmd` : cmd;
  try {
    const { stdout, stderr } = await execFileAsync(resolved, args, {
      cwd,
      timeout: 300_000,
      windowsHide: true,
      shell: isWin && resolved.endsWith(".cmd"),
    });
    return { ok: true, output: ((stdout ?? "") + "\n" + (stderr ?? "")).trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      output: ((e.stdout ?? "") + "\n" + (e.stderr ?? e.message ?? String(err))).trim(),
    };
  }
}

export async function runLifecycle(opts: OrchestratorOptions): Promise<{
  ok: boolean;
  command: LifecycleCommand;
  summary: string;
  details: Record<string, unknown>;
}> {
  const repoRoot = path.resolve(opts.repoRoot);
  const runShell = opts.runShell ?? defaultRunShell;
  const mode: SetupMode = opts.mode ?? "local";

  if (opts.command === "doctor" || opts.command === "verify") {
    const report = await runDoctor(repoRoot, {
      verifySandbox: true,
      mode: opts.mode,
    });
    return {
      ok: report.ok,
      command: opts.command,
      summary: report.ok
        ? `${opts.command} passed (${report.summary.passed} checks ok, ${report.summary.warnings} warnings).`
        : `${opts.command} failed (${report.summary.failed} critical failures).`,
      details: report as unknown as Record<string, unknown>,
    };
  }

  if (opts.command === "cloudflare") {
    if (opts.confirmCloudflareDelete) {
      const td = await runCloudflareTeardown({
        repoRoot,
        confirmWorkerName: opts.confirmCloudflareDelete,
      });
      return {
        ok: td.ok,
        command: "cloudflare",
        summary: td.message,
        details: td,
      };
    }
    const cfRes = await runCloudflareBootstrap({
      repoRoot,
      workerName: opts.workerName,
      bridgeUrl: opts.bridgeUrl,
      accountId: opts.accountId,
      dryRun: opts.dryRun,
      nonInteractive: opts.nonInteractive,
    });
    return {
      ok: cfRes.ok,
      command: "cloudflare",
      summary: cfRes.ok
        ? `Cloudflare bootstrap ${cfRes.dryRun ? "(dry-run) " : ""}completed for worker '${cfRes.workerName}'.`
        : `Cloudflare bootstrap failed: ${cfRes.error ?? "unknown error"}`,
      details: {
        ...cfRes,
        resourceMatrix: getCloudflareResourceMatrix(repoRoot),
      },
    };
  }

  if (opts.command === "uninstall") {
    const state = loadSetupState(repoRoot);
    const managedDirs = ["dist", "data", "logs"];
    const removed: string[] = [];
    const preserved: string[] = [];

    if (!opts.dryRun) {
      for (const rel of managedDirs) {
        const full = path.join(repoRoot, rel);
        if (fs.existsSync(full)) {
          fs.rmSync(full, { recursive: true, force: true });
          removed.push(rel);
        }
      }
      if (state) {
        for (const rel of state.managedFiles) {
          if (rel === ".env" || rel === "config/servers.local.json" || rel === "wrangler.local.jsonc") {
            preserved.push(rel);
            continue;
          }
          const full = path.join(repoRoot, rel);
          if (fs.existsSync(full)) {
            fs.rmSync(full, { force: true });
            removed.push(rel);
          }
        }
      }
      const statePath = getStateFilePath(repoRoot);
      if (fs.existsSync(statePath)) {
        fs.rmSync(statePath, { force: true });
        removed.push(path.basename(statePath));
      }
    }

    return {
      ok: true,
      command: "uninstall",
      summary: opts.dryRun
        ? "Uninstall dry-run: would remove local build/data/logs/state artifacts only. User configs and remote Cloudflare resources are NEVER deleted by uninstall."
        : `Local uninstall completed (${removed.length} managed artifacts removed). Remote Cloudflare resources were NOT touched.`,
      details: {
        dryRun: Boolean(opts.dryRun),
        removed,
        preservedUserConfigs: preserved,
        remoteCloudflareTouched: false,
        remoteTeardownHint:
          "To delete a remote Cloudflare Worker explicitly, run: node scripts/setup.mjs cloudflare --confirm-delete <workerName>",
      },
    };
  }

  // setup | update | repair
  const isRepair = opts.command === "repair";
  const isUpdate = opts.command === "update";
  let state: SetupState =
    opts.resume && !isRepair
      ? loadSetupState(repoRoot) ?? createInitialSetupState(repoRoot, mode)
      : createInitialSetupState(repoRoot, mode);
  state.mode = mode;

  const shouldSkip = (stepId: string): boolean => {
    if (!opts.resume || isRepair || isUpdate) return false;
    return state.steps[stepId]?.status === "completed";
  };

  // Step 1: Preflight
  if (!shouldSkip("preflight")) {
    const preflight = await runPreflight(repoRoot, mode);
    if (!preflight.ok) {
      const failedChecks = preflight.checks.filter((c) => !c.ok && c.severity === "required");
      recordStep(repoRoot, state, "preflight", "failed", {
        error: failedChecks.map((c) => c.message).join("; "),
      });
      return {
        ok: false,
        command: opts.command,
        summary: `Preflight failed: ${failedChecks.map((c) => c.id).join(", ")}`,
        details: { preflight, state },
      };
    }
    recordStep(repoRoot, state, "preflight", "completed", {
      message: `Node ${preflight.nodeVersion} on ${preflight.platform}/${preflight.arch} verified.`,
    });
  }

  // Step 2: Dependencies
  if (!shouldSkip("dependencies")) {
    const hasNodeModules = fs.existsSync(path.join(repoRoot, "node_modules"));
    if (opts.skipInstall || (hasNodeModules && !isRepair && !isUpdate)) {
      recordStep(repoRoot, state, "dependencies", "completed", {
        message: "node_modules already present (reused idempotently).",
      });
    } else if (opts.dryRun) {
      recordStep(repoRoot, state, "dependencies", "skipped", {
        message: "dry-run: would run npm ci.",
      });
    } else {
      const npmArgs = fs.existsSync(path.join(repoRoot, "package-lock.json"))
        ? ["ci", "--no-audit", "--no-fund"]
        : ["install", "--no-audit", "--no-fund"];
      const res = await runShell("npm", npmArgs, repoRoot);
      if (!res.ok) {
        recordStep(repoRoot, state, "dependencies", "failed", { error: res.output.slice(0, 400) });
        return {
          ok: false,
          command: opts.command,
          summary: "Dependency installation failed.",
          details: { step: "dependencies", output: res.output.slice(0, 1000), state },
        };
      }
      recordStep(repoRoot, state, "dependencies", "completed", {
        message: `Installed dependencies via npm ${npmArgs[0]}.`,
      });
    }
  }

  // Step 3: Configuration & MCP Integrations
  if (!shouldSkip("configuration")) {
    if (opts.dryRun) {
      recordStep(repoRoot, state, "configuration", "skipped", {
        message: "dry-run: would initialize .env and config/servers.local.json without overwriting user edits.",
      });
    } else {
      const envRes = ensureLocalEnvFile(repoRoot, opts.profile ? { MCP_CODEMODE_PROFILE: opts.profile } : {});
      if (envRes.created) trackManagedFile(state, ".env");

      const srvRes = ensureLocalServersConfig(repoRoot, {
        profile: opts.profile,
        enableOptionalServers: opts.enableIntegrations,
      });
      if (srvRes.created) trackManagedFile(state, "config/servers.local.json");

      if (opts.enableIntegrations?.length) {
        enableOptionalIntegrations(repoRoot, opts.enableIntegrations);
      }

      loadDotEnvIntoProcess(repoRoot);
      const validation = validateConfiguration(repoRoot);
      if (!validation.ok) {
        recordStep(repoRoot, state, "configuration", "failed", {
          error: validation.errors.join("; "),
        });
        return {
          ok: false,
          command: opts.command,
          summary: `Configuration validation failed: ${validation.errors.join("; ")}`,
          details: { validation, state },
        };
      }
      const capwikiMode =
        (process.env.CODEMODE_CAPWIKI_MODE ?? "native").trim().toLowerCase() === "external"
          ? "external"
          : "native";
      const capwikiStore = new NativeCapWikiStore({ repoRoot });
      state.capwiki = {
        mode: capwikiMode,
        skillDirs: capwikiStore.getSkillDirs(),
        indexedSkills: capwikiStore.listAll().length,
      };
      recordStep(repoRoot, state, "configuration", "completed", {
        message: `Validated profile '${validation.activeProfile}' (${path.basename(validation.serversConfigPath)}); CapWiki ${capwikiMode} (${state.capwiki.indexedSkills} skills indexed).`,
      });
    }
  }

  // Step 4: Build Worker Bundle
  if (!shouldSkip("build-worker")) {
    const bundlePath = path.join(repoRoot, "dist", "codemode-worker.mjs");
    if (opts.dryRun) {
      recordStep(repoRoot, state, "build-worker", "skipped", {
        message: "dry-run: would run npm run build:worker.",
      });
    } else if (fs.existsSync(bundlePath) && !isRepair && !isUpdate && opts.resume) {
      recordStep(repoRoot, state, "build-worker", "completed", {
        message: "Reused existing dist/codemode-worker.mjs.",
      });
    } else {
      const res = await runShell("node", ["scripts/build-worker.mjs"], repoRoot);
      if (!res.ok || !fs.existsSync(bundlePath)) {
        recordStep(repoRoot, state, "build-worker", "failed", { error: res.output.slice(0, 400) });
        return {
          ok: false,
          command: opts.command,
          summary: "Worker bundle build failed.",
          details: { step: "build-worker", output: res.output.slice(0, 1000), state },
        };
      }
      recordStep(repoRoot, state, "build-worker", "completed", {
        message: "Built dist/codemode-worker.mjs.",
      });
    }
  }

  // Step 5: Optional Cloudflare Cloud Provisioning
  if (!shouldSkip("cloudflare")) {
    if (mode === "cloud") {
      const cfRes = await runCloudflareBootstrap({
        repoRoot,
        workerName: opts.workerName,
        bridgeUrl: opts.bridgeUrl,
        accountId: opts.accountId,
        dryRun: opts.dryRun,
        nonInteractive: opts.nonInteractive,
      });
      if (!cfRes.ok) {
        recordStep(repoRoot, state, "cloudflare", "failed", { error: cfRes.error });
        return {
          ok: false,
          command: opts.command,
          summary: `Cloudflare bootstrap failed: ${cfRes.error}`,
          details: { cloudflare: cfRes, state },
        };
      }
      state.cloudflare = {
        accountId: cfRes.auth.accountId,
        workerName: cfRes.workerName,
        workerUrl: cfRes.workerUrl,
        wranglerConfigPath: cfRes.wranglerConfigPath,
        lastDeployedAt: cfRes.dryRun ? undefined : new Date().toISOString(),
      };
      if (cfRes.wranglerConfigPath) trackManagedFile(state, "wrangler.local.jsonc");
      recordStep(repoRoot, state, "cloudflare", "completed", {
        message: cfRes.dryRun
          ? "Cloudflare dry-run plan verified."
          : `Deployed Worker '${cfRes.workerName}'${cfRes.workerUrl ? ` (${cfRes.workerUrl})` : ""}.`,
      });
    } else {
      recordStep(repoRoot, state, "cloudflare", "skipped", {
        message: "Local Mode active: Cloudflare workerd runs locally via Miniflare v5 (no cloud account required).",
      });
    }
  }

  // Step 6: Final Verification (Doctor + E2E workerd sandbox)
  if (!shouldSkip("verify")) {
    if (opts.dryRun) {
      recordStep(repoRoot, state, "verify", "skipped", {
        message: "dry-run: would run doctor + workerd sandbox verification.",
      });
    } else {
      const doctor = await runDoctor(repoRoot, { verifySandbox: true, mode });
      if (!doctor.ok) {
        recordStep(repoRoot, state, "verify", "failed", {
          error: doctor.checks
            .filter((c) => !c.ok && c.severity === "critical")
            .map((c) => `${c.id}: ${c.message}`)
            .join("; "),
        });
        return {
          ok: false,
          command: opts.command,
          summary: `Verification failed (${doctor.summary.failed} critical checks).`,
          details: { doctor, state },
        };
      }
      recordStep(repoRoot, state, "verify", "completed", {
        message: `All ${doctor.summary.passed} doctor checks passed.`,
      });
    }
  }

  state.completedAt = new Date().toISOString();
  saveSetupState(repoRoot, state);

  return {
    ok: true,
    command: opts.command,
    summary: `Code Mode ${opts.command} completed successfully (mode=${mode}).`,
    details: {
      mode,
      state,
      nextSteps: [
        "Run `node bin/mcp-codemode.mjs doctor` anytime to verify health.",
        "Run `node bin/mcp-codemode.mjs mcp` to start the 4-tool STDIO MCP gateway.",
        "Register this repo in your MCP host (Antigravity, Claude Desktop, Cursor, Codex) using README instructions.",
      ],
    },
  };
}
