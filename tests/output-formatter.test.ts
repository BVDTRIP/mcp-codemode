import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatCapabilityDetailsMarkdown,
  formatCliOutput,
  formatExecuteResultMarkdown,
  formatExecutionStatusMarkdown,
  formatPlanResultMarkdown,
  formatSearchResultMarkdown,
  resolveCliOutputFormat,
  resolveMcpOutputFormat,
  stripAnsi,
} from "../src/formatting/output-formatter.ts";
import type { ExecuteResponse, ExecutionPlan } from "../src/types.ts";

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/;

test("resolveMcpOutputFormat defaults to pretty and honors CODEMODE_OUTPUT_FORMAT=json", () => {
  assert.equal(resolveMcpOutputFormat({}), "pretty");
  assert.equal(resolveMcpOutputFormat({ CODEMODE_OUTPUT_FORMAT: "pretty" }), "pretty");
  assert.equal(resolveMcpOutputFormat({ CODEMODE_OUTPUT_FORMAT: "json" }), "json");
  assert.equal(resolveMcpOutputFormat({ CODEMODE_OUTPUT_FORMAT: "JSON" }), "json");
});

test("resolveCliOutputFormat defaults to pretty with or without TTY unless JSON is requested", () => {
  assert.equal(resolveCliOutputFormat({ isTTY: false, args: [], env: {} }), "pretty");
  assert.equal(resolveCliOutputFormat({ isTTY: true, args: [], env: {} }), "pretty");
  assert.equal(resolveCliOutputFormat({ isTTY: true, args: ["--json"], env: {} }), "json");
  assert.equal(resolveCliOutputFormat({ isTTY: false, args: ["--pretty"], env: {} }), "pretty");
  assert.equal(resolveCliOutputFormat({ isTTY: false, args: [], env: { CODEMODE_CLI_FORMAT: "pretty" } }), "pretty");
  assert.equal(resolveCliOutputFormat({ isTTY: true, args: [], env: { CODEMODE_CLI_FORMAT: "json" } }), "json");
});

test("stripAnsi removes CSI and OSC escape codes cleanly", () => {
  const dirty = "\x1b[32mPASS\x1b[0m \x1b[1;31mFAIL\x1b[0m \x1b]0;window-title\x07ok";
  assert.equal(stripAnsi(dirty), "PASS FAIL ok");
});

test("formatExecuteResultMarkdown renders COMPLETED structured data with compact header and omits empty noise", () => {
  const res: ExecuteResponse = {
    executionId: "code_785c8d1823854b46",
    status: "COMPLETED",
    mode: "code",
    invocationsCount: 2,
    durationMs: 42,
    serversTouched: ["codeops", "fastsh"],
    rawResultBytes: 4000,
    returnedBytes: 1000,
    contextReductionPct: 75,
    warnings: [],
    logs: [],
    data: { ok: true, count: 3, items: ["a", "b"] },
  };

  const md = formatExecuteResultMarkdown(res, { label: "Audit repo" });
  const firstLine = md.split("\n")[0];
  assert.match(firstLine, /\*\*COMPLETED\*\*/);
  assert.match(firstLine, /Audit repo/);
  assert.match(firstLine, /`code`/);
  assert.match(firstLine, /`code_785c8d18`/);
  assert.match(firstLine, /42ms/);
  assert.match(firstLine, /2 calls/);
  assert.match(firstLine, /codeops, fastsh/);
  assert.match(md, /### Output/);
  assert.match(md, /```json\n\{\n  "ok": true,/);
  assert.doesNotMatch(md, /### Warnings/);
  assert.doesNotMatch(md, /### Logs/);
  assert.doesNotMatch(md, ANSI_RE);
});

test("formatExecuteResultMarkdown renders multi-line stdout/stderr with real newlines and zero ANSI", () => {
  const res: ExecuteResponse = {
    executionId: "code_99aa11bb22cc",
    status: "COMPLETED",
    mode: "code",
    invocationsCount: 1,
    durationMs: 185,
    serversTouched: ["codeops"],
    rawResultBytes: 512,
    returnedBytes: 512,
    data: {
      summary: "2/2 checks passed",
      output: "\x1b[32mPASS\x1b[0m typecheck (120ms)\r\n\x1b[32mPASS\x1b[0m unit tests (65ms)\r\nDone.",
    },
  };

  const md = formatExecuteResultMarkdown(res);
  assert.doesNotMatch(md, ANSI_RE, "MCP Markdown must never contain ANSI escape codes");
  assert.doesNotMatch(md, /\\n/, "Multi-line output must use real newlines, not escaped \\n");
  assert.match(md, /PASS typecheck \(120ms\)\nPASS unit tests \(65ms\)\nDone\./);
});

test("formatExecuteResultMarkdown puts Error immediately after header for FAILED and DENIED", () => {
  const failed: ExecuteResponse = {
    executionId: "single_deadbeef1234",
    status: "FAILED",
    mode: "single",
    invocationsCount: 1,
    durationMs: 15,
    serversTouched: ["fastsh"],
    rawResultBytes: 128,
    returnedBytes: 128,
    error: {
      code: "UPSTREAM_TOOL_ERROR",
      message: "\x1b[31mCommand exited with code 1\x1b[0m",
      details: { exitCode: 1 },
    },
  };

  const md = formatExecuteResultMarkdown(failed);
  assert.doesNotMatch(md, ANSI_RE);
  const errorIdx = md.indexOf("### Error");
  assert.ok(errorIdx > 0 && errorIdx < 160, "Error section must appear immediately after header");
  assert.match(md, /`UPSTREAM_TOOL_ERROR`/);
  assert.match(md, /Command exited with code 1/);
  assert.match(md, /"exitCode": 1/);
});

test("formatExecuteResultMarkdown highlights PENDING_CONFIRMATION with actionable approval command", () => {
  const pending: ExecuteResponse = {
    executionId: "exec_confirm_12345678",
    status: "PENDING_CONFIRMATION",
    mode: "single",
    invocationsCount: 0,
    durationMs: 4,
    serversTouched: ["github"],
    rawResultBytes: 0,
    returnedBytes: 0,
    error: {
      code: "CONFIRMATION_REQUIRED",
      message: "Destructive action requires operator approval",
    },
  };

  const md = formatExecuteResultMarkdown(pending);
  assert.match(md, /\*\*PENDING_CONFIRMATION\*\*/);
  assert.match(md, /### Confirmation Required/);
  assert.match(md, /mcp-codemode approve exec_confirm_12345678/);
});

test("formatExecuteResultMarkdown truncates huge payloads cleanly with closed code fence and spillPath", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line-${i + 1}: ${"x".repeat(40)}`).join("\n");
  const res: ExecuteResponse = {
    executionId: "code_bigpayload0001",
    status: "COMPLETED",
    mode: "code",
    invocationsCount: 1,
    durationMs: 90,
    serversTouched: ["fastsh"],
    rawResultBytes: lines.length,
    returnedBytes: lines.length,
    truncated: true,
    originalBytes: lines.length,
    spillPath: "C:\\temp\\spill-big.json",
    data: lines,
  };

  const md = formatExecuteResultMarkdown(res, { maxChars: 1200 });
  const fenceCount = (md.match(/```/g) ?? []).length;
  assert.equal(fenceCount % 2, 0, "Code fences must remain balanced after truncation");
  assert.match(md, /truncated:/i);
  assert.match(md, /lines omitted/i);
  assert.match(md, /spill-big\.json/);
});

test("formatExecuteResultMarkdown safely handles circular references, BigInt, null, and undefined", () => {
  const circular: Record<string, unknown> = { big: 9007199254740993n };
  circular.self = circular;

  const res: ExecuteResponse = {
    executionId: "code_edge0001",
    status: "COMPLETED",
    mode: "code",
    invocationsCount: 1,
    durationMs: 5,
    serversTouched: [],
    rawResultBytes: 0,
    returnedBytes: 0,
    data: circular,
  };

  const md = formatExecuteResultMarkdown(res);
  assert.match(md, /9007199254740993/);
  assert.match(md, /\[Circular\]/);

  const nullRes: ExecuteResponse = { ...res, data: null };
  assert.doesNotThrow(() => formatExecuteResultMarkdown(nullRes));
  const undefRes: ExecuteResponse = { ...res, data: undefined };
  assert.doesNotThrow(() => formatExecuteResultMarkdown(undefRes));
});

test("formatCliOutput emits ANSI only when isTTY && !noColor and returns valid JSON in json mode", () => {
  const sample: ExecuteResponse = {
    executionId: "exec_cli_0001",
    status: "COMPLETED",
    mode: "single",
    invocationsCount: 1,
    durationMs: 18,
    serversTouched: ["fastsh"],
    rawResultBytes: 32,
    returnedBytes: 32,
    data: { branch: "feat/readable-output" },
  };

  const ttyColored = formatCliOutput(sample, { isTTY: true, noColor: false, format: "pretty" });
  assert.match(ttyColored, ANSI_RE, "TTY with color enabled should emit semantic ANSI codes");
  assert.match(stripAnsi(ttyColored), /COMPLETED/);
  assert.match(stripAnsi(ttyColored), /feat\/readable-output/);

  const ttyNoColor = formatCliOutput(sample, { isTTY: true, noColor: true, format: "pretty" });
  assert.doesNotMatch(ttyNoColor, ANSI_RE, "NO_COLOR must suppress all ANSI codes");
  assert.match(ttyNoColor, /COMPLETED/);

  const nonTtyPretty = formatCliOutput(sample, { isTTY: false, noColor: false, format: "pretty" });
  assert.doesNotMatch(nonTtyPretty, ANSI_RE, "Non-TTY must never emit ANSI codes");

  const jsonMode = formatCliOutput(sample, { isTTY: true, noColor: false, format: "json" });
  assert.doesNotMatch(jsonMode, ANSI_RE);
  assert.deepEqual(JSON.parse(jsonMode), sample);
});

test("gateway secondary formatters (search, details, plan, status) produce clean ANSI-free Markdown", () => {
  const searchMd = formatSearchResultMarkdown({
    totalIndexed: 10,
    returned: 1,
    results: [
      {
        canonicalId: "fastsh__run",
        codeCall: "mcp.fastsh.run",
        summary: "Run shell command",
        category: "shell",
        enabledInActiveProfile: true,
        prerequisiteOk: true,
      },
    ],
  });
  assert.match(searchMd, /fastsh__run/);
  assert.doesNotMatch(searchMd, ANSI_RE);

  const detailsMd = formatCapabilityDetailsMarkdown({
    count: 1,
    capabilities: [
      {
        canonicalId: "fastsh__run",
        codeCall: "mcp.fastsh.run",
        description: "Run a shell command",
        typescriptSignature: "mcp.fastsh.run(args: { cmd: string }): Promise<unknown>",
      },
    ],
  });
  assert.match(detailsMd, /fastsh__run/);
  assert.match(detailsMd, /```ts/);
  assert.doesNotMatch(detailsMd, ANSI_RE);

  const plan: ExecutionPlan = {
    planId: "plan_1234",
    valid: true,
    mode: "single",
    riskScore: 1,
    requiresApproval: false,
    waves: [
      {
        waveIndex: 0,
        parallel: false,
        steps: [
          {
            id: "s1",
            capabilityId: "fastsh__run",
            safetyClass: "read_only",
            riskWeight: 1,
            policyAction: "allow",
            reason: "allowed",
            dependsOn: [],
          },
        ],
      },
    ],
    dependencyEdges: [],
    warnings: [],
    recoveryHints: [],
  };
  const planMd = formatPlanResultMarkdown(plan);
  assert.match(planMd, /\*\*PLAN VALID\*\*/);
  assert.match(planMd, /fastsh__run/);
  assert.doesNotMatch(planMd, ANSI_RE);

  const statusMd = formatExecutionStatusMarkdown({
    recent: [
      {
        executionId: "exec_1",
        status: "COMPLETED",
        mode: "single",
        durationMs: 10,
        targetSummary: "fastsh__run",
      },
    ],
  });
  assert.match(statusMd, /exec_1/);
  assert.doesNotMatch(statusMd, ANSI_RE);
});

test("formatExecutionStatusMarkdown reports governor mode and estimated net tokens", () => {
  const statusMd = formatExecutionStatusMarkdown({
    governor: { enabled: true, mode: "observe_only", accounting: { netSavedTokens: -24 } },
  });
  assert.match(statusMd, /mode=observe_only/);
  assert.match(statusMd, /estimated net tokens=-24/);
});
