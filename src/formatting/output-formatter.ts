import type { ExecuteResponse, ExecutionPlan } from "../types.ts";
import type { LoopAdvisory } from "../governor/types.ts";

export type OutputFormat = "pretty" | "json";

const DEFAULT_MAX_DATA_CHARS = 12_000;
const DEFAULT_MAX_LINES = 160;
const ANSI_CSI_OSC_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const TOKEN_STYLE = {
  reset: "\x1b[0m",
  emphasis: "\x1b[1m",
  muted: "\x1b[2m",
  success: "\x1b[1;32m",
  error: "\x1b[1;31m",
  warning: "\x1b[1;33m",
  accent: "\x1b[36m",
} as const;

type ColorToken = Exclude<keyof typeof TOKEN_STYLE, "reset">;

export function resolveMcpOutputFormat(env: NodeJS.ProcessEnv = process.env): OutputFormat {
  const raw = env.CODEMODE_OUTPUT_FORMAT?.trim().toLowerCase();
  if (raw === "json") return "json";
  return "pretty";
}

export function resolveCliOutputFormat(opts?: {
  isTTY?: boolean;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}): OutputFormat {
  const args = opts?.args ?? [];
  if (args.includes("--json")) return "json";
  if (args.includes("--pretty")) return "pretty";
  const env = opts?.env ?? process.env;
  const envFmt = env.CODEMODE_CLI_FORMAT?.trim().toLowerCase();
  if (envFmt === "json") return "json";
  if (envFmt === "pretty") return "pretty";
  return "pretty";
}

export function stripAnsi(input: string): string {
  return input.replace(ANSI_CSI_OSC_RE, "");
}

function normalizeText(input: string): string {
  return stripAnsi(input).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function shortId(id: string): string {
  if (id.length <= 14) return id;
  return id.slice(0, 13);
}

function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function safeJsonStringify(value: unknown, space = 2): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(
    value,
    (_key, val: unknown) => {
      if (typeof val === "bigint") return val.toString();
      if (typeof val === "string") return normalizeText(val);
      if (val !== null && typeof val === "object") {
        if (seen.has(val)) return "[Circular]";
        seen.add(val);
      }
      return val;
    },
    space,
  ) ?? "null";
}

function stripEmptyNoise(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripEmptyNoise(item, seen));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (Array.isArray(v) && v.length === 0 && (k === "warnings" || k === "logs" || k === "assertions")) {
        continue;
      }
      out[k] = stripEmptyNoise(v, seen);
    }
    return out;
  }
  return value;
}

interface TruncateResult {
  text: string;
  truncated: boolean;
  omittedBytes: number;
  omittedLines: number;
}

function truncateText(input: string, maxChars: number, maxLines = DEFAULT_MAX_LINES): TruncateResult {
  const clean = normalizeText(input);
  const allLines = clean.split("\n");
  if (allLines.length <= maxLines && clean.length <= maxChars) {
    return { text: clean, truncated: false, omittedBytes: 0, omittedLines: 0 };
  }

  // Head + tail preservation (80% head, 20% tail) so trailing summaries/markers survive
  const headChars = Math.max(64, Math.floor(maxChars * 0.8));
  const tailChars = Math.max(32, maxChars - headChars);
  let head = clean.slice(0, headChars);
  const lastHeadNl = head.lastIndexOf("\n");
  if (lastHeadNl > headChars * 0.6) {
    head = head.slice(0, lastHeadNl);
  }
  let tail = clean.slice(Math.max(head.length, clean.length - tailChars));
  const firstTailNl = tail.indexOf("\n");
  if (firstTailNl >= 0 && firstTailNl < tailChars * 0.4) {
    tail = tail.slice(firstTailNl + 1);
  }

  // Respect maxLines budget across head + tail
  const headLines = head.split("\n");
  const tailLines = tail ? tail.split("\n") : [];
  const maxHeadLines = Math.max(1, Math.floor(maxLines * 0.8));
  const maxTailLines = Math.max(1, maxLines - maxHeadLines);
  const keptHead = headLines.slice(0, maxHeadLines).join("\n");
  const keptTail = tailLines.slice(-maxTailLines).join("\n");

  const keptLines = Math.min(allLines.length, Math.min(headLines.length, maxHeadLines) + Math.min(tailLines.length, maxTailLines));
  const omittedLines = Math.max(0, allLines.length - keptLines);
  const keptBytes = Buffer.byteLength(keptHead, "utf8") + Buffer.byteLength(keptTail, "utf8");
  const omittedBytes = Math.max(0, Buffer.byteLength(clean, "utf8") - keptBytes);
  const combined = keptTail
    ? `${keptHead}\n\n... (${omittedLines} lines / ${formatBytesCompact(omittedBytes)} omitted) ...\n\n${keptTail}`
    : keptHead;

  return { text: combined, truncated: true, omittedBytes, omittedLines };
}

function fencedBlock(content: string, lang: string, maxChars: number): { block: string; footer?: string } {
  const t = truncateText(content, maxChars);
  // Avoid breaking fence if content itself contains triple backticks
  const fence = t.text.includes("```") ? "````" : "```";
  const block = `${fence}${lang}\n${t.text}\n${fence}`;
  if (!t.truncated) return { block };
  const footer = `_… truncated: ${formatBytesCompact(t.omittedBytes)} / ${t.omittedLines} lines omitted_`;
  return { block, footer };
}

function formatDataSection(data: unknown, maxChars: number): string[] {
  const lines: string[] = [];

  if (typeof data === "string") {
    const clean = normalizeText(data);
    if (!clean.trim()) return [];
    const { block, footer } = fencedBlock(clean, "text", maxChars);
    lines.push("### Output", "", block);
    if (footer) lines.push(footer);
    return lines;
  }

  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    const entries = Object.entries(record).filter(([, v]) => v !== undefined);
    const multilineKeys: Array<[string, string]> = [];
    const remaining: Record<string, unknown> = {};

    for (const [k, v] of entries) {
      if (typeof v === "string" && (v.includes("\n") || v.includes("\r"))) {
        multilineKeys.push([k, normalizeText(v)]);
      } else {
        remaining[k] = v;
      }
    }

    if (multilineKeys.length > 0) {
      lines.push("### Output", "");
      const remKeys = Object.keys(remaining);
      if (remKeys.length > 0) {
        const inlineParts = remKeys.map((k) => {
          const val = remaining[k];
          const formatted =
            typeof val === "string" ? normalizeText(val) : safeJsonStringify(val, 0);
          return `- **${k}:** ${formatted}`;
        });
        lines.push(...inlineParts, "");
      }
      const budgetPerBlock = Math.max(400, Math.floor(maxChars / multilineKeys.length));
      for (const [k, text] of multilineKeys) {
        if (multilineKeys.length > 1 || remKeys.length > 0) {
          lines.push(`**${k}:**`);
        }
        const { block, footer } = fencedBlock(text, "text", budgetPerBlock);
        lines.push(block);
        if (footer) lines.push(footer);
        lines.push("");
      }
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      return lines;
    }
  }

  const cleaned = stripEmptyNoise(data);
  const prettyJson = safeJsonStringify(cleaned, 2);
  const { block, footer } = fencedBlock(prettyJson, "json", maxChars);
  lines.push("### Output", "", block);
  if (footer) lines.push(footer);
  return lines;
}

export function formatExecuteResultMarkdown(
  res: ExecuteResponse & {
    governor?: {
      advisory?: Pick<LoopAdvisory, "kind" | "message"> & Partial<LoopAdvisory>;
      projectFacts?: string;
      contextAdvisory?: string;
    };
  },
  opts?: { label?: string; maxChars?: number },
): string {
  const maxChars = opts?.maxChars ?? DEFAULT_MAX_DATA_CHARS;
  const sections: string[] = [];

  // 1. Primary header anchor (Hierarchy + Spatial Rhythm)
  const headerParts: string[] = [`**${res.status}**`];
  if (opts?.label && opts.label.trim()) {
    headerParts.push(normalizeText(opts.label.trim()));
  }
  headerParts.push(`\`${res.mode}\``, `\`${shortId(res.executionId)}\``, `${res.durationMs}ms`);
  if (res.invocationsCount > 0) {
    headerParts.push(`${res.invocationsCount} ${res.invocationsCount === 1 ? "call" : "calls"}`);
  }
  if (res.serversTouched && res.serversTouched.length > 0) {
    headerParts.push(res.serversTouched.join(", "));
  }
  if (typeof res.contextReductionPct === "number" && res.contextReductionPct > 0) {
    headerParts.push(`-${res.contextReductionPct.toFixed(0)}%`);
  }
  sections.push(headerParts.join(" · "));

  // 2. Priority Banner: Confirmation Required or Error immediately below header
  if (res.status === "PENDING_CONFIRMATION") {
    const confirmLines = ["### Confirmation Required", ""];
    if (res.error?.message) {
      confirmLines.push(normalizeText(res.error.message));
    }
    confirmLines.push(`- **Approve:** \`mcp-codemode approve ${res.executionId}\``);
    sections.push(confirmLines.join("\n"));
  } else if (res.error) {
    const errLines = [
      "### Error",
      "",
      `- **Code:** \`${normalizeText(res.error.code)}\``,
      `- **Message:** ${normalizeText(res.error.message)}`,
    ];
    if (res.error.details !== undefined) {
      const detailText =
        typeof res.error.details === "string"
          ? normalizeText(res.error.details)
          : safeJsonStringify(res.error.details, 2);
      const { block, footer } = fencedBlock(detailText, typeof res.error.details === "string" ? "text" : "json", Math.min(2000, maxChars));
      errLines.push("", block);
      if (footer) errLines.push(footer);
    }
    sections.push(errLines.join("\n"));
  }

  // 3. Primary Output / Data
  if (res.data !== undefined && res.data !== null) {
    const dataLines = formatDataSection(res.data, maxChars);
    if (dataLines.length > 0) {
      sections.push(dataLines.join("\n"));
    }
  } else if (res.data === null && res.status === "COMPLETED") {
    sections.push("### Output\n\n`null`");
  }

  // 4. Secondary metadata (only when non-empty — Absence Audit)
  if (res.logs && res.logs.length > 0) {
    const { block, footer } = fencedBlock(res.logs.map(normalizeText).join("\n"), "text", 2000);
    const logLines = ["### Logs", "", block];
    if (footer) logLines.push(footer);
    sections.push(logLines.join("\n"));
  }

  const notes: string[] = [];
  if (res.truncated) {
    const orig = typeof res.originalBytes === "number" ? ` (${formatBytesCompact(res.originalBytes)} original)` : "";
    notes.push(`- **Truncated:** payload bounded${orig}`);
  }
  if (res.spillPath) {
    notes.push(`- **Full output:** \`${normalizeText(res.spillPath)}\``);
  }
  if (res.savedSnippetId) {
    notes.push(`- **Saved snippet:** \`${res.savedSnippetId}\``);
  }
  if (res.cacheTtlWarning) {
    notes.push(`- **Cache TTL:** ${normalizeText(res.cacheTtlWarning)}`);
  }
  if (res.warnings && res.warnings.length > 0) {
    for (const w of res.warnings) {
      notes.push(`- **Warning:** ${normalizeText(w)}`);
    }
  }
  if (notes.length > 0) {
    sections.push(["### Notes", "", ...notes].join("\n"));
  }

  if (res.governor?.advisory?.message) {
    const kind = normalizeText(String(res.governor.advisory.kind ?? "notice"));
    sections.push(`> Governor (${kind}): ${normalizeText(res.governor.advisory.message)}`);
  }
  if (res.governor?.contextAdvisory) {
    sections.push(`> Governor (context): ${normalizeText(res.governor.contextAdvisory)}`);
  }
  if (res.governor?.projectFacts) {
    const factLines = normalizeText(res.governor.projectFacts)
      .split("\n")
      .map((line) => `> ${line}`);
    sections.push(["> Governor (facts):", ...factLines].join("\n"));
  }

  return stripAnsi(sections.join("\n\n"));
}

export function formatSearchResultMarkdown(result: Record<string, unknown>): string {
  const results = Array.isArray(result.results) ? (result.results as Array<Record<string, unknown>>) : [];
  const total = typeof result.totalIndexed === "number" ? result.totalIndexed : results.length;
  const header = `**SEARCH** · ${results.length} matches (${total} indexed)`;
  if (results.length === 0) {
    return `${header}\n\nNo matching capabilities found.`;
  }
  const rows = results.map((r) => {
    const id = String(r.canonicalId ?? r.toolName ?? "unknown");
    const call = r.codeCall ? ` (\`${String(r.codeCall)}\`)` : "";
    const status = r.enabledInActiveProfile === false ? " [cold]" : "";
    const summary = r.summary ? ` — ${normalizeText(String(r.summary))}` : "";
    return `- \`${id}\`${call}${status}${summary}`;
  });
  return stripAnsi([header, "", ...rows].join("\n"));
}

export function formatCapabilityDetailsMarkdown(
  payload: Record<string, unknown>,
  maxBytes?: number,
): string {
  const caps = Array.isArray(payload.capabilities)
    ? (payload.capabilities as Array<Record<string, unknown>>)
    : [];
  const header = `**CAPABILITY DETAILS** · ${caps.length} ${caps.length === 1 ? "tool" : "tools"}`;
  if (caps.length === 0) return `${header}\n\nNo capabilities returned.`;

  const blocks: string[] = [header];
  for (const cap of caps) {
    const id = String(cap.canonicalId ?? "unknown");
    const desc = cap.description ? normalizeText(String(cap.description)) : "";
    const lines = [`### \`${id}\``];
    if (desc) lines.push("", desc);
    if (typeof cap.typescriptSignature === "string" && cap.typescriptSignature.trim()) {
      lines.push("", "```ts", normalizeText(cap.typescriptSignature.trim()), "```");
    }
    if (cap.inputSchema && typeof cap.inputSchema === "object") {
      const schemaBudget = maxBytes ? Math.max(256, Math.min(3000, Math.floor(maxBytes / Math.max(1, caps.length) - 256))) : 3000;
      const { block, footer } = fencedBlock(safeJsonStringify(cap.inputSchema, 2), "json", schemaBudget);
      lines.push("", block);
      if (footer) lines.push(footer);
    }
    blocks.push(lines.join("\n"));
  }
  const rendered = stripAnsi(blocks.join("\n\n"));
  if (maxBytes && Buffer.byteLength(rendered, "utf8") > maxBytes) {
    const suffix = "\n\n_… truncated to max_bytes_";
    const limit = Math.max(64, maxBytes - Buffer.byteLength(suffix, "utf8"));
    let cut = rendered.slice(0, limit);
    while (Buffer.byteLength(cut, "utf8") > limit && cut.length > 0) {
      cut = cut.slice(0, Math.floor(cut.length * 0.9));
    }
    const fenceCount = (cut.match(/```/g) ?? []).length;
    if (fenceCount % 2 !== 0) {
      cut = cut.replace(/```[^\n]*\n[\s\S]*$/, "").trimEnd();
    }
    return `${cut}${suffix}`;
  }
  return rendered;
}

export function formatPlanResultMarkdown(plan: ExecutionPlan): string {
  const status = plan.valid ? "**PLAN VALID**" : "**PLAN INVALID**";
  const header = `${status} · \`${plan.mode}\` · \`${shortId(plan.planId)}\` · risk ${plan.riskScore} · ${plan.waves.length} ${plan.waves.length === 1 ? "wave" : "waves"}`;
  const sections: string[] = [header];

  if (plan.errors && plan.errors.length > 0) {
    sections.push(["### Errors", "", ...plan.errors.map((e) => `- ${normalizeText(e)}`)].join("\n"));
  }
  if (plan.requiresApproval) {
    sections.push("### Approval Required\n\nOne or more operations require operator confirmation.");
  }
  if (plan.waves.length > 0) {
    const waveLines = ["### Waves", ""];
    for (const wave of plan.waves) {
      const modeTag = wave.parallel ? "parallel" : "serial";
      const steps = wave.steps.map((s) => `\`${s.capabilityId}\` (${s.policyAction})`).join(", ");
      waveLines.push(`- **Wave ${wave.waveIndex}** (${modeTag}): ${steps}`);
    }
    sections.push(waveLines.join("\n"));
  }
  if (plan.warnings.length > 0) {
    sections.push(["### Warnings", "", ...plan.warnings.map((w) => `- ${normalizeText(w)}`)].join("\n"));
  }
  return stripAnsi(sections.join("\n\n"));
}

export function formatExecutionStatusMarkdown(status: Record<string, unknown>): string {
  const sections: string[] = [];
  if (status.execution && typeof status.execution === "object") {
    const exec = status.execution as Record<string, unknown>;
    sections.push(
      `**STATUS** · **${String(exec.status ?? "UNKNOWN")}** · \`${String(exec.executionId ?? "")}\` · ${String(exec.durationMs ?? 0)}ms`,
    );
    const { block, footer } = fencedBlock(safeJsonStringify(stripEmptyNoise(exec), 2), "json", 4000);
    sections.push(footer ? `${block}\n${footer}` : block);
  }
  if (Array.isArray(status.recent)) {
    const recent = status.recent as Array<Record<string, unknown>>;
    const lines = [`**RECENT EXECUTIONS** · ${recent.length}`];
    if (recent.length > 0) {
      lines.push("");
      for (const r of recent) {
        lines.push(
          `- **${String(r.status ?? "?")}** · \`${String(r.executionId ?? "")}\` · \`${String(r.mode ?? "")}\` · ${String(r.durationMs ?? 0)}ms · ${normalizeText(String(r.targetSummary ?? ""))}`,
        );
      }
    }
    sections.push(lines.join("\n"));
  }
  if (status.governor && typeof status.governor === "object") {
    const gov = status.governor as Record<string, unknown>;
    const env =
      gov.envelope && typeof gov.envelope === "object"
        ? (gov.envelope as Record<string, unknown>)
        : undefined;
    const p90 = env && env.p90 !== null && env.p90 !== undefined ? String(env.p90) : "n/a";
    const threshold =
      env && env.effectiveThreshold !== undefined ? String(env.effectiveThreshold) : "?";
    const prunedCount = Array.isArray(gov.prunedServers) ? gov.prunedServers.length : 0;
    const proposalsCount = Array.isArray(gov.pruneProposals) ? gov.pruneProposals.length : 0;
    const factsCount = typeof gov.activeFacts === "number" ? gov.activeFacts : 0;
    const mode = typeof gov.mode === "string" ? ` · mode=${normalizeText(gov.mode)}` : "";
    const accounting = gov.accounting as { netSavedTokens?: unknown } | undefined;
    const netTokens = typeof accounting?.netSavedTokens === "number"
      ? ` · estimated net tokens=${accounting.netSavedTokens}`
      : "";
    sections.push(
      `**GOVERNOR** · ${gov.enabled ? "enabled" : "disabled"}${mode} · p90=${p90} (threshold=${threshold}) · facts=${factsCount} · pruned=${prunedCount} · proposals=${proposalsCount}${netTokens}`,
    );
  }
  if (sections.length === 0) {
    const { block } = fencedBlock(safeJsonStringify(stripEmptyNoise(status), 2), "json", 4000);
    return stripAnsi(`**EXECUTION STATUS**\n\n${block}`);
  }
  return stripAnsi(sections.join("\n\n"));
}

// --- Astryx-aligned CLI Formatter (Record / Section / List / Text) ---

function paint(text: string, token: ColorToken, useColor: boolean): string {
  if (!useColor) return text;
  return `${TOKEN_STYLE[token]}${text}${TOKEN_STYLE.reset}`;
}

function statusToken(status: string): ColorToken {
  switch (status) {
    case "COMPLETED":
    case "OK":
      return "success";
    case "FAILED":
    case "DENIED":
      return "error";
    case "PENDING_CONFIRMATION":
      return "warning";
    default:
      return "accent";
  }
}

function formatRecordLines(entries: Array<[string, string]>, useColor: boolean): string {
  const maxKey = entries.reduce((acc, [k]) => Math.max(acc, k.length), 0);
  return entries
    .map(([k, v]) => `${paint(`${k}:`.padEnd(maxKey + 2), "muted", useColor)}${v}`)
    .join("\n");
}

function isExecuteResponseLike(payload: unknown): payload is ExecuteResponse {
  return (
    payload !== null &&
    typeof payload === "object" &&
    typeof (payload as Record<string, unknown>).executionId === "string" &&
    typeof (payload as Record<string, unknown>).status === "string" &&
    typeof (payload as Record<string, unknown>).mode === "string"
  );
}

export function formatCliOutput(
  payload: unknown,
  opts?: { isTTY?: boolean; noColor?: boolean; format?: OutputFormat; title?: string },
): string {
  const format = opts?.format ?? (opts?.isTTY ? "pretty" : "json");
  if (format === "json") {
    return safeJsonStringify(payload, 2);
  }

  const useColor = Boolean(opts?.isTTY) && !opts?.noColor;

  if (isExecuteResponseLike(payload)) {
    const blocks: string[] = [];
    const badge = paint(payload.status, statusToken(payload.status), useColor);
    const meta = paint(
      `${payload.mode}  ${shortId(payload.executionId)}  ${payload.durationMs}ms`,
      "muted",
      useColor,
    );
    blocks.push(`${badge}  ${meta}`);

    const rec: Array<[string, string]> = [];
    if (payload.serversTouched?.length) {
      rec.push(["servers", payload.serversTouched.join(", ")]);
    }
    if (payload.invocationsCount > 0) {
      rec.push(["calls", String(payload.invocationsCount)]);
    }
    if (payload.spillPath) {
      rec.push(["spill", normalizeText(payload.spillPath)]);
    }
    if (rec.length > 0) {
      blocks.push(formatRecordLines(rec, useColor));
    }

    if (payload.status === "PENDING_CONFIRMATION") {
      blocks.push(
        `${paint("Confirmation Required", "warning", useColor)}\n${formatRecordLines([["approve", `mcp-codemode approve ${payload.executionId}`]], useColor)}`,
      );
    } else if (payload.error) {
      blocks.push(
        `${paint("Error", "error", useColor)}\n${formatRecordLines(
          [
            ["code", normalizeText(payload.error.code)],
            ["message", normalizeText(payload.error.message)],
          ],
          useColor,
        )}`,
      );
    }

    if (payload.data !== undefined && payload.data !== null) {
      const body =
        typeof payload.data === "string"
          ? normalizeText(payload.data)
          : safeJsonStringify(stripEmptyNoise(payload.data), 2);
      const t = truncateText(body, DEFAULT_MAX_DATA_CHARS);
      const footer = t.truncated
        ? `\n${paint(`... truncated: ${formatBytesCompact(t.omittedBytes)} / ${t.omittedLines} lines omitted`, "muted", useColor)}`
        : "";
      blocks.push(`${paint("Output", "emphasis", useColor)}\n${t.text}${footer}`);
    }

    return blocks.join("\n\n");
  }

  // Generic Record/Section rendering for other CLI payloads
  const blocks: string[] = [];
  if (opts?.title) {
    blocks.push(paint(opts.title, "emphasis", useColor));
  }
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const entries = Object.entries(payload as Record<string, unknown>);
    const scalarPairs: Array<[string, string]> = [];
    const complexBlocks: string[] = [];
    for (const [k, v] of entries) {
      if (v === undefined) continue;
      if (typeof v === "string" && !v.includes("\n")) {
        scalarPairs.push([k, normalizeText(v)]);
      } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
        scalarPairs.push([k, String(v)]);
      } else {
        const text = typeof v === "string" ? normalizeText(v) : safeJsonStringify(stripEmptyNoise(v), 2);
        const t = truncateText(text, DEFAULT_MAX_DATA_CHARS);
        complexBlocks.push(`${paint(k, "accent", useColor)}\n${t.text}`);
      }
    }
    if (scalarPairs.length > 0) {
      blocks.push(formatRecordLines(scalarPairs, useColor));
    }
    blocks.push(...complexBlocks);
    return blocks.join("\n\n");
  }

  const fallback = typeof payload === "string" ? normalizeText(payload) : safeJsonStringify(payload, 2);
  blocks.push(fallback);
  return blocks.join("\n\n");
}
