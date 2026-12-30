import type {
  EnrichedCapabilityMetadata,
  RiskClass,
  ServerConnectionConfig,
} from "../types.ts";
import type { RawMcpTool } from "../connection/connection-manager.ts";
import type { McpRegistry } from "../registry/sqlite-registry.ts";
import { toCanonicalId } from "../registry/identifiers.ts";

export type NativeToolCallResult = {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
};

export type NativeToolContext = {
  signal?: AbortSignal;
  timeoutMs: number;
};

export interface NativeMcpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  riskClass?: RiskClass;
  category?: string;
  tags?: string[];
  handler: (
    args: Record<string, unknown>,
    ctx: NativeToolContext,
  ) => Promise<NativeToolCallResult> | NativeToolCallResult;
}

export interface NativeMcpProvider {
  serverId: string;
  displayName: string;
  description: string;
  version: string;
  defaultCategory: string;
  defaultRiskClass?: RiskClass;
  tools: NativeMcpToolDef[];
}

export function toServerConnectionConfig(
  provider: NativeMcpProvider,
  opts?: { timeoutMs?: number },
): ServerConnectionConfig {
  return {
    serverId: provider.serverId,
    displayName: provider.displayName,
    description: provider.description,
    transport: "in-process",
    originSource: "codemode-native",
    verificationClass: "VERIFIED_WORKING",
    authMode: "none",
    defaultCategory: provider.defaultCategory,
    ...(provider.defaultRiskClass ? { defaultRiskClass: provider.defaultRiskClass } : {}),
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  };
}

export function registerNativeProviderIntoRegistry(
  registry: McpRegistry,
  provider: NativeMcpProvider,
  opts?: { enabledInPilot?: boolean; timeoutMs?: number },
): { serverId: string; toolCount: number } {
  const now = new Date().toISOString();
  const enabledInPilot = opts?.enabledInPilot ?? true;
  const serverConfig = toServerConnectionConfig(provider, { timeoutMs: opts?.timeoutMs });

  registry.upsertServer({
    ...serverConfig,
    version: provider.version,
    state: "CONNECTED",
    toolCount: provider.tools.length,
    lastIntrospectedAt: now,
  });

  const rawTools: RawMcpTool[] = provider.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
  }));

  registry.upsertCapabilities(provider.serverId, rawTools, "LIVE_MCP", {
    serverName: provider.displayName,
    serverVersion: provider.version,
    resources: [],
    prompts: [],
    enrichment: {
      category: provider.defaultCategory,
      riskClass: provider.defaultRiskClass ?? "read_only",
      authMode: "none",
      enabledInPilot,
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    },
  });

  const toolsWithOverrides = provider.tools.filter(
    (tool) =>
      tool.category !== undefined ||
      tool.riskClass !== undefined ||
      tool.tags !== undefined,
  );

  if (toolsWithOverrides.length > 0) {
    const selectStmt = registry.db.prepare(
      "SELECT enriched_json FROM capabilities WHERE canonical_id = ?",
    );
    const updateStmt = registry.db.prepare(
      "UPDATE capabilities SET enriched_json = ? WHERE canonical_id = ?",
    );

    registry.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const tool of toolsWithOverrides) {
        const canonicalId = toCanonicalId(provider.serverId, tool.name);
        const row = selectStmt.get(canonicalId) as { enriched_json: string } | undefined;
        if (!row) continue;
        const enriched = JSON.parse(row.enriched_json) as EnrichedCapabilityMetadata;
        if (tool.category !== undefined) enriched.category = tool.category;
        if (tool.riskClass !== undefined) enriched.riskClass = tool.riskClass;
        if (tool.tags !== undefined) enriched.tags = [...tool.tags];
        updateStmt.run(JSON.stringify(enriched), canonicalId);
      }
      registry.db.exec("COMMIT;");
    } catch (err) {
      registry.db.exec("ROLLBACK;");
      throw err;
    }
  }

  return {
    serverId: provider.serverId,
    toolCount: provider.tools.length,
  };
}
