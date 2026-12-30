import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { McpConnectionManager } from "../src/connection/connection-manager.ts";
import { CapabilityDiscoveryEngine } from "../src/discovery/discovery-engine.ts";
import { ExecutionRouter } from "../src/execution/execution-router.ts";
import { PolicyEngine } from "../src/execution/policy-engine.ts";
import { startLoopbackBridge } from "../src/bridge/loopback-rpc-server.ts";
import { estimateTokensFromBytes } from "../src/registry/identifiers.ts";
import { McpRegistry } from "../src/registry/sqlite-registry.ts";
import { WorkerdCodeModeHost } from "../src/worker/workerd-host.ts";

export interface ScenarioMetric {
  id: number;
  name: string;
  status: string;
  latencyMs: number;
  roundTrips: number;
  errors: number;
  duplicateCalls: number;
  rawResultBytes: number;
  returnedBytes: number;
  contextReductionPct: number;
  notes?: string;
}

export interface ScaleSweepEntry {
  toolCount: number;
  fullCatalogBytes: number;
  fullCatalogTokensEst: number;
  searchLatencyMs: number;
  searchResultBytes: number;
  searchReductionPct: number;
}

export interface Full10ScenarioBenchmarkReport {
  timestamp: string;
  mode: "smoke" | "full";
  rssStartMb: number;
  rssEndMb: number;
  rssDeltaMb: number;
  recycleCount: number;
  scenarios: ScenarioMetric[];
  scaleSweep: ScaleSweepEntry[];
}

function writeBenchMockServer(targetPath: string, serverLabel: string): void {
  const source = `
import readline from "node:readline";

let transientAttempts = 0;
const writeCounts = new Map();

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}

function respondError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\\n");
}

const tools = [
  {
    name: "echo",
    description: "Echo message for ${serverLabel}",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  },
  {
    name: "large_payload",
    description: "Return a large structured list of items for filtering benchmarks",
    inputSchema: {
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
    },
  },
  {
    name: "transient_op",
    description: "Fails once with transient error then succeeds",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
    },
  },
  {
    name: "non_idempotent_write",
    description: "Increments internal counter per key to measure duplicate calls",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
    },
  },
  {
    name: "step_transform",
    description: "Transforms an input value for sequential dependency chains",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" }, step: { type: "number" } },
      required: ["value", "step"],
    },
  },
];

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === "initialize") {
    respond(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "${serverLabel}", version: "1.0.0" },
    });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "tools/list") {
    respond(id, { tools });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === "echo") {
      respond(id, {
        content: [{ type: "text", text: JSON.stringify({ server: "${serverLabel}", echo: args.message }) }],
      });
      return;
    }
    if (name === "large_payload") {
      const count = Math.min(Math.max(Number(args.count) || 50, 1), 1000);
      const items = Array.from({ length: count }, (_, i) => ({
        id: i + 1,
        server: "${serverLabel}",
        status: i % 10 === 0 ? "CRITICAL" : "OK",
        message: "event-log-line-" + i + "-" + "x".repeat(48),
      }));
      respond(id, {
        content: [{ type: "text", text: JSON.stringify({ total: items.length, items }) }],
      });
      return;
    }
    if (name === "transient_op") {
      transientAttempts += 1;
      if (transientAttempts === 1) {
        respond(id, {
          isError: true,
          content: [{ type: "text", text: "TRANSIENT_FAILURE: try again" }],
        });
        return;
      }
      respond(id, {
        content: [{ type: "text", text: JSON.stringify({ ok: true, key: args.key, attempts: transientAttempts }) }],
      });
      return;
    }
    if (name === "non_idempotent_write") {
      const k = String(args.key ?? "default");
      const next = (writeCounts.get(k) ?? 0) + 1;
      writeCounts.set(k, next);
      respond(id, {
        content: [{ type: "text", text: JSON.stringify({ key: k, writeCount: next }) }],
      });
      return;
    }
    if (name === "step_transform") {
      respond(id, {
        content: [{ type: "text", text: JSON.stringify({ step: args.step, out: String(args.value) + ":s" + args.step }) }],
      });
      return;
    }
    respondError(id, -32601, "Unknown tool: " + name);
    return;
  }
  if (id !== undefined) respond(id, {});
});
`;
  fs.writeFileSync(targetPath, source, "utf-8");
}

function seedSyntheticCatalog(reg: McpRegistry, totalTools: number): number {
  let bytes = 0;
  const serverCount = Math.max(1, Math.ceil(totalTools / 10));
  for (let s = 0; s < serverCount; s++) {
    const serverId = `synth-srv-${s}`;
    reg.upsertServer({
      serverId,
      transport: "stdio",
      command: process.execPath,
      args: ["noop.mjs"],
      originSource: "benchmark",
      state: "COLD_ONLY",
      toolCount: 0,
    });
    const tools = [];
    for (let j = 0; j < 10; j++) {
      const i = s * 10 + j;
      if (i >= totalTools) break;
      const inputSchema = {
        type: "object",
        properties: {
          target: { type: "string", description: `Target resource ${i}` },
          limit: { type: "number", description: "Max items" },
        },
        required: ["target"],
      };
      bytes += Buffer.byteLength(JSON.stringify(inputSchema), "utf-8");
      tools.push({
        name: `tool_${i}_action`,
        description: `Synthetic benchmark tool ${i} for catalog scale domain ${i % 5}`,
        inputSchema,
      });
    }
    reg.upsertCapabilities(serverId, tools, "CACHE_SNAPSHOT", {
      enrichment: {
        category: `domain_${s % 5}`,
        tags: ["synth", `scale-${totalTools}`],
        riskClass: "read_only",
        enabledInPilot: false,
      },
    });
  }
  return bytes;
}

export async function runFull10ScenarioBenchmark(options?: {
  smoke?: boolean;
}): Promise<Full10ScenarioBenchmarkReport> {
  const smoke = options?.smoke === true;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-codemode-bench10-"));
  const mockA = path.join(tmpDir, "mock-alpha.mjs");
  const mockB = path.join(tmpDir, "mock-beta.mjs");
  writeBenchMockServer(mockA, "alpha");
  writeBenchMockServer(mockB, "beta");

  const reg = new McpRegistry(path.join(tmpDir, "bench-reg.sqlite"));
  const mgr = new McpConnectionManager();

  const servers = [
    { id: "bench-alpha", script: mockA },
    { id: "bench-beta", script: mockB },
  ];
  for (const s of servers) {
    reg.upsertServer({
      serverId: s.id,
      transport: "stdio",
      command: process.execPath,
      args: [s.script],
      originSource: "benchmark",
      state: "REGISTERED",
      toolCount: 0,
    });
    mgr.registerServer({
      serverId: s.id,
      transport: "stdio",
      command: process.execPath,
      args: [s.script],
      originSource: "benchmark",
    });
    await reg.refreshFromLive(s.id, mgr, { enabledInPilot: true });
  }

  const policy = new PolicyEngine(reg.db, {
    defaultAction: "allow",
    defaultRateLimitPerMin: 1_000,
    serverPolicies: {},
    toolPatternPolicies: [],
    toolOverrides: {},
  });
  const discovery = new CapabilityDiscoveryEngine(reg, () => new Set(["bench-alpha", "bench-beta"]));
  const router = new ExecutionRouter({
    registry: reg,
    connectionManager: mgr,
    policyEngine: policy,
    getEnabledServers: () => new Set(["bench-alpha", "bench-beta"]),
    activeProfileName: () => "pilot",
    auditLogPath: path.join(tmpDir, "bench-audit.jsonl"),
  });
  const bridge = await startLoopbackBridge({ router, registry: reg, discovery });
  const workerdHost = new WorkerdCodeModeHost({
    bridgeUrl: bridge.url,
    bridgeBearerToken: bridge.bearerToken,
    bridge,
    rssLimitMb: 256,
  });

  const scenarios: ScenarioMetric[] = [];
  const scaleSweep: ScaleSweepEntry[] = [];

  try {
    await workerdHost.start();
    const rssStartMb = workerdHost.getCurrentRssMb();

    // 1. Unknown tool discovery
    {
      const t0 = performance.now();
      const found = await discovery.search({ query: "large_payload", limit: 5 });
      const details = await discovery.getDetails({
        capabilityIds: found.results.slice(0, 1).map((r) => r.canonicalId),
      });
      const latencyMs = Math.round(performance.now() - t0);
      const returnedBytes = Buffer.byteLength(JSON.stringify({ found, details }), "utf-8");
      const rawResultBytes = Math.max(
        returnedBytes,
        reg.listCapabilities({ includeCold: true }).reduce((a, c) => a + c.derived.schemaBytes, 0),
      );
      const pct = Math.max(0, Math.round(((rawResultBytes - returnedBytes) / rawResultBytes) * 10_000) / 100);
      scenarios.push({
        id: 1,
        name: "unknown-tool-discovery",
        status: found.results.length > 0 ? "COMPLETED" : "FAILED",
        latencyMs,
        roundTrips: 2,
        errors: found.results.length > 0 ? 0 : 1,
        duplicateCalls: 0,
        rawResultBytes,
        returnedBytes,
        contextReductionPct: pct,
      });
    }

    // 2. 3-tool composition
    {
      const t0 = performance.now();
      const res = await workerdHost.executeCode({
        code: `async () => {
          const a = await mcp.bench_alpha.echo({ message: "one" });
          const b = await mcp.bench_alpha.echo({ message: "two" });
          const c = await mcp.bench_alpha.echo({ message: "three" });
          return { count: 3, last: c.data?.echo ?? c.echo };
        }`,
      });
      scenarios.push({
        id: 2,
        name: "3-tool-composition",
        status: res.status,
        latencyMs: Math.round(performance.now() - t0),
        roundTrips: 1,
        errors: res.status === "COMPLETED" ? 0 : 1,
        duplicateCalls: 0,
        rawResultBytes: res.rawResultBytes,
        returnedBytes: res.returnedBytes,
        contextReductionPct: res.contextReductionPct ?? 0,
      });
    }

    // 3. 10-tool composition
    {
      const t0 = performance.now();
      const res = await workerdHost.executeCode({
        code: `async () => {
          const out = [];
          for (let i = 0; i < 10; i++) {
            const r = await mcp.bench_alpha.echo({ message: "item-" + i });
            out.push(r.data?.echo ?? r.echo);
          }
          return { count: out.length };
        }`,
      });
      scenarios.push({
        id: 3,
        name: "10-tool-composition",
        status: res.status,
        latencyMs: Math.round(performance.now() - t0),
        roundTrips: 1,
        errors: res.status === "COMPLETED" ? 0 : 1,
        duplicateCalls: 0,
        rawResultBytes: res.rawResultBytes,
        returnedBytes: res.returnedBytes,
        contextReductionPct: res.contextReductionPct ?? 0,
      });
    }

    // 4. Multi-server orchestration
    {
      const t0 = performance.now();
      const res = await workerdHost.executeCode({
        code: `async () => {
          const a = await mcp.bench_alpha.echo({ message: "from-alpha" });
          const b = await mcp.bench_beta.echo({ message: "from-beta" });
          return { servers: 2, ok: Boolean(a && b) };
        }`,
      });
      scenarios.push({
        id: 4,
        name: "multi-server-orchestration",
        status: res.status,
        latencyMs: Math.round(performance.now() - t0),
        roundTrips: 1,
        errors: res.status === "COMPLETED" ? 0 : 1,
        duplicateCalls: 0,
        rawResultBytes: res.rawResultBytes,
        returnedBytes: res.returnedBytes,
        contextReductionPct: res.contextReductionPct ?? 0,
      });
    }

    // 5. Parallel independent calls
    {
      const t0 = performance.now();
      const res = await workerdHost.executeCode({
        code: `async () => {
          const results = await Promise.all([
            mcp.bench_alpha.echo({ message: "p1" }),
            mcp.bench_beta.echo({ message: "p2" }),
            mcp.bench_alpha.echo({ message: "p3" }),
            mcp.bench_beta.echo({ message: "p4" }),
          ]);
          return { parallelCount: results.length };
        }`,
      });
      scenarios.push({
        id: 5,
        name: "parallel-independent-calls",
        status: res.status,
        latencyMs: Math.round(performance.now() - t0),
        roundTrips: 1,
        errors: res.status === "COMPLETED" ? 0 : 1,
        duplicateCalls: 0,
        rawResultBytes: res.rawResultBytes,
        returnedBytes: res.returnedBytes,
        contextReductionPct: res.contextReductionPct ?? 0,
      });
    }

    // 6. Large response filtering / reduction
    {
      const count = smoke ? 120 : 400;
      const t0 = performance.now();
      const res = await workerdHost.executeCode({
        code: `async () => {
          const r = await mcp.bench_alpha.large_payload({ count: ${count} });
          const items = r.data?.items ?? r.items ?? [];
          const critical = items.filter((i) => i.status === "CRITICAL").map((i) => i.id);
          return { total: items.length, criticalCount: critical.length, sample: critical.slice(0, 3) };
        }`,
      });
      scenarios.push({
        id: 6,
        name: "large-response-filtering",
        status: res.status,
        latencyMs: Math.round(performance.now() - t0),
        roundTrips: 1,
        errors: res.status === "COMPLETED" ? 0 : 1,
        duplicateCalls: 0,
        rawResultBytes: res.rawResultBytes,
        returnedBytes: res.returnedBytes,
        contextReductionPct: res.contextReductionPct ?? 0,
      });
    }

    // 7. Error & retry
    {
      const t0 = performance.now();
      const res = await workerdHost.executeCode({
        code: `async () => {
          try {
            const first = await mcp.bench_alpha.transient_op({ key: "retry-key" });
            if (first.ok === false || first.raw?.isError) {
              return await mcp.bench_alpha.transient_op({ key: "retry-key" });
            }
            return first;
          } catch {
            return await mcp.bench_alpha.transient_op({ key: "retry-key" });
          }
        }`,
      });
      scenarios.push({
        id: 7,
        name: "error-and-retry",
        status: res.status,
        latencyMs: Math.round(performance.now() - t0),
        roundTrips: 1,
        errors: res.status === "COMPLETED" ? 0 : 1,
        duplicateCalls: 0,
        rawResultBytes: res.rawResultBytes,
        returnedBytes: res.returnedBytes,
        contextReductionPct: res.contextReductionPct ?? 0,
      });
    }

    // 8. Unavailable tool handling
    {
      const t0 = performance.now();
      const res = await router.executeSingle({
        capabilityId: "nonexistent__missing_tool",
        arguments: {},
      });
      scenarios.push({
        id: 8,
        name: "unavailable-tool-handling",
        status: res.status === "FAILED" ? "COMPLETED" : "FAILED",
        latencyMs: Math.round(performance.now() - t0),
        roundTrips: 1,
        errors: res.error?.code === "CAPABILITY_NOT_FOUND" ? 0 : 1,
        duplicateCalls: 0,
        rawResultBytes: res.rawResultBytes,
        returnedBytes: res.returnedBytes,
        contextReductionPct: res.contextReductionPct ?? 0,
        notes: `errorCode=${res.error?.code ?? "none"}`,
      });
    }

    // 9. Sequential dependencies
    {
      const t0 = performance.now();
      const res = await workerdHost.executeCode({
        code: `async () => {
          const s1 = await mcp.bench_alpha.step_transform({ value: "seed", step: 1 });
          const v1 = s1.data?.out ?? s1.out;
          const s2 = await mcp.bench_beta.step_transform({ value: v1, step: 2 });
          const v2 = s2.data?.out ?? s2.out;
          const s3 = await mcp.bench_alpha.step_transform({ value: v2, step: 3 });
          return { final: s3.data?.out ?? s3.out };
        }`,
      });
      scenarios.push({
        id: 9,
        name: "sequential-dependencies",
        status: res.status,
        latencyMs: Math.round(performance.now() - t0),
        roundTrips: 1,
        errors: res.status === "COMPLETED" ? 0 : 1,
        duplicateCalls: 0,
        rawResultBytes: res.rawResultBytes,
        returnedBytes: res.returnedBytes,
        contextReductionPct: res.contextReductionPct ?? 0,
      });
    }

    // 10. Duplicate-call prevention
    {
      const t0 = performance.now();
      const res = await workerdHost.executeCode({
        code: `async () => {
          const r = await mcp.bench_alpha.non_idempotent_write({ key: "order-1" });
          const payload = r.data ?? r;
          return { writeCount: payload.writeCount };
        }`,
      });
      const writeCount = (res.data as any)?.writeCount ?? 0;
      const duplicateCalls = Math.max(0, writeCount - 1);
      scenarios.push({
        id: 10,
        name: "duplicate-call-prevention",
        status: res.status === "COMPLETED" && duplicateCalls === 0 ? "COMPLETED" : "FAILED",
        latencyMs: Math.round(performance.now() - t0),
        roundTrips: 1,
        errors: res.status === "COMPLETED" && duplicateCalls === 0 ? 0 : 1,
        duplicateCalls,
        rawResultBytes: res.rawResultBytes,
        returnedBytes: res.returnedBytes,
        contextReductionPct: res.contextReductionPct ?? 0,
      });
    }

    const rssEndMb = workerdHost.getCurrentRssMb();
    const recycleCount = workerdHost.getRecycleCount();

    // Catalog scale sweep: 50 / 200 / 520 tools (isolated temp DBs)
    const sizes = [50, 200, 520];
    for (const toolCount of sizes) {
      const sReg = new McpRegistry(path.join(tmpDir, `scale-${toolCount}.sqlite`));
      const fullCatalogBytes = seedSyntheticCatalog(sReg, toolCount);
      const sDisc = new CapabilityDiscoveryEngine(sReg, () => new Set());
      const t0 = performance.now();
      const found = await sDisc.search({ query: "tool_25_action domain_0", includeCold: true, limit: 8 });
      const searchLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
      const searchResultBytes = Buffer.byteLength(JSON.stringify(found.results), "utf-8");
      const searchReductionPct =
        fullCatalogBytes > 0
          ? Math.max(
              0,
              Math.round(((fullCatalogBytes - searchResultBytes) / fullCatalogBytes) * 10_000) / 100,
            )
          : 0;
      scaleSweep.push({
        toolCount,
        fullCatalogBytes,
        fullCatalogTokensEst: estimateTokensFromBytes(fullCatalogBytes),
        searchLatencyMs,
        searchResultBytes,
        searchReductionPct,
      });
      sReg.close();
    }

    return {
      timestamp: new Date().toISOString(),
      mode: smoke ? "smoke" : "full",
      rssStartMb,
      rssEndMb,
      rssDeltaMb: Math.round((rssEndMb - rssStartMb) * 100) / 100,
      recycleCount,
      scenarios,
      scaleSweep,
    };
  } finally {
    await workerdHost.dispose();
    await bridge.close();
    await mgr.closeAll();
    reg.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Windows may briefly hold SQLite/tmp handles after close
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const smoke = process.argv.includes("--smoke");
  runFull10ScenarioBenchmark({ smoke })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
