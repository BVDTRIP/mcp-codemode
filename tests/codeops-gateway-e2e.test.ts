import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGatewayRuntime, type GatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";

let tempRoot = "";
let tempWorkspace = "";
let tempDb = "";
let tempAudit = "";
let runtime: GatewayRuntime | undefined;

before(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codeops-gateway-e2e-"));
  tempWorkspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(tempWorkspace, { recursive: true });
  tempDb = path.join(tempRoot, "registry.sqlite");
  tempAudit = path.join(tempRoot, "audit.jsonl");

  fs.writeFileSync(
    path.join(tempWorkspace, "package.json"),
    JSON.stringify({ name: "codeops-e2e-fixture", version: "1.0.0" }, null, 2) + "\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(tempWorkspace, "app.ts"),
    [
      "export function greet(name: string): string {",
      "  return `hello ${name}`;",
      "}",
      "",
      "export const DEFAULT_GREETING = 'hello';",
      "",
    ].join("\n"),
    "utf-8",
  );

  runtime = await createGatewayRuntime({
    dbPath: tempDb,
    auditLogPath: tempAudit,
    autoImportGemini: false,
    autoImportCodex: false,
    profileOverride: "pilot",
  });
});

after(async () => {
  if (runtime) {
    await runtime.close();
    runtime = undefined;
  }
  if (tempRoot && fs.existsSync(tempRoot)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

function stringifyResult(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

describe("codeops native provider E2E gateway", () => {
  it("1. discovery.search finds codeops__batch_search enabled in active profile", async () => {
    assert.ok(runtime);
    const res = await runtime.discovery.search({ query: "batch_search" });
    const hit = res.results.find((r) => r.canonicalId === "codeops__batch_search");
    assert.ok(hit, `Expected codeops__batch_search in search results, got: ${res.results.map((r) => r.canonicalId).join(", ")}`);
    assert.equal(hit.enabledInActiveProfile, true);
    assert.equal(hit.codeCall, "mcp.codeops.batch_search");
  });

  it("2. discovery.getDetails returns raw schemas and TypeScript signatures", async () => {
    assert.ok(runtime);
    const details = await runtime.discovery.getDetails({
      capabilityIds: ["codeops__apply_edits", "codeops__quick_outline"],
      includeRawSchema: true,
      includeTypescript: true,
    });
    assert.equal(details.length, 2);

    const applyEdits = details.find((d) => d.canonicalId === "codeops__apply_edits");
    const quickOutline = details.find((d) => d.canonicalId === "codeops__quick_outline");
    assert.ok(applyEdits);
    assert.ok(quickOutline);

    assert.equal(applyEdits.riskClass, "mutating");
    assert.equal(quickOutline.riskClass, "read_only");
    assert.ok(applyEdits.inputSchema, "Expected inputSchema for codeops__apply_edits");
    assert.ok(quickOutline.inputSchema, "Expected inputSchema for codeops__quick_outline");
    assert.match(applyEdits.typescriptSignature ?? "", /mcp\.codeops\.apply_edits/);
    assert.match(quickOutline.typescriptSignature ?? "", /mcp\.codeops\.quick_outline/);
  });

  it("3. router.executeSingle runs codeops__workspace_snapshot", async () => {
    assert.ok(runtime);
    const res = await runtime.router.executeSingle({
      capabilityId: "codeops__workspace_snapshot",
      arguments: { cwd: tempWorkspace },
    });
    assert.equal(res.status, "COMPLETED");
    const data = res.data as { text?: string };
    assert.match(data.text ?? "", /codeops-e2e-fixture/);
    assert.match(data.text ?? "", /app\.ts/);
  });

  it("4. router.executeSingle runs codeops__batch_search and rejects unsafe git flags", async () => {
    assert.ok(runtime);
    const res = await runtime.router.executeSingle({
      capabilityId: "codeops__batch_search",
      arguments: {
        cwd: tempWorkspace,
        queries: [
          { type: "text", pattern: "hello" },
          { type: "git", pattern: "grep -O evil hello" },
          { type: "git", pattern: "diff --no-index app.ts package.json" },
        ],
      },
    });
    assert.equal(res.status, "COMPLETED");
    const data = res.data as { text?: string; queryCount?: number; errorCount?: number };
    assert.equal(data.queryCount, 3);
    assert.equal(data.errorCount, 2);
    assert.match(data.text ?? "", /app\.ts/);
    assert.match(data.text ?? "", /Rejected git command: forbidden option '-O'/);
    assert.match(data.text ?? "", /Rejected git command: forbidden option '--no-index'/);
  });

  it("5. router.executeWorkflow chains codeops__quick_outline and codeops__read_slices", async () => {
    assert.ok(runtime);
    const res = await runtime.router.executeWorkflow({
      steps: [
        {
          id: "s1",
          capabilityId: "codeops__quick_outline",
          arguments: { cwd: tempWorkspace, paths: ["app.ts"] },
        },
        {
          id: "s2",
          capabilityId: "codeops__read_slices",
          dependsOn: ["s1"],
          arguments: { cwd: tempWorkspace, lineRanges: ["app.ts:1-3"] },
        },
      ],
    });
    assert.equal(res.status, "COMPLETED");
    const out = stringifyResult(res.data);
    assert.match(out, /greet/);
    assert.match(out, /export function greet/);
  });

  it("6. router.executeSingle runs codeops__apply_edits with diff and updates the file", async () => {
    assert.ok(runtime);
    const res = await runtime.router.executeSingle({
      capabilityId: "codeops__apply_edits",
      arguments: {
        cwd: tempWorkspace,
        edits: [
          {
            path: "app.ts",
            hunks: [{ target: "hello ${name}", replacement: "world ${name}" }],
          },
        ],
        diff: true,
      },
    });
    assert.equal(res.status, "COMPLETED");
    const data = res.data as { text?: string };
    assert.match(data.text ?? "", /-  return `hello \$\{name\}`;/);
    assert.match(data.text ?? "", /\+  return `world \$\{name\}`;/);

    const updated = fs.readFileSync(path.join(tempWorkspace, "app.ts"), "utf-8");
    assert.match(updated, /world \$\{name\}/);
  });

  it("7. router.executeSingle runs codeops__run_checks and passes", async () => {
    assert.ok(runtime);
    const res = await runtime.router.executeSingle({
      capabilityId: "codeops__run_checks",
      arguments: {
        cwd: tempWorkspace,
        commands: [{ name: "echo", command: "node -e \"console.log('ok')\"" }],
      },
    });
    assert.equal(res.status, "COMPLETED");
    const data = res.data as { text?: string };
    assert.match(data.text ?? "", /PASS|ok/i);
  });

  it("8. refreshLiveServers succeeds in-process for codeops and preserves riskClass and timeoutMs", async () => {
    assert.ok(runtime);
    assert.equal(runtime.registry.getCapability("codeops__run_checks")?.enriched.timeoutMs, 150000);

    const refreshed = await runtime.refreshLiveServers(["codeops"]);
    const entry = refreshed.codeops as { error?: string; serverId?: string; toolCount?: number };
    assert.equal(entry.error, undefined);

    assert.equal(runtime.registry.getCapability("codeops__apply_edits")?.enriched.riskClass, "mutating");
    assert.equal(runtime.registry.getCapability("codeops__run_checks")?.enriched.riskClass, "mutating");
    assert.equal(runtime.registry.getCapability("codeops__batch_search")?.enriched.riskClass, "read_only");
    assert.equal(runtime.registry.getCapability("codeops__run_checks")?.enriched.timeoutMs, 150000);
  });
});
