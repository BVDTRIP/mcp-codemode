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
  type WranglerRunner,
} from "../src/bootstrap/cloudflare-bootstrap.ts";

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

test("renderWranglerLocalConfig is idempotent and backs up on change", () => {
  const tmp = makeTempCfRepo();
  try {
    const first = renderWranglerLocalConfig(tmp, {
      workerName: "codemode-test",
      bridgeUrl: "https://bridge.example.com",
      accountId: "0123456789abcdef0123456789abcdef",
    });
    assert.equal(first.created, true);
    const content = fs.readFileSync(first.configPath, "utf-8");
    assert.ok(content.includes('"name": "codemode-test"'));
    assert.ok(content.includes('"binding": "LOADER"'));
    assert.ok(!content.includes("__CODEMODE_WORKER_NAME__"));

    // Second identical render is a no-op
    const second = renderWranglerLocalConfig(tmp, {
      workerName: "codemode-test",
      bridgeUrl: "https://bridge.example.com",
      accountId: "0123456789abcdef0123456789abcdef",
    });
    assert.equal(second.created, false);
    assert.equal(second.updated, false);

    // Changed config creates backup
    const third = renderWranglerLocalConfig(tmp, {
      workerName: "codemode-test-v2",
      bridgeUrl: "https://bridge.example.com",
      accountId: "0123456789abcdef0123456789abcdef",
    });
    assert.equal(third.updated, true);
    assert.ok(third.backupPath && fs.existsSync(third.backupPath));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCloudflareBootstrap provisions secret via stdin, deploys, verifies /health, and never writes tokens to .env", async () => {
  const tmp = makeTempCfRepo();
  const calls: Array<{ args: string[]; hadInput: boolean }> = [];
  const mockRunner: WranglerRunner = async (args, opts) => {
    calls.push({ args, hadInput: Boolean(opts?.input) });
    if (args[0] === "whoami") {
      return {
        ok: true,
        stdout: "You are logged in with an API Token.\nAccount ID: aabbccddeeff00112233445566778899",
        stderr: "",
        exitCode: 0,
      };
    }
    if (args[0] === "secret") {
      return { ok: true, stdout: "Success! Uploaded secret BRIDGE_TOKEN", stderr: "", exitCode: 0 };
    }
    if (args[0] === "deploy") {
      return {
        ok: true,
        stdout: "Published codemode-orchestrator (https://codemode-orchestrator.example.workers.dev)",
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
      workerName: "codemode-orchestrator",
      bridgeUrl: "https://bridge.example.com",
      runner: mockRunner,
      fetchFn: mockFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.healthVerified, true);
    assert.equal(res.workerUrl, "https://codemode-orchestrator.example.workers.dev");
    assert.ok(calls.some((c) => c.args[0] === "secret" && c.hadInput));

    const envContent = fs.readFileSync(path.join(tmp, ".env"), "utf-8");
    assert.ok(!envContent.includes("CLOUDFLARE_API_TOKEN=ey"), "API token must not be written to .env");

    // Teardown without matching worker name must be blocked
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
