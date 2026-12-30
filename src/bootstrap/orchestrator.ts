import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { bootstrapCapWikiEngine, removeLocalCapWikiVenv } from "./capwiki-bootstrap.ts";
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
import {
  applyHostContextIsolation,
  auditHostClientExposure,
  restoreHostContextIsolation,
} from "../isolation/host-isolation-manager.ts";
import {
  applyCodexHostIsolation,
  auditCodexHostExposure,
  restoreCodexHostIsolation,
} from "../isolation/codex-host-isolation-manager.ts";
import {
  registerCodeModeInHosts,
  rollbackHostRegistrations,
  type SupportedMcpHostId,
} from "./host-registrar.ts";
import {
  applySkillContextIsolation,
  auditSkillContextIsolation,
  restoreSkillContextIsolation,
} from "../isolation/skill-isolation-manager.ts";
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
  | "cloudflare"
  | "isolate"
  | "register-hosts";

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
  registerHosts?: boolean;
  rollbackHosts?: boolean;
  targetHosts?: SupportedMcpHostId[];
  isolateContext?: boolean;
  isolateAction?: "audit" | "apply" | "restore";
  geminiDir?: string;
  codexDir?: string;
  homeDir?: string;
  keepDirectServers?: string[];
  skillSourceDirs?: string[];
  inactiveSkillsDir?: string;
  /** @deprecated Alias of inactiveSkillsDir kept for backwards compatibility. */
  coldSkillsDir?: string;
  keepSkills?: string[];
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

  if (opts.command === "register-hosts") {
    if (opts.rollbackHosts) {
      const rb = rollbackHostRegistrations(repoRoot);
      return {
        ok: rb.ok,
        command: "register-hosts",
        summary: rb.ok
          ? `Rolled back ${rb.restoredCount} MCP host config(s).`
          : `Host registration rollback encountered ${rb.errors.length} error(s).`,
        details: rb as unknown as Record<string, unknown>,
      };
    }
    const reg = registerCodeModeInHosts({
      repoRoot,
      hosts: opts.targetHosts,
      detection: { geminiDir: opts.geminiDir, codexDir: opts.codexDir },
      dryRun: opts.dryRun,
    });
    const registeredCount = reg.results.filter((r) => r.status === "registered").length;
    const alreadyCount = reg.results.filter((r) => r.status === "already_registered").length;
    return {
      ok: reg.ok,
      command: "register-hosts",
      summary: reg.ok
        ? `Host registration complete: ${registeredCount} registered, ${alreadyCount} already configured (${reg.results.length} detected).`
        : `Host registration completed with errors (${reg.results.filter((r) => r.status === "error").length} failed).`,
      details: reg as unknown as Record<string, unknown>,
    };
  }

  if (opts.command === "isolate") {
    const action = opts.isolateAction ?? "audit";
    const stateDir = path.join(repoRoot, ".codemode-backups", "host-isolation");
    const codexStateDir = path.join(repoRoot, ".codemode-backups", "codex-host-isolation");
    const home = opts.homeDir ?? (process.env.USERPROFILE || process.env.HOME || "");
    const effectiveGeminiDir = opts.geminiDir ?? (opts.homeDir ? path.join(opts.homeDir, ".gemini") : undefined);
    const effectiveCodexDir = opts.codexDir ?? (opts.homeDir ? path.join(opts.homeDir, ".codex") : undefined);
    const hasGemini = effectiveGeminiDir
      ? fs.existsSync(path.join(effectiveGeminiDir, "config", "mcp_config.json"))
      : fs.existsSync(path.join(home, ".gemini", "config", "mcp_config.json"));
    const hasCodex = effectiveCodexDir
      ? fs.existsSync(path.join(effectiveCodexDir, "config.toml"))
      : fs.existsSync(path.join(home, ".codex", "config.toml"));

    if (action === "audit") {
      const mcpAudit = hasGemini ? auditHostClientExposure({ geminiDir: effectiveGeminiDir }) : null;
      const codexAudit = hasCodex ? auditCodexHostExposure({ codexDir: effectiveCodexDir }) : null;
      const skillAudit = auditSkillContextIsolation({
        repoRoot,
        homeDir: opts.homeDir,
        sourceDirs: opts.skillSourceDirs,
        inactiveSkillsDir: opts.inactiveSkillsDir,
        coldSkillsDir: opts.coldSkillsDir,
        keepSkills: opts.keepSkills,
      });
      const harnessSummary = skillAudit.detectedHarnesses.length
        ? skillAudit.detectedHarnesses.map((h) => `${h.harness}(${h.activeSkillCount})`).join(", ")
        : "none";
      return {
        ok: true,
        command: "isolate",
        summary: `Context isolation audit: ${mcpAudit ? `${mcpAudit.exposedServersCount} Gemini MCPs` : "no Gemini config"}, ${codexAudit ? `${codexAudit.enabledUserMcpCount} Codex MCPs` : "no Codex config"}; harnesses [${harnessSummary}], ${skillAudit.activeSkillsCount} active skill(s) (${skillAudit.offloadCandidates.length} ready to offload), ${skillAudit.inactiveSkillsCount} inactive skill(s) in CapWiki (~${skillAudit.estimatedPromptTokensSaved} prompt tokens saved).`,
        details: { action, mcpAudit, codexAudit, skillAudit },
      };
    }

    if (action === "restore") {
      const mcpRestore = hasGemini
        ? restoreHostContextIsolation({ geminiDir: effectiveGeminiDir, stateDir })
        : { restoredFilesCount: 0 };
      const codexRestore =
        hasCodex && fs.existsSync(codexStateDir)
          ? restoreCodexHostIsolation({ codexDir: effectiveCodexDir, stateDir: codexStateDir })
          : { restored: false, configPath: "" };
      const skillRestore = restoreSkillContextIsolation(repoRoot);
      return {
        ok: true,
        command: "isolate",
        summary: `Restored host context: ${mcpRestore.restoredFilesCount} Gemini file(s), ${codexRestore.restored ? 1 : 0} Codex file(s), ${skillRestore.restoredCount} active skill(s).`,
        details: { action, mcpRestore, codexRestore, skillRestore },
      };
    }

    // action === "apply"
    if (opts.dryRun) {
      const mcpAudit = hasGemini ? auditHostClientExposure({ geminiDir: effectiveGeminiDir }) : null;
      const codexAudit = hasCodex ? auditCodexHostExposure({ codexDir: effectiveCodexDir }) : null;
      const skillAudit = auditSkillContextIsolation({
        repoRoot,
        homeDir: opts.homeDir,
        sourceDirs: opts.skillSourceDirs,
        inactiveSkillsDir: opts.inactiveSkillsDir,
        coldSkillsDir: opts.coldSkillsDir,
        keepSkills: opts.keepSkills,
      });
      return {
        ok: true,
        command: "isolate",
        summary: `Context isolation dry-run: would isolate host MCPs into Code Mode (4-tool surface) and offload ${skillAudit.offloadCandidates.length} active skill(s) to CapWiki inactive store (${skillAudit.inactiveSkillsDir}).`,
        details: { dryRun: true, action, mcpAudit, codexAudit, skillAudit },
      };
    }

    const mcpApplied = hasGemini
      ? applyHostContextIsolation({
          geminiDir: effectiveGeminiDir,
          stateDir,
          gatewayRepoRoot: repoRoot,
          directPassthroughServers: opts.keepDirectServers,
        })
      : null;
    const codexApplied = hasCodex
      ? applyCodexHostIsolation({
          codexDir: effectiveCodexDir,
          stateDir: codexStateDir,
          directMcpServers: opts.keepDirectServers,
        })
      : null;
    const skillApplied = applySkillContextIsolation({
      repoRoot,
      homeDir: opts.homeDir,
      sourceDirs: opts.skillSourceDirs,
      inactiveSkillsDir: opts.inactiveSkillsDir,
      coldSkillsDir: opts.coldSkillsDir,
      keepSkills: opts.keepSkills,
    });

    // Post-offload CapWiki search verification across bundled + inactive skill dirs
    const verifyStore = new NativeCapWikiStore({
      repoRoot,
      skillDirs: [path.join(repoRoot, "skills"), skillApplied.inactiveSkillsDir],
    });
    const indexedSkills = verifyStore.listAll();
    const missingFromCapWiki: string[] = [];
    for (const movedName of skillApplied.movedSkills) {
      const movedLower = movedName.toLowerCase();
      const matched = indexedSkills.find((h) => {
        const dirBase = path.basename(h.dirPath).toLowerCase();
        return (
          h.name.toLowerCase() === movedLower ||
          dirBase === movedLower ||
          dirBase.startsWith(`${movedLower}-`)
        );
      });
      if (!matched) {
        missingFromCapWiki.push(movedName);
        continue;
      }
      const searchHits = verifyStore.search(matched.name, 50);
      if (!searchHits.some((h) => h.canonicalId === matched.canonicalId)) {
        missingFromCapWiki.push(movedName);
      }
    }
    const capwikiVerification = {
      ok: missingFromCapWiki.length === 0,
      verifiedCount: skillApplied.movedSkills.length - missingFromCapWiki.length,
      totalMoved: skillApplied.movedSkills.length,
      missing: missingFromCapWiki,
      pythonIndexRefreshed: skillApplied.capwikiIndexRefreshed,
    };

    const harnessNames = skillApplied.detectedHarnesses.map((h) => h.harness);
    return {
      ok: capwikiVerification.ok,
      command: "isolate",
      summary: `Unified context isolation applied: Gemini ${mcpApplied ? `${mcpApplied.before.exposedServersCount} -> ${mcpApplied.after.exposedServersCount}` : "n/a"}, Codex ${codexApplied ? `${codexApplied.before.enabledUserMcpCount} -> ${codexApplied.after.enabledUserMcpCount}` : "n/a"}; ${skillApplied.movedCount} active skill(s) offloaded to CapWiki inactive store across [${harnessNames.join(", ") || "none"}] (CapWiki verified ${capwikiVerification.verifiedCount}/${capwikiVerification.totalMoved}).`,
      details: { action, mcpApplied, codexApplied, skillApplied, capwikiVerification },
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
      const capwikiRemoved = removeLocalCapWikiVenv(repoRoot);
      for (const removedPath of capwikiRemoved.paths) {
        removed.push(path.relative(repoRoot, removedPath).replace(/\\/g, "/"));
      }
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

  // Step 3.5: Isolated CapWiki Python Engine Bootstrap (graceful fallback to native-4-tools)
  if (!shouldSkip("capwiki-engine")) {
    const capwikiBoot = await bootstrapCapWikiEngine({
      repoRoot,
      dryRun: opts.dryRun,
      skipInstall: opts.skipInstall,
      force: isRepair,
    });
    if (opts.dryRun) {
      recordStep(repoRoot, state, "capwiki-engine", "skipped", {
        message: capwikiBoot.message,
      });
    } else {
      state.capwiki = {
        mode: state.capwiki?.mode ?? "native",
        backend: capwikiBoot.backend,
        venvPython: capwikiBoot.venvPython,
        vaultRoot: capwikiBoot.vaultRoot,
        pythonVersion: capwikiBoot.pythonVersion,
        skillDirs: state.capwiki?.skillDirs ?? [],
        indexedSkills: state.capwiki?.indexedSkills ?? 0,
      };
      recordStep(repoRoot, state, "capwiki-engine", "completed", {
        message: `${capwikiBoot.backend}: ${capwikiBoot.message}`,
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

  // Step 5: Optional Cloudflare Cloud / Hybrid Provisioning
  if (!shouldSkip("cloudflare")) {
    if (mode === "cloud" || mode === "hybrid") {
      const cfRes = await runCloudflareBootstrap({
        repoRoot,
        mode,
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

  // Step 5.4: Optional Automatic MCP Host Registration
  if (!shouldSkip("register-hosts")) {
    if (opts.registerHosts) {
      const regRes = await runLifecycle({
        ...opts,
        command: "register-hosts",
      });
      if (!regRes.ok) {
        recordStep(repoRoot, state, "register-hosts", "failed", { error: regRes.summary });
        return {
          ok: false,
          command: opts.command,
          summary: `Host registration failed: ${regRes.summary}`,
          details: { registration: regRes, state },
        };
      }
      recordStep(repoRoot, state, "register-hosts", "completed", {
        message: regRes.summary,
      });
    } else {
      recordStep(repoRoot, state, "register-hosts", "skipped", {
        message: "Pass --register-hosts or run `register-hosts` to auto-register Code Mode in detected MCP hosts (with backup & rollback).",
      });
    }
  }

  // Step 5.5: Optional Unified Host Context Isolation (MCP -> Code Mode, Skills -> CapWiki)
  if (!shouldSkip("context-isolation")) {
    if (opts.isolateContext && !opts.dryRun) {
      const isoRes = await runLifecycle({
        ...opts,
        command: "isolate",
        isolateAction: "apply",
      });
      if (!isoRes.ok) {
        recordStep(repoRoot, state, "context-isolation", "failed", { error: isoRes.summary });
        return {
          ok: false,
          command: opts.command,
          summary: `Context isolation failed: ${isoRes.summary}`,
          details: { isolation: isoRes, state },
        };
      }
      recordStep(repoRoot, state, "context-isolation", "completed", {
        message: isoRes.summary,
      });
    } else {
      recordStep(repoRoot, state, "context-isolation", "skipped", {
        message: opts.isolateContext
          ? "dry-run: would isolate host MCPs into Code Mode and offload host skills into CapWiki."
          : "Host context isolation not requested (pass --isolate-context or run `isolate --apply` to remove MCPs & skills from host context window).",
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
