import crypto from "node:crypto";

// Superset of ECMAScript keywords + @cloudflare/codemode sanitizeToolName() reserved words
const JS_RESERVED = new Set([
  "abstract", "arguments", "async", "await", "boolean", "break", "byte", "call",
  "case", "catch", "char", "class", "const", "continue", "debugger", "default",
  "delete", "do", "double", "else", "enum", "eval", "export", "extends", "false",
  "final", "finally", "float", "for", "function", "goto", "if", "implements",
  "import", "in", "instanceof", "int", "interface", "let", "long", "native",
  "new", "null", "package", "private", "protected", "public", "return", "short",
  "static", "super", "switch", "synchronized", "this", "throw", "throws",
  "transient", "true", "try", "typeof", "undefined", "var", "void", "volatile",
  "while", "with", "yield",
]);

export function toCanonicalId(serverId: string, toolName: string): string {
  return `${serverId}__${toolName}`;
}

export function toSourceScopedServerId(
  sourceClient: string,
  sourceScope: string,
  sourceServerId: string,
): string {
  const client = sourceClient.trim().toLowerCase();
  const scope = sourceScope.trim().toLowerCase();
  const server = sourceServerId.trim();
  if (!client || !scope || !server) {
    throw new Error("sourceClient, sourceScope and sourceServerId are required");
  }
  const identity = { sourceClient: client, sourceScope: scope, sourceServerId: server };
  const slug = `${client}-${scope}-${server}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "") || "server";
  return `${slug}-${sha256Json(identity).slice(0, 10)}`;
}

export function splitCanonicalId(canonicalId: string): { serverId: string; toolName: string } | null {
  const idx = canonicalId.indexOf("__");
  if (idx <= 0 || idx >= canonicalId.length - 2) return null;
  return {
    serverId: canonicalId.slice(0, idx),
    toolName: canonicalId.slice(idx + 2),
  };
}

export function toCodeIdentifier(
  raw: string,
  used?: Set<string>,
  prefixIfLeadingDigit = "s_",
): string {
  let clean = raw
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!clean) {
    clean = "unnamed";
  }
  if (/^[0-9]/.test(clean)) {
    clean = `${prefixIfLeadingDigit}${clean}`;
  }
  if (JS_RESERVED.has(clean)) {
    clean = `fn_${clean}`;
  }
  if (!used) return clean;
  let candidate = clean;
  let counter = 2;
  while (used.has(candidate)) {
    candidate = `${clean}_${counter}`;
    counter++;
  }
  used.add(candidate);
  return candidate;
}

export function canonicalJsonString(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonString(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(obj[k])}`).join(",")}}`;
}

export function sha256Json(value: unknown): string {
  return crypto.createHash("sha256").update(canonicalJsonString(value)).digest("hex");
}

export function estimateTokensFromBytes(byteLength: number): number {
  return Math.max(1, Math.ceil(byteLength / 4));
}

export function compactSummary(description: string | undefined, fallbackName: string, maxLen = 160): string {
  const clean = (description ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return `Tool ${fallbackName}`;
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}
