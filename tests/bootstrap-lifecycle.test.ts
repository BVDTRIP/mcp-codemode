import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ensureLocalEnvFile,
  ensureLocalServersConfig,
  parseEnvFile,
  validateConfiguration,
} from "../src/bootstrap/config-manager.ts";
import { enableOptionalIntegrations, inspectMcpIntegrations } from "../src/bootstrap/mcp-integrations.ts";
import { runLifecycle } from "../src/bootstrap/orchestrator.ts";
import { detectExistingInstallation, runPreflight } from "../src/bootstrap/preflight.ts";
import {
  createInitialSetupState,
  getFailedOrPendingSteps,
  loadSetupState,
  recordStep,
  saveSetupState,
} from "../src/bootstrap/state-manager.ts";
import { decideCapabilities } from "../src/discovery/rizzo-decision-layer.ts";

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-bootstrap-test-"));
  fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  for (const rel of [
    ".env.example",
    "config/servers.example.json",
    "config/policies.json",
    "config/mcp-integrations.catalog.json",
    "wrangler.jsonc.template",
  ]) {
    fs.copyFileSync(path.join(repoRoot, rel), path.join(dir, rel));
  }
  return dir;
}

test("Review Focus #1: decideCapabilities falls back cleanly without personal rizzo-flow client", async () => {
  const prev = process.env.CODEMODE_RIZZO_CLIENT_PATH;
  delete process.env.CODEMODE_RIZZO_CLIENT_PATH;
  try {
    const res = await decideCapabilities({
      task: "find typescript files",
      candidates: [
        {
          id: "codeops__batch_search",
          kind: "mcp_tool",
          summary: "Batch search workspace",
          domain: "workspace",
          enabledInActiveProfile: true,
          prerequisiteOk: true,
        },
      ],
    });
    assert.equal(res.escalateToLlm, true);
    assert.ok(res.escalationReasons.includes("rizzo_client_not_configured"));
    assert.equal(res.calls, 0);
  } finally {
    if (prev !== undefined) process.env.CODEMODE_RIZZO_CLIENT_PATH = prev;
  }
});

test("Review Focus #2: config initialization is idempotent and preserves user customizations with backup", () => {
  const tmp = makeTempRepo();
  try {
    const firstEnv = ensureLocalEnvFile(tmp);
    assert.equal(firstEnv.created, true);

    // User customizes .env
    const customLine = "\nCODEMODE_DAEMON_PORT=5555\n";
    fs.appendFileSync(path.join(tmp, ".env"), customLine, "utf-8");

    // Second run without overrides does not overwrite
    const secondEnv = ensureLocalEnvFile(tmp);
    assert.equal(secondEnv.created, false);
    assert.equal(secondEnv.updated, false);
    const parsed = parseEnvFile(fs.readFileSync(path.join(tmp, ".env"), "utf-8"));
    assert.equal(parsed.values.CODEMODE_DAEMON_PORT, "5555");

    // Servers config creation + additive optional integration is idempotent
    const firstSrv = ensureLocalServersConfig(tmp);
    assert.equal(firstSrv.created, true);
    const secondSrv = ensureLocalServersConfig(tmp);
    assert.equal(secondSrv.created, false);
    assert.equal(secondSrv.updated, false);

    const opt = enableOptionalIntegrations(tmp, ["context7"]);
    assert.deepEqual(opt.enabled, ["context7"]);
    const optAgain = enableOptionalIntegrations(tmp, ["context7"]);
    assert.deepEqual(optAgain.enabled, ["context7"]);

    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, "config", "servers.local.json"), "utf-8"));
    const count = cfg.profiles.core.enabledServers.filter((x: string) => x === "context7").length;
    assert.equal(count, 1, "context7 must not be duplicated");

    const validation = validateConfiguration(tmp);
    assert.equal(validation.ok, true, validation.errors.join("; "));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Review Focus #3: mid-setup crash state enables --resume recovery", () => {
  const tmp = makeTempRepo();
  try {
    const state = createInitialSetupState(tmp, "local");
    recordStep(tmp, state, "preflight", "completed", { message: "ok" });
    recordStep(tmp, state, "dependencies", "completed", { message: "ok" });
    recordStep(tmp, state, "build-worker", "failed", { error: "simulated build failure" });
    saveSetupState(tmp, state);

    const loaded = loadSetupState(tmp);
    assert.ok(loaded);
    const remaining = getFailedOrPendingSteps(loaded, [
      "preflight",
      "dependencies",
      "configuration",
      "build-worker",
      "verify",
    ]);
    assert.deepEqual(remaining, ["configuration", "build-worker", "verify"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Review Focus #4: uninstall removes only local artifacts and preserves user configs and remote CF", async () => {
  const tmp = makeTempRepo();
  try {
    ensureLocalEnvFile(tmp);
    ensureLocalServersConfig(tmp);
    fs.writeFileSync(path.join(tmp, "dist", "codemode-worker.mjs"), "// bundle", "utf-8");
    fs.mkdirSync(path.join(tmp, "data"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "data", "registry.sqlite"), "dummy", "utf-8");
    const state = createInitialSetupState(tmp, "local");
    state.managedFiles.push(".env", "config/servers.local.json");
    saveSetupState(tmp, state);

    const res = await runLifecycle({ repoRoot: tmp, command: "uninstall" });
    assert.equal(res.ok, true);
    assert.equal(res.details.remoteCloudflareTouched, false);
    assert.equal(fs.existsSync(path.join(tmp, "dist")), false);
    assert.equal(fs.existsSync(path.join(tmp, "data")), false);
    assert.equal(fs.existsSync(path.join(tmp, ".env")), true, "user .env preserved");
    assert.equal(
      fs.existsSync(path.join(tmp, "config", "servers.local.json")),
      true,
      "user servers.local.json preserved",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Preflight & MCP integrations catalog detect runtime and existing installation cleanly", async () => {
  const tmp = makeTempRepo();
  try {
    const pre = await runPreflight(tmp, "local");
    assert.equal(pre.ok, true);
    assert.equal(detectExistingInstallation(tmp).detected, false);

    ensureLocalServersConfig(tmp);
    assert.equal(detectExistingInstallation(tmp).detected, true);

    const integrations = inspectMcpIntegrations(tmp);
    const codeops = integrations.find((i) => i.id === "codeops");
    assert.ok(codeops);
    assert.equal(codeops.tier, "core");
    assert.equal(codeops.enabled, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
