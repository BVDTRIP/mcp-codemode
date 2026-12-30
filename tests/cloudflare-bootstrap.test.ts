import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getCloudflareResourceMatrix,
  parseWhoamiOutput,
  renderWranglerLocalConfig,
  runCloudflareBootstrap,
  runCloudflareTeardown,
  validateBridgeUrl,
  type WranglerRunner,
} from "../src/bootstrap/cloudflare-bootstrap.ts";
import { readBridgeSecret } from "../src/security/bridge-secret.ts";

function makeTempCfRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codemode-cf-test-"));
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "dist", "codemode-worker.mjs"), "export default { fetch() {} };", "utf-8");
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  fs.copyFileSync(path.join(repoRoot, "wrangler.jsonc.template"), path.join(dir, "wrangler.jsonc.template"));
  fs.copyFileSync(path.join(repoRoot, ".env.example"), path.join(dir, ".env.example"));
  return dir;
}

test("parseWhoamiOutput detects OAuth/API token auth and account ID", () => {
  const sample = `You are logged in with an OAuth Token, associated with the email dev@example.com.\n│ My Account │ 0123456789abcdef0123456789abcdef │`;
  const parsed = parseWhoamiOutput(sample);
  assert.equal(parsed.authenticated, true);
  assert.equal(parsed.authMethod, "oauth");
  assert.equal(parsed.accountId, "0123456789abcdef0123456789abcdef");

  const unauth = parseWhoamiOutput("You are not authenticated. Please run `wrangler login`.");
  assert.equal(unauth.authenticated, false);
});

test("validateBridgeUrl rejects placeholders, loopback, and non-HTTPS in hybrid mode", () => {
  assert.equal(validateBridgeUrl("https://bridge.example.invalid", "hybrid").ok, false);
  assert.equal(validateBridgeUrl("https://bridge.example.com", "hybrid").ok, false);
  assert.equal(validateBridgeUrl("http://127.0.0.1:8787", "hybrid").ok, false);
  assert.equal(validateBridgeUrl("http://bridge.mycompany.dev", "hybrid").ok, false);
  assert.equal(validateBridgeUrl("", "hybrid").ok, false);

  const validHybrid = validateBridgeUrl("https://bridge.mycompany.dev/", "hybrid");
  assert.equal(validHybrid.ok, true);
  assert.equal(validHybrid.normalizedUrl, "https://bridge.mycompany.dev");

  // Cloud mode (stateless remote worker) allows omitted bridgeUrl
  const validCloud = validateBridgeUrl(undefined, "cloud");
  assert.equal(validCloud.ok, true);
  assert.equal(validCloud.normalizedUrl, "");
});

test("renderWranglerLocalConfig is idempotent and backs up on change", () => {
  const tmp = makeTempCfRepo();
  try {
    const first = renderWranglerLocalConfig(tmp, {
      workerName: "codemode-test",
      bridgeUrl: "https://bridge.mycompany.dev",
      executionMode: "hybrid",
      accountId: "0123456789abcdef0123456789abcdef",
    });
    assert.equal(first.created, true);
    const content = fs.readFileSync(first.configPath, "utf-8");
    assert.ok(content.includes('"name": "codemode-test"'));
    assert.ok(content.includes('"binding": "LOADER"'));
    assert.ok(content.includes('"REQUIRE_EXEC_AUTH": "true"'));
    assert.ok(content.includes('"EXECUTION_MODE": "hybrid"'));
    assert.ok(!content.includes("__CODEMODE_WORKER_NAME__"));

    const second = renderWranglerLocalConfig(tmp, {
      workerName: "codemode-test",
      bridgeUrl: "https://bridge.mycompany.dev",
      executionMode: "hybrid",
      accountId: "0123456789abcdef0123456789abcdef",
    });
    assert.equal(second.created, false);
    assert.equal(second.updated, false);

    const third = renderWranglerLocalConfig(tmp, {
      workerName: "codemode-test-v2",
      bridgeUrl: "https://bridge.mycompany.dev",
      executionMode: "hybrid",
      accountId: "0123456789abcdef0123456789abcdef",
    });
    assert.equal(third.updated, true);
    assert.ok(third.backupPath && fs.existsSync(third.backupPath));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCloudflareBootstrap blocks placeholder bridgeUrl BEFORE calling wrangler secret/deploy", async () => {
  const tmp = makeTempCfRepo();
  const calls: string[] = [];
  const mockRunner: WranglerRunner = async (args) => {
    calls.push(args[0]);
    if (args[0] === "whoami") {
      return {
        ok: true,
        stdout: "You are logged in with an API Token.\nAccount ID: aabbccddeeff00112233445566778899",
        stderr: "",
        exitCode: 0,
      };
    }
    return { ok: true, stdout: "", stderr: "", exitCode: 0 };
  };

  try {
    const res = await runCloudflareBootstrap({
      repoRoot: tmp,
      mode: "hybrid",
      bridgeUrl: "https://bridge.example.invalid",
      runner: mockRunner,
    });
    assert.equal(res.ok, false);
    assert.equal(res.deployed, false);
    assert.equal(res.healthVerified, false);
    assert.ok(!calls.includes("secret"), "must not push secret when bridgeUrl is invalid");
    assert.ok(!calls.includes("deploy"), "must not deploy when bridgeUrl is invalid");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCloudflareBootstrap fails closed when /health fails or workerUrl is missing", async () => {
  const tmp = makeTempCfRepo();
  const makeRunner = (deployStdout: string): WranglerRunner => async (args) => {
    if (args[0] === "whoami") {
      return {
        ok: true,
        stdout: "You are logged in with an API Token.\nAccount ID: aabbccddeeff00112233445566778899",
        stderr: "",
        exitCode: 0,
      };
    }
    if (args[0] === "secret") {
      return { ok: true, stdout: "Success!", stderr: "", exitCode: 0 };
    }
    if (args[0] === "deploy") {
      return { ok: true, stdout: deployStdout, stderr: "", exitCode: 0 };
    }
    return { ok: false, stdout: "", stderr: "unexpected", exitCode: 1 };
  };

  const failingFetch = (async () =>
    new Response(JSON.stringify({ ok: false }), { status: 500 })) as unknown as typeof fetch;

  try {
    const badHealth = await runCloudflareBootstrap({
      repoRoot: tmp,
      mode: "cloud",
      runner: makeRunner("Published codemode-orchestrator (https://codemode-orchestrator.mycompany.workers.dev)"),
      fetchFn: failingFetch,
    });
    assert.equal(badHealth.ok, false);
    assert.equal(badHealth.deployed, true);
    assert.equal(badHealth.healthVerified, false);

    const missingUrl = await runCloudflareBootstrap({
      repoRoot: tmp,
      mode: "cloud",
      runner: makeRunner("Published codemode-orchestrator (no url emitted)"),
      fetchFn: failingFetch,
    });
    assert.equal(missingUrl.ok, false);
    assert.equal(missingUrl.deployed, true);
    assert.equal(missingUrl.healthVerified, false);
    assert.equal(missingUrl.workerUrl, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCloudflareBootstrap syncs shared BRIDGE_TOKEN to .codemode-bridge.secret and verifies /health", async () => {
  const tmp = makeTempCfRepo();
  let pushedSecret = "";
  const mockRunner: WranglerRunner = async (args, opts) => {
    if (args[0] === "whoami") {
      return {
        ok: true,
        stdout: "You are logged in with an API Token.\nAccount ID: aabbccddeeff00112233445566778899",
        stderr: "",
        exitCode: 0,
      };
    }
    if (args[0] === "secret") {
      pushedSecret = (opts?.input ?? "").trim();
      return { ok: true, stdout: "Success! Uploaded secret BRIDGE_TOKEN", stderr: "", exitCode: 0 };
    }
    if (args[0] === "deploy") {
      return {
        ok: true,
        stdout: "Published codemode-orchestrator (https://codemode-orchestrator.mycompany.workers.dev)",
        stderr: "",
        exitCode: 0,
      };
    }
    return { ok: false, stdout: "", stderr: "unexpected command", exitCode: 1 };
  };

  const mockFetch = (async () =>
    new Response(JSON.stringify({ ok: true, runtime: "cloudflare-workerd" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  try {
    const res = await runCloudflareBootstrap({
      repoRoot: tmp,
      mode: "hybrid",
      workerName: "codemode-orchestrator",
      bridgeUrl: "https://bridge.mycompany.dev",
      runner: mockRunner,
      fetchFn: mockFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.deployed, true);
    assert.equal(res.healthVerified, true);
    assert.equal(res.workerUrl, "https://codemode-orchestrator.mycompany.workers.dev");
    assert.equal(pushedSecret.length, 64);
    assert.equal(readBridgeSecret(tmp), pushedSecret, "local .codemode-bridge.secret must match pushed BRIDGE_TOKEN");

    const envContent = fs.readFileSync(path.join(tmp, ".env"), "utf-8");
    assert.ok(!envContent.includes(pushedSecret), "BRIDGE_TOKEN must not be written into .env");
    assert.ok(envContent.includes("CODEMODE_CF_WORKER_URL=https://codemode-orchestrator.mycompany.workers.dev"));
    assert.ok(envContent.includes("CODEMODE_EXECUTION_MODE=hybrid"));

    const blocked = await runCloudflareTeardown({
      repoRoot: tmp,
      confirmWorkerName: "wrong-name",
      runner: mockRunner,
    });
    assert.equal(blocked.ok, false);
    assert.ok(blocked.message.includes("blocked"));

    const matrix = getCloudflareResourceMatrix(tmp);
    assert.equal(matrix.length, 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
