import fs from "node:fs";
import path from "node:path";
import { inspectCapWikiBackend } from "./capwiki-bootstrap.ts";
import { loadDotEnvIntoProcess, validateConfiguration } from "./config-manager.ts";
import { getCloudflareResourceMatrix } from "./cloudflare-bootstrap.ts";
import { inspectMcpIntegrations } from "./mcp-integrations.ts";
import { runPreflight } from "./preflight.ts";
import { loadSetupState } from "./state-manager.ts";
import type { DoctorCheckResult, DoctorReport, SetupMode } from "./types.ts";

export async function runDoctor(
  repoRoot: string,
  opts?: { verifySandbox?: boolean; mode?: SetupMode },
): Promise<DoctorReport> {
  loadDotEnvIntoProcess(repoRoot);
  const state = loadSetupState(repoRoot);
  const mode: SetupMode = opts?.mode ?? state?.mode ?? "local";
  const checks: DoctorCheckResult[] = [];

  // 1. Preflight runtime checks
  const t0 = Date.now();
  const preflight = await runPreflight(repoRoot, mode);
  for (const c of preflight.checks) {
    checks.push({
      id: `preflight:${c.id}`,
      category: c.id.includes("wrangler") || c.id.includes("cloudflared") ? "cloudflare" : "runtime",
      ok: c.ok,
      severity: c.severity === "required" ? "critical" : c.severity === "optional" ? "warning" : "info",
      message: c.message,
      durationMs: Date.now() - t0,
      remediation: c.remediation,
    });
  }

  // 2. Configuration validation
  const t1 = Date.now();
  const cfg = validateConfiguration(repoRoot);
  checks.push({
    id: "config:validation",
    category: "config",
    ok: cfg.ok,
    severity: "critical",
    message: cfg.ok
      ? `Config valid (profile=${cfg.activeProfile}, servers=${path.basename(cfg.serversConfigPath)}).`
      : `Config errors: ${cfg.errors.join("; ")}`,
    durationMs: Date.now() - t1,
    remediation: cfg.ok ? undefined : "Run `npm run setup` or `npm run repair` to regenerate valid local configs.",
  });

  // 3. Worker bundle presence
  const t2 = Date.now();
  const bundlePath = path.join(repoRoot, "dist", "codemode-worker.mjs");
  const hasBundle = fs.existsSync(bundlePath);
  const bundleSize = hasBundle ? fs.statSync(bundlePath).size : 0;
  checks.push({
    id: "build:worker-bundle",
    category: "build",
    ok: hasBundle && bundleSize > 1024,
    severity: "critical",
    message: hasBundle
      ? `Cloudflare Worker bundle present (${Math.round(bundleSize / 1024)} KB).`
      : "Bundled Cloudflare Worker dist/codemode-worker.mjs is missing.",
    durationMs: Date.now() - t2,
    remediation: hasBundle ? undefined : "Run `npm run build:worker`.",
  });

  // 4. Optional live sandbox + SQLite registry verification
  if (opts?.verifySandbox !== false && hasBundle && cfg.ok) {
    const t3 = Date.now();
    try {
      const { createGatewayRuntime } = await import("../mcp-gateway/cli-runtime.ts");
      const runtime = await createGatewayRuntime({
        autoImportGemini: false,
        autoImportCodex: false,
        serversConfigPath: cfg.serversConfigPath,
        policiesConfigPath: cfg.policiesConfigPath,
      });
      try {
        const searchHits = await runtime.discovery.search({ query: "workspace", limit: 5 });
        checks.push({
          id: "registry:sqlite-discovery",
          category: "registry",
          ok: searchHits.totalIndexed > 0,
          severity: "critical",
          message: `SQLite WAL registry operational (${searchHits.totalIndexed} capabilities indexed, profile=${runtime.getActiveProfile()}).`,
          durationMs: Date.now() - t3,
        });

        const t4 = Date.now();
        const host = await runtime.getWorkerdHost();
        const execRes = await host.executeCode({
          code: `async () => {
            const search = await mcp.capability_wiki.search_skills({ query: "cloudflare" });
            const items = search.data?.items ?? [];
            const firstId = items[0]?.canonicalId;
            const loaded = firstId ? await mcp.capability_wiki.load_skill({ identifier: firstId }) : null;
            return {
              ok: true,
              sum: 21 + 21,
              capwikiIndexed: search.data?.totalIndexed ?? 0,
              capwikiLoaded: loaded?.data?.name ?? null
            };
          }`,
          timeoutMs: 15_000,
        });
        const payload = execRes.data as
          | { sum?: number; capwikiIndexed?: number; capwikiLoaded?: string | null }
          | undefined;
        const sandboxOk =
          execRes.status === "COMPLETED" &&
          typeof payload === "object" &&
          payload !== null &&
          payload.sum === 42;
        const capwikiBridgeOk =
          sandboxOk &&
          typeof payload?.capwikiIndexed === "number" &&
          payload.capwikiIndexed > 0 &&
          typeof payload?.capwikiLoaded === "string" &&
          payload.capwikiLoaded.length > 0;
        checks.push({
          id: "sandbox:workerd-e2e",
          category: "sandbox",
          ok: sandboxOk,
          severity: "critical",
          message: sandboxOk
            ? `Cloudflare workerd sandbox verified end-to-end (${execRes.durationMs}ms).`
            : `workerd sandbox check failed: ${execRes.error?.message ?? execRes.status}`,
          durationMs: Date.now() - t4,
          remediation: sandboxOk ? undefined : "Run `npm run build:worker` and check Miniflare/workerd compatibility.",
        });
        checks.push({
          id: "capwiki:codemode-bridge",
          category: "mcp",
          ok: capwikiBridgeOk,
          severity: "critical",
          message: capwikiBridgeOk
            ? `Native CapWiki <-> Code Mode workerd bridge verified (${payload?.capwikiIndexed} skills indexed, loaded '${payload?.capwikiLoaded}').`
            : `CapWiki <-> Code Mode bridge check failed (indexed=${payload?.capwikiIndexed ?? 0}).`,
          durationMs: Date.now() - t4,
          remediation: capwikiBridgeOk
            ? undefined
            : "Ensure 'capability-wiki' is enabled in your active profile and skills/ contains SKILL.md files.",
        });
      } finally {
        await runtime.close();
      }
    } catch (err) {
      checks.push({
        id: "sandbox:workerd-e2e",
        category: "sandbox",
        ok: false,
        severity: "critical",
        message: `Runtime verification failed: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Date.now() - t3,
        remediation: "Run `npm run repair` to reinstall dependencies and rebuild the worker.",
      });
    }
  }

  // 5. MCP integrations inspection
  const t5 = Date.now();
  const integrations = inspectMcpIntegrations(repoRoot);
  const enabledCount = integrations.filter((i) => i.enabled).length;
  const coreOk = integrations.filter((i) => i.tier === "core").every((i) => i.available && i.enabled);
  checks.push({
    id: "mcp:integrations",
    category: "mcp",
    ok: coreOk,
    severity: "critical",
    message: `${enabledCount}/${integrations.length} catalog MCP integrations enabled (core codeops ${coreOk ? "ready" : "missing"}).`,
    durationMs: Date.now() - t5,
  });

  // 5.5 CapWiki backend & isolated venv readiness
  const t55 = Date.now();
  const capwikiStatus = inspectCapWikiBackend(repoRoot);
  const venvBroken = fs.existsSync(capwikiStatus.venvDir) && !capwikiStatus.venvReady;
  checks.push({
    id: "capwiki:backend",
    category: "mcp",
    ok: !venvBroken,
    severity: venvBroken ? "warning" : "info",
    message:
      capwikiStatus.backend === "python-10-tools"
        ? `CapWiki backend=${capwikiStatus.backend} (venv ready, vault=${capwikiStatus.vaultReady ? "ready" : "missing"}, python=${capwikiStatus.pythonVersion ?? "detected"}).`
        : `CapWiki backend=${capwikiStatus.backend} (${venvBroken ? "venv present but smoke check failed" : capwikiStatus.pythonAvailable ? `Python ${capwikiStatus.pythonVersion} available; run setup/repair to enable python-10-tools` : "Python >= 3.12 unavailable; native fallback active"}, vault=${capwikiStatus.vaultReady ? "ready" : "not initialized"}).`,
    durationMs: Date.now() - t55,
    remediation: venvBroken ? "Run `npm run repair` to rebuild .venv-capwiki." : undefined,
  });

  // 6. Cloudflare resource matrix summary
  const t6 = Date.now();
  const cfMatrix = getCloudflareResourceMatrix(repoRoot);
  const localCfReady = cfMatrix[0]?.status === "ready";
  checks.push({
    id: "cloudflare:resources",
    category: "cloudflare",
    ok: localCfReady,
    severity: "info",
    message: `Cloudflare mode=${mode}; local workerd=${cfMatrix[0]?.status}; cloud worker=${cfMatrix[1]?.status}.`,
    durationMs: Date.now() - t6,
  });

  const failed = checks.filter((c) => !c.ok && c.severity === "critical").length;
  const warnings = checks.filter((c) => !c.ok && c.severity === "warning").length;
  const passed = checks.filter((c) => c.ok).length;

  return {
    ok: failed === 0,
    timestamp: new Date().toISOString(),
    repoRoot,
    mode,
    summary: { passed, failed, warnings },
    checks,
  };
}
