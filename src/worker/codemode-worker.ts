import { DynamicWorkerExecutor, normalizeCode, type ResolvedProvider } from "@cloudflare/codemode";

const DEFAULT_CPU_MS = 5_000;
const DEFAULT_SUB_REQUESTS = 50;
const MAX_LOG_CHARS = 24_000;

interface Env {
  LOADER: any;
  BRIDGE_URL: string;
  BRIDGE_TOKEN: string;
  REQUIRE_EXEC_AUTH?: string;
  EXECUTION_MODE?: string;
}

interface NamespaceManifest {
  namespace: string;
  methods: Array<{
    codeMethod: string;
    canonicalId: string;
  }>;
}

interface WorkerExecPayload {
  executionId: string;
  code: string;
  timeoutMs?: number;
  cpuMs?: number;
  maxSubRequests?: number;
  subRequests?: number;
  maxLogChars?: number;
  namespaces: NamespaceManifest[];
  allowedServers?: string[];
  approvalToken?: string;
  approvalExecutionId?: string;
}

function boundWorkerLogs(logs: string[] | undefined, maxLogChars: number): string[] | undefined {
  if (!logs || logs.length === 0) return logs;
  const bounded: string[] = [];
  let used = 0;
  let truncated = false;
  for (const entry of logs) {
    const line = String(entry);
    const remaining = maxLogChars - used;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    if (line.length <= remaining) {
      bounded.push(line);
      used += line.length;
    } else {
      bounded.push(line.slice(0, remaining));
      used += remaining;
      truncated = true;
      break;
    }
  }
  if (truncated) {
    bounded.push(`[logs truncated at ${maxLogChars} chars]`);
  }
  return bounded;
}

const SANDBOX_PRELUDE_ERROR_CLASS = String.raw`
class McpToolExecutionError extends Error {
  constructor(message, code, canonicalId, raw) {
    super(message);
    this.name = "McpToolExecutionError";
    this.code = code;
    this.canonicalId = canonicalId;
    this.raw = raw;
  }
}
function __safeErrorString(err) {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "symbol") return err.toString();
  if (err === null) return "null";
  if (err === undefined) return "undefined";
  if (typeof err === "string") return err;
  try {
    return String(err);
  } catch {
    try {
      const json = JSON.stringify(err);
      if (json !== undefined) return json;
    } catch {}
    return "[Unserializable thrown value]";
  }
}
function __safeLogArg(v) {
  if (typeof v === "string") return v;
  if (typeof v === "symbol") return v.toString();
  try {
    return String(v);
  } catch {
    try {
      const json = JSON.stringify(v);
      return json !== undefined ? json : "[Unserializable]";
    } catch {
      return "[Unserializable]";
    }
  }
}
function __shapeToolEnvelope(res, opts) {
  if (!res || typeof res !== "object") return res;
  if (opts && opts.includeRaw === true) return res;
  const shaped = { ok: res.ok, data: res.data };
  if (res.error !== undefined) {
    shaped.error = res.error;
  }
  if ("text" in res) {
    Object.defineProperty(shaped, "text", {
      value: res.text,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  if ("raw" in res) {
    Object.defineProperty(shaped, "raw", {
      value: res.raw,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return shaped;
}
const __IGNORED_PROXY_PROPS = new Set(["then", "toJSON", "inspect", "valueOf", "toString"]);
function __levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}
function __tokenizeIdentifier(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}
function __suggestClosestMethods(target, candidates, limit) {
  const max = limit || 3;
  if (!Array.isArray(candidates) || candidates.length === 0 || max <= 0) return [];
  const targetNorm = String(target).trim().toLowerCase();
  if (!targetNorm) return candidates.slice(0, max);
  const targetTokens = new Set(__tokenizeIdentifier(target));
  const scored = candidates.map((candidate) => {
    const candNorm = String(candidate).toLowerCase();
    const dist = __levenshtein(targetNorm, candNorm);
    const maxLen = Math.max(targetNorm.length, candNorm.length, 1);
    const levSim = 1 - dist / maxLen;
    const candTokens = __tokenizeIdentifier(candidate);
    let shared = 0;
    for (const tok of candTokens) {
      if (targetTokens.has(tok)) {
        shared += 1;
      } else {
        for (const tTok of targetTokens) {
          if ((tok.startsWith(tTok) || tTok.startsWith(tok)) && Math.min(tok.length, tTok.length) >= 3) {
            shared += 0.65;
            break;
          }
        }
      }
    }
    const union = Math.max(targetTokens.size + candTokens.length - shared, 1);
    const jaccard = shared / union;
    const coverage = targetTokens.size > 0 ? Math.min(1, shared / targetTokens.size) : 0;
    let bonus = 0;
    if (candNorm === targetNorm) bonus = 1.0;
    else if (candNorm.startsWith(targetNorm) || targetNorm.startsWith(candNorm)) bonus = 0.45;
    else if (candNorm.includes(targetNorm) || targetNorm.includes(candNorm)) bonus = 0.35;
    return {
      candidate,
      dist,
      score: levSim * 0.45 + coverage * 0.35 + jaccard * 0.1 + bonus * 0.25,
    };
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.dist !== b.dist) return a.dist - b.dist;
    if (a.candidate.length !== b.candidate.length) return a.candidate.length - b.candidate.length;
    return a.candidate.localeCompare(b.candidate);
  });
  return scored.slice(0, max).map((s) => s.candidate);
}
function __wrapNamespace(nsObj, methodToCanonicalId, namespace) {
  const validMethods = Object.keys(methodToCanonicalId);
  return new Proxy({}, {
    get(_, prop) {
      if (typeof prop !== "string") return undefined;
      if (Object.prototype.hasOwnProperty.call(methodToCanonicalId, prop)) {
        const canonicalId = methodToCanonicalId[prop];
        return async (args, opts) => {
          const res = await nsObj[prop](args, opts);
          if (res && res.__mcpError === true) {
            throw new McpToolExecutionError(res.message, res.code, res.canonicalId || canonicalId, res.raw ?? null);
          }
          return __shapeToolEnvelope(res, opts);
        };
      }
      if (__IGNORED_PROXY_PROPS.has(prop) || prop in Object.prototype) {
        return undefined;
      }
      const suggestions = __suggestClosestMethods(prop, validMethods, 3);
      const hint = suggestions.length > 0
        ? " Did you mean: " + suggestions.map((m) => "mcp." + namespace + "." + m + "(...)").join(", ")
        : "";
      throw new Error("Unknown method mcp." + namespace + "." + prop + "." + hint);
    },
    ownKeys() {
      return validMethods;
    },
    getOwnPropertyDescriptor(_, prop) {
      if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(methodToCanonicalId, prop)) {
        return { enumerable: true, configurable: true };
      }
      return undefined;
    },
  });
}
`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const authRequired = String(env.REQUIRE_EXEC_AUTH ?? "").toLowerCase() === "true";
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        runtime: "cloudflare-workerd",
        hasLoader: Boolean(env.LOADER),
        executionMode: env.EXECUTION_MODE || "local",
        authRequired,
        hasBridgeUrl: Boolean(env.BRIDGE_URL && env.BRIDGE_URL.trim().length > 0),
      });
    }

    if (request.method !== "POST" || url.pathname !== "/execute-code") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    if (authRequired) {
      const provided = request.headers.get("authorization") ?? "";
      const expected = `Bearer ${env.BRIDGE_TOKEN ?? ""}`;
      if (!env.BRIDGE_TOKEN || provided.length !== expected.length) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      let diff = 0;
      for (let i = 0; i < expected.length; i++) {
        diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
      }
      if (diff !== 0) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
    }

    const body = (await request.json()) as WorkerExecPayload;
    const timeoutMs = Math.min(Math.max(body.timeoutMs ?? 30_000, 500), 660_000);
    const cpuMs = Math.min(Math.max(body.cpuMs ?? DEFAULT_CPU_MS, 50), 300_000);
    const subRequests = Math.min(
      Math.max(body.maxSubRequests ?? body.subRequests ?? DEFAULT_SUB_REQUESTS, 1),
      1_000,
    );
    const maxLogChars = Math.min(Math.max(body.maxLogChars ?? MAX_LOG_CHARS, 256), 256_000);

    const invokeHostBridge = async (
      capabilityId: string,
      args: unknown,
      callOpts?: { throwOnError?: boolean; includeRaw?: boolean },
    ) => {
      const resp = await fetch(`${env.BRIDGE_URL}/invoke`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.BRIDGE_TOKEN}`,
        },
        body: JSON.stringify({
          executionId: body.executionId,
          capabilityId,
          arguments: args ?? {},
          timeoutMs,
          allowedServers: body.allowedServers,
          approvalToken: body.approvalToken,
          approvalExecutionId: body.approvalExecutionId,
        }),
      });

      const data = (await resp.json()) as {
        ok: boolean;
        code?: string;
        message?: string;
        canonicalId?: string;
        envelope?: { ok: boolean; data: unknown; text: string; raw: unknown; error?: unknown };
      };

      if (!data.ok) {
        if (callOpts?.throwOnError === false && data.envelope) {
          return {
            ...data.envelope,
            error:
              data.envelope.error ??
              data.message ??
              data.envelope.text ??
              `Tool '${capabilityId}' failed`,
          };
        }
        const errCode = data.code ?? "UPSTREAM_TOOL_ERROR";
        const errMsg = data.message ?? data.envelope?.text ?? `Tool '${capabilityId}' failed`;
        return {
          __mcpError: true,
          code: errCode,
          canonicalId: data.canonicalId ?? capabilityId,
          message: `[${errCode}] ${errMsg}`,
          raw: data.envelope?.raw ?? null,
        };
      }

      return data.envelope;
    };

    const bridgePost = async (path: string, payload: Record<string, unknown>) => {
      const resp = await fetch(`${env.BRIDGE_URL}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.BRIDGE_TOKEN}`,
        },
        body: JSON.stringify({ ...payload, executionId: body.executionId }),
      });
      const data = (await resp.json()) as { ok: boolean; data?: unknown; error?: string };
      if (!data.ok) throw new Error(`[DISCOVERY_ERROR] ${data.error ?? "discovery failed"}`);
      return data.data;
    };

    const providers: ResolvedProvider[] = [];
    const nsInitExprs: string[] = [];

    for (const ns of body.namespaces ?? []) {
      const fns: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      const methodMap: Record<string, string> = {};
      for (const m of ns.methods) {
        methodMap[m.codeMethod] = m.canonicalId;
        fns[m.codeMethod] = async (args?: unknown, opts?: unknown) =>
          invokeHostBridge(
            m.canonicalId,
            args,
            opts as { throwOnError?: boolean; includeRaw?: boolean } | undefined,
          );
      }
      const providerName = `__ns_${ns.namespace}`;
      nsInitExprs.push(`${ns.namespace}: __wrapNamespace(${providerName}, ${JSON.stringify(methodMap)}, ${JSON.stringify(ns.namespace)})`);
      providers.push({
        name: providerName,
        fns,
      });
    }

    providers.push({
      name: "__mcp_core",
      fns: {
        discover: async (query: unknown, opts?: unknown) =>
          bridgePost("/discover", { ...((opts as object) ?? {}), query: String(query ?? "") }),
        describe: async (canonicalIds: unknown, opts?: unknown) =>
          bridgePost("/describe", { ...((opts as object) ?? {}), canonicalIds }),
        call: async (capabilityId: unknown, args?: unknown, opts?: unknown) =>
          invokeHostBridge(
            String(capabilityId),
            args,
            opts as { throwOnError?: boolean; includeRaw?: boolean } | undefined,
          ),
      },
      prelude: `${SANDBOX_PRELUDE_ERROR_CLASS}
const __maxLogChars = ${maxLogChars};
let __logCharsUsed = 0;
let __logTruncated = false;
function __pushLog(prefix, args) {
  if (__logTruncated) return;
  const line = prefix + args.map(__safeLogArg).join(" ");
  const remaining = __maxLogChars - __logCharsUsed;
  if (line.length <= remaining) {
    __logs.push(line);
    __logCharsUsed += line.length;
  } else {
    if (remaining > 0) {
      __logs.push(line.slice(0, remaining));
      __logCharsUsed += remaining;
    }
    __logs.push("[logs truncated at " + __maxLogChars + " chars]");
    __logTruncated = true;
  }
}
console.log = (...a) => __pushLog("", a);
console.warn = (...a) => __pushLog("[warn] ", a);
console.error = (...a) => __pushLog("[error] ", a);
const mcp = Object.freeze({
  discover: (query, opts) => __mcp_core.discover(query, opts),
  describe: (ids, opts) => __mcp_core.describe(ids, opts),
  call: async (cid, args, opts) => {
    const res = await __mcp_core.call(cid, args, opts);
    if (res && res.__mcpError === true) {
      throw new McpToolExecutionError(res.message, res.code, res.canonicalId || String(cid), res.raw ?? null);
    }
    return __shapeToolEnvelope(res, opts);
  },
  ${nsInitExprs.join(",\n  ")}
});`,
    });

    const executor = new DynamicWorkerExecutor({
      loader: env.LOADER,
      globalOutbound: null,
      timeout: timeoutMs,
      limits: {
        cpuMs,
        subRequests,
      },
    });

    try {
      const normalized = normalizeCode(body.code);
      const safeWrappedCode = `async () => {
  try {
    return await (${normalized})();
  } catch (err) {
    if (err instanceof Error) throw err;
    throw new Error(__safeErrorString(err));
  }
}`;
      const result = await executor.execute(safeWrappedCode, providers);
      return Response.json({
        ...result,
        ...(result.logs ? { logs: boundWorkerLogs(result.logs, maxLogChars) } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message || String(err) : String(err);
      return Response.json({
        result: undefined,
        error: message,
      });
    }
  },
};
