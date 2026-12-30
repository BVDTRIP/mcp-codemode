import fs from "node:fs";
import path from "node:path";
import {
  computeWaterFillBudgets,
  sliceUtf8Safe,
} from "../../execution/payload-budget.ts";
import {
  type SpillOptions,
  writePrivateSpillArtifact,
} from "../../execution/spill-manager.ts";
import {
  assertPathWithinBoundary,
  expandHome,
  readTextFileSafe,
  toPosixPath,
  type ReadTextFileSafeResult,
} from "./ignore-and-fs.ts";
import {
  extractOutline,
  formatOutlineText,
  type OutlineResult,
  type OutlineSymbol,
} from "./outliners.ts";

export interface QuickOutlineInput {
  cwd?: string;
  paths: string[];
  mode?: "outline" | "skeleton";
  maxChars?: number;
}

export interface ReadSlicesInput {
  cwd?: string;
  outlines?: string[];
  symbols?: string[];
  slices?: Array<{ path: string; ranges: Array<[number, number]> }>;
  lineRanges?: string[];
  maxChars?: number;
}

export interface ReadSlicesOptions {
  spillOptions?: SpillOptions;
  spillDir?: string;
  executionId?: string;
}

export interface ReadSlicesToolResult {
  text: string;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

function resolveBaseCwd(cwd?: string): { ok: true; dir: string } | { ok: false; error: string } {
  const dir = cwd ? path.resolve(expandHome(cwd)) : process.cwd();
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) {
      return { ok: false, error: `Error: cwd is not a directory: ${dir}` };
    }
    return { ok: true, dir };
  } catch {
    return { ok: false, error: `Error: cwd does not exist: ${dir}` };
  }
}

function toDisplayPath(resolvedPath: string, baseCwd: string): string {
  const rel = path.relative(baseCwd, resolvedPath);
  return toPosixPath(rel || path.basename(resolvedPath));
}

function applyBudgetAndSpill(
  sections: ReadonlyArray<{ text: string; isError: boolean; isSecurityError?: boolean }>,
  maxBytes: number,
  executionId: string,
  opts?: ReadSlicesOptions,
): ReadSlicesToolResult {
  const anySecurityError = sections.some((s) => s.isSecurityError);
  const allErrors = sections.length > 0 && sections.every((s) => s.isError);
  const isError = anySecurityError || allErrors;

  const separator = "\n\n";
  const rawText = sections.map((s) => s.text).join(separator);
  const rawBytes = Buffer.byteLength(rawText, "utf8");

  if (rawBytes <= maxBytes) {
    return {
      text: rawText,
      isError,
      structuredContent: {
        truncated: false,
        totalBytes: rawBytes,
        sectionCount: sections.length,
        errorCount: sections.filter((s) => s.isError).length,
      },
    };
  }

  const spillOpts: SpillOptions | undefined =
    opts?.spillOptions ?? (opts?.spillDir ? { spillDir: opts.spillDir } : undefined);
  const spill = writePrivateSpillArtifact(
    opts?.executionId ?? executionId,
    { text: rawText, sectionCount: sections.length },
    spillOpts,
  );
  const spillNotice = spill ? `\n\n[Full output saved: ${spill.spillPath}]` : "";

  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, sections.length - 1);
  const noticeBytes = Buffer.byteLength(spillNotice, "utf8");
  const contentBudget = Math.max(64, maxBytes - sepBytes - noticeBytes);

  const sizes = sections.map((s) => Buffer.byteLength(s.text, "utf8"));
  const budgets = computeWaterFillBudgets(sizes, contentBudget);

  const fitted = sections.map((sec, i) => {
    if (sizes[i] <= budgets[i]) return sec.text;
    const suffix = ` --- TRUNCATED (${sizes[i]}B) ---`;
    const suffixBytes = Buffer.byteLength(suffix, "utf8");
    return budgets[i] > suffixBytes
      ? sliceUtf8Safe(sec.text, budgets[i] - suffixBytes) + suffix
      : sliceUtf8Safe(suffix, budgets[i]);
  });

  const finalText = fitted.join(separator) + spillNotice;
  return {
    text: finalText,
    isError,
    structuredContent: {
      truncated: true,
      originalBytes: rawBytes,
      totalBytes: Buffer.byteLength(finalText, "utf8"),
      spillPath: spill?.spillPath,
      sectionCount: sections.length,
      errorCount: sections.filter((s) => s.isError).length,
    },
  };
}

export async function runQuickOutline(
  input: QuickOutlineInput,
  opts?: ReadSlicesOptions,
): Promise<ReadSlicesToolResult> {
  if (!Array.isArray(input.paths) || input.paths.length === 0 || input.paths.length > 40) {
    return {
      text: "Error: 'paths' must be an array containing between 1 and 40 file paths.",
      isError: true,
    };
  }

  const cwdRes = resolveBaseCwd(input.cwd);
  if (!cwdRes.ok) {
    return { text: cwdRes.error, isError: true };
  }
  const baseCwd = cwdRes.dir;
  const mode = input.mode ?? "outline";
  const maxBytes = clamp(input.maxChars, 8500, 500, 8800);

  const sections = await Promise.all(
    input.paths.map(async (rawPath) => {
      try {
        const resolved = assertPathWithinBoundary(rawPath, baseCwd);
        const displayPath = toDisplayPath(resolved, baseCwd);
        const read = readTextFileSafe(resolved);
        if (!read.ok) {
          return {
            text: `## Outline: ${displayPath}\nError: ${read.message}`,
            isError: true,
          };
        }
        const outline = extractOutline(displayPath, read.text, mode);
        return {
          text: formatOutlineText(outline, mode),
          isError: false,
        };
      } catch (err) {
        const msg = (err as Error).message || String(err);
        const isSecurityError = /boundary|escapes|symlink/i.test(msg);
        return {
          text: `## Outline: ${rawPath}\nError: ${msg}`,
          isError: true,
          isSecurityError,
        };
      }
    }),
  );

  return applyBudgetAndSpill(sections, maxBytes, "codeops-quick-outline", opts);
}

function formatNumberedRange(
  lines: readonly string[],
  startLine: number,
  endLine: number,
): string {
  if (lines.length === 0) return "(empty file)";
  const clampedStart = Math.min(Math.max(1, Math.floor(startLine)), lines.length);
  const clampedEnd = Math.min(Math.max(clampedStart, Math.floor(endLine)), lines.length);
  const out: string[] = [];
  for (let ln = clampedStart; ln <= clampedEnd; ln++) {
    out.push(`L${ln}: ${lines[ln - 1]}`);
  }
  return out.join("\n");
}

function parseLineRangeSpec(
  spec: string,
): { filePath: string; ranges: Array<[number, number]> } | { error: string } {
  const match = spec.trim().match(/^(.*):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/);
  if (!match) {
    return { error: `Invalid lineRange spec '${spec}'. Expected 'path:start-end,s2-e2'.` };
  }
  const filePath = match[1].trim();
  if (!filePath) {
    return { error: `Missing file path in lineRange spec '${spec}'.` };
  }
  const ranges: Array<[number, number]> = [];
  for (const part of match[2].split(",")) {
    const [sRaw, eRaw] = part.split("-");
    const s = Number.parseInt(sRaw, 10);
    const e = eRaw !== undefined ? Number.parseInt(eRaw, 10) : s;
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 1 || e < s) {
      return { error: `Invalid line range '${part}' in '${spec}'.` };
    }
    ranges.push([s, e]);
  }
  return { filePath, ranges };
}

function findMatchingSymbol(
  symbols: readonly OutlineSymbol[],
  requested: string,
): OutlineSymbol | undefined {
  if (requested.includes(".")) {
    const exactQual = symbols.find(
      (s) => s.parent && `${s.parent}.${s.name}` === requested,
    );
    if (exactQual) return exactQual;
  }
  const topLevel = symbols.find((s) => !s.parent && s.name === requested);
  if (topLevel) return topLevel;
  return symbols.find((s) => s.name === requested);
}

export async function runReadSlices(
  input: ReadSlicesInput,
  opts?: ReadSlicesOptions,
): Promise<ReadSlicesToolResult> {
  const outlines = input.outlines ?? [];
  const symbols = input.symbols ?? [];
  const slices = input.slices ?? [];
  const lineRanges = input.lineRanges ?? [];

  if (
    outlines.length === 0 &&
    symbols.length === 0 &&
    slices.length === 0 &&
    lineRanges.length === 0
  ) {
    return {
      text: "Error: at least one of 'outlines', 'symbols', 'slices', or 'lineRanges' must be provided.",
      isError: true,
    };
  }
  if (outlines.length > 40) {
    return { text: "Error: 'outlines' supports at most 40 files.", isError: true };
  }
  if (symbols.length > 30 || slices.length > 30 || lineRanges.length > 30) {
    return {
      text: "Error: 'symbols', 'slices', and 'lineRanges' each support at most 30 entries.",
      isError: true,
    };
  }

  const cwdRes = resolveBaseCwd(input.cwd);
  if (!cwdRes.ok) {
    return { text: cwdRes.error, isError: true };
  }
  const baseCwd = cwdRes.dir;
  const maxBytes = clamp(input.maxChars, 8500, 500, 8800);

  const fileCache = new Map<string, ReadTextFileSafeResult>();
  const outlineCache = new Map<string, OutlineResult>();

  function loadFile(rawPath: string): {
    ok: true;
    resolved: string;
    displayPath: string;
    read: Extract<ReadTextFileSafeResult, { ok: true }>;
  } | {
    ok: false;
    error: string;
    isSecurityError: boolean;
  } {
    let resolved: string;
    try {
      resolved = assertPathWithinBoundary(rawPath, baseCwd);
    } catch (err) {
      const msg = (err as Error).message || String(err);
      return { ok: false, error: msg, isSecurityError: /boundary|escapes|symlink/i.test(msg) };
    }
    const displayPath = toDisplayPath(resolved, baseCwd);
    let read = fileCache.get(resolved);
    if (!read) {
      read = readTextFileSafe(resolved);
      fileCache.set(resolved, read);
    }
    if (!read.ok) {
      return { ok: false, error: read.message, isSecurityError: false };
    }
    return { ok: true, resolved, displayPath, read };
  }

  function loadOutline(resolved: string, displayPath: string, text: string): OutlineResult {
    let cached = outlineCache.get(resolved);
    if (!cached) {
      cached = extractOutline(displayPath, text, "outline");
      outlineCache.set(resolved, cached);
    }
    return cached;
  }

  const sections: Array<{ text: string; isError: boolean; isSecurityError?: boolean }> = [];

  // 1. Outlines
  for (const p of outlines) {
    const loaded = loadFile(p);
    if (!loaded.ok) {
      sections.push({
        text: `## Outline: ${p}\nError: ${loaded.error}`,
        isError: true,
        isSecurityError: loaded.isSecurityError,
      });
      continue;
    }
    const outline = loadOutline(loaded.resolved, loaded.displayPath, loaded.read.text);
    sections.push({ text: formatOutlineText(outline, "outline"), isError: false });
  }

  // 2. Symbols ("path::sym1,Cls.m")
  for (const spec of symbols) {
    const sepIdx = spec.indexOf("::");
    if (sepIdx <= 0) {
      sections.push({
        text: `## Symbol: ${spec}\nError: invalid symbol spec. Expected 'path::sym1,Cls.m'.`,
        isError: true,
      });
      continue;
    }
    const rawPath = spec.slice(0, sepIdx).trim();
    const symNames = spec
      .slice(sepIdx + 2)
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    if (symNames.length === 0) {
      sections.push({
        text: `## Symbol: ${spec}\nError: no symbol names specified after '::'.`,
        isError: true,
      });
      continue;
    }

    const loaded = loadFile(rawPath);
    if (!loaded.ok) {
      sections.push({
        text: `## Symbol: ${spec}\nError: ${loaded.error}`,
        isError: true,
        isSecurityError: loaded.isSecurityError,
      });
      continue;
    }

    const outline = loadOutline(loaded.resolved, loaded.displayPath, loaded.read.text);
    for (const symName of symNames) {
      const sym = findMatchingSymbol(outline.symbols, symName);
      if (!sym) {
        sections.push({
          text: `## Symbol: ${loaded.displayPath}::${symName}\nError: symbol '${symName}' not found`,
          isError: true,
        });
        continue;
      }
      const body = formatNumberedRange(loaded.read.lines, sym.startLine, sym.endLine);
      sections.push({
        text: `## Symbol: ${loaded.displayPath}::${symName} (L${sym.startLine}-L${sym.endLine})\n${body}`,
        isError: false,
      });
    }
  }

  // 3. lineRanges ("path:10-25,40-55")
  for (const spec of lineRanges) {
    const parsed = parseLineRangeSpec(spec);
    if ("error" in parsed) {
      sections.push({
        text: `## Slice: ${spec}\nError: ${parsed.error}`,
        isError: true,
      });
      continue;
    }
    const loaded = loadFile(parsed.filePath);
    if (!loaded.ok) {
      sections.push({
        text: `## Slice: ${parsed.filePath}\nError: ${loaded.error}`,
        isError: true,
        isSecurityError: loaded.isSecurityError,
      });
      continue;
    }
    const blocks = parsed.ranges.map(
      ([start, end]) =>
        `## Slice: ${loaded.displayPath}:L${start}-L${end}\n${formatNumberedRange(loaded.read.lines, start, end)}`,
    );
    sections.push({ text: blocks.join("\n\n"), isError: false });
  }

  // 4. slices ({ path, ranges: [[start, end]] })
  for (const slice of slices) {
    const loaded = loadFile(slice.path);
    if (!loaded.ok) {
      sections.push({
        text: `## Slice: ${slice.path}\nError: ${loaded.error}`,
        isError: true,
        isSecurityError: loaded.isSecurityError,
      });
      continue;
    }
    if (!Array.isArray(slice.ranges) || slice.ranges.length === 0) {
      sections.push({
        text: `## Slice: ${loaded.displayPath}\nError: ranges array is empty`,
        isError: true,
      });
      continue;
    }
    const blocks = slice.ranges.map(
      ([start, end]) =>
        `## Slice: ${loaded.displayPath}:L${start}-L${end}\n${formatNumberedRange(loaded.read.lines, start, end)}`,
    );
    sections.push({ text: blocks.join("\n\n"), isError: false });
  }

  return applyBudgetAndSpill(sections, maxBytes, "codeops-read-slices", opts);
}
