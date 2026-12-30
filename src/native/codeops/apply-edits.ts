import fs from "node:fs";
import path from "node:path";
import {
  computeWaterFillBudgets,
  sliceUtf8Safe,
} from "../../execution/payload-budget.ts";
import type { CodeopsToolResult } from "./batch-search.ts";
import {
  assertPathWithinBoundary,
  expandHome,
  readTextFileSafe,
  toPosixPath,
} from "./ignore-and-fs.ts";
import { runShellCommand, stripAnsi } from "./run-checks.ts";

export interface EditHunk {
  target: string;
  replacement: string;
  startLine?: number;
  endLine?: number;
  replaceAll?: boolean;
}

export interface FileEditEntry {
  path: string;
  hunks?: EditHunk[];
  create?: string;
  overwrite?: boolean;
}

export interface ApplyEditsInput {
  cwd?: string;
  edits: FileEditEntry[];
  dryRun?: boolean;
  bestEffort?: boolean;
  diff?: boolean;
  verify?: string;
  verifyTimeoutSec?: number;
  maxVerifyChars?: number;
}

const MAX_OUTPUT_BYTES = 8800;
const DRIFT_WINDOW_LINES = 50;

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function normalizePathKey(absPath: string): string {
  return process.platform === "win32" ? absPath.toLowerCase() : absPath;
}

function computeLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function lineRangeToOffsets(
  text: string,
  lineStarts: number[],
  startLine: number,
  endLine: number,
): { startOffset: number; endOffset: number } {
  const totalLines = lineStarts.length;
  const s = Math.max(1, Math.min(totalLines, startLine));
  const e = Math.max(s, Math.min(totalLines, endLine));
  const startOffset = lineStarts[s - 1];
  const endOffset = e < totalLines ? lineStarts[e] : text.length;
  return { startOffset, endOffset };
}

interface MatchSpan {
  start: number;
  end: number;
  line: number;
  replacement: string;
}

function findMatchesInWindow(
  text: string,
  target: string,
  lineStarts: number[],
  windowStart: number,
  windowEnd: number,
): Array<{ start: number; end: number; line: number }> {
  const matches: Array<{ start: number; end: number; line: number }> = [];
  if (target.length === 0) return matches;

  let pos = windowStart;
  while (pos <= windowEnd - target.length) {
    const idx = text.indexOf(target, pos);
    if (idx === -1 || idx + target.length > windowEnd) {
      break;
    }
    matches.push({
      start: idx,
      end: idx + target.length,
      line: offsetToLine(lineStarts, idx),
    });
    pos = idx + target.length;
  }
  return matches;
}

interface DiffOp {
  type: "equal" | "del" | "add";
  line: string;
}

function splitLinesForDiff(text: string): string[] {
  if (text.length === 0) return [];
  const norm = text.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function computeLineDiffOps(oldLines: string[], newLines: string[]): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "equal", line: oldLines[i] });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  if (midOld.length * midNew.length <= 250_000) {
    const m = midOld.length;
    const n = midNew.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: "equal", line: midOld[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "del", line: midOld[i] });
        i++;
      } else {
        ops.push({ type: "add", line: midNew[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: "del", line: midOld[i++] });
    }
    while (j < n) {
      ops.push({ type: "add", line: midNew[j++] });
    }
  } else {
    for (const line of midOld) ops.push({ type: "del", line });
    for (const line of midNew) ops.push({ type: "add", line });
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i++) {
    ops.push({ type: "equal", line: oldLines[i] });
  }
  return ops;
}

function buildUnifiedDiff(relPath: string, oldText: string, newText: string, contextLines = 2): string {
  const oldLines = splitLinesForDiff(oldText);
  const newLines = splitLinesForDiff(newText);
  const ops = computeLineDiffOps(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== "equal") changeIndices.push(i);
  }
  if (changeIndices.length === 0) {
    return `--- a/${relPath}\n+++ b/${relPath}\n(no changes)`;
  }

  // Group change ranges with +-contextLines
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    if (hunks.length > 0 && start <= hunks[hunks.length - 1].end + 1) {
      hunks[hunks.length - 1].end = Math.max(hunks[hunks.length - 1].end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  // Precompute 1-based line numbers before each op
  const oldLineBefore: number[] = new Array(ops.length + 1);
  const newLineBefore: number[] = new Array(ops.length + 1);
  let ol = 1;
  let nl = 1;
  for (let i = 0; i < ops.length; i++) {
    oldLineBefore[i] = ol;
    newLineBefore[i] = nl;
    if (ops[i].type === "equal") {
      ol++;
      nl++;
    } else if (ops[i].type === "del") {
      ol++;
    } else {
      nl++;
    }
  }
  oldLineBefore[ops.length] = ol;
  newLineBefore[ops.length] = nl;

  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  for (const h of hunks) {
    const oStart = oldLineBefore[h.start];
    const nStart = newLineBefore[h.start];
    let oCount = 0;
    let nCount = 0;
    const body: string[] = [];
    for (let i = h.start; i <= h.end; i++) {
      const op = ops[i];
      if (op.type === "equal") {
        oCount++;
        nCount++;
        body.push(` ${op.line}`);
      } else if (op.type === "del") {
        oCount++;
        body.push(`-${op.line}`);
      } else {
        nCount++;
        body.push(`+${op.line}`);
      }
    }
    out.push(`@@ -${oStart},${oCount} +${nStart},${nCount} @@`);
    out.push(...body);
  }
  return out.join("\n");
}

interface PlannedEdit {
  relPath: string;
  absPath: string;
  mode: "create" | "overwrite" | "edit";
  oldContent: string;
  newContent: string;
  hunksApplied: number;
  notes: string[];
}

interface FailedEdit {
  path: string;
  error: string;
}

export async function runApplyEdits(
  input: ApplyEditsInput,
  opts?: { signal?: AbortSignal },
): Promise<CodeopsToolResult> {
  if (!Array.isArray(input.edits) || input.edits.length === 0 || input.edits.length > 50) {
    return {
      text: "Error: 'edits' must be an array containing between 1 and 50 entries.",
      isError: true,
    };
  }

  const rootDir = input.cwd ? path.resolve(expandHome(input.cwd)) : process.cwd();
  try {
    const st = fs.statSync(rootDir);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${rootDir}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${rootDir}`, isError: true };
  }

  const bestEffort = input.bestEffort === true;
  const dryRun = input.dryRun === true;
  const wantDiff = input.diff === true;

  const seenPaths = new Set<string>();
  const planned: PlannedEdit[] = [];
  const failed: FailedEdit[] = [];

  for (const entry of input.edits) {
    const rawPath = entry?.path;
    if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) {
      failed.push({ path: String(rawPath ?? ""), error: "Entry path must be a non-empty string." });
      continue;
    }

    const hasCreate = entry.create !== undefined;
    const hasHunks = entry.hunks !== undefined;
    if ((hasCreate && hasHunks) || (!hasCreate && !hasHunks)) {
      failed.push({
        path: rawPath,
        error: "Entry must specify either 'create' or 'hunks', not both or neither.",
      });
      continue;
    }

    let resolved: string;
    try {
      resolved = assertPathWithinBoundary(rawPath, rootDir, {
        allowNonExistent: hasCreate,
      });
    } catch (err) {
      failed.push({ path: rawPath, error: (err as Error).message || String(err) });
      continue;
    }

    const pathKey = normalizePathKey(resolved);
    if (seenPaths.has(pathKey)) {
      failed.push({
        path: rawPath,
        error: `Duplicate edit entry for "${rawPath}". Combine all hunks for a file into a single entry.`,
      });
      continue;
    }
    seenPaths.add(pathKey);

    const relPath = toPosixPath(path.relative(rootDir, resolved)) || path.basename(resolved);

    if (hasCreate) {
      if (typeof entry.create !== "string") {
        failed.push({ path: rawPath, error: "'create' must be a string." });
        continue;
      }
      const exists = fs.existsSync(resolved);
      if (exists && entry.overwrite !== true) {
        failed.push({
          path: rawPath,
          error: `File already exists: "${relPath}". Set overwrite: true to replace it.`,
        });
        continue;
      }
      let oldContent = "";
      if (exists) {
        const readRes = readTextFileSafe(resolved);
        if (readRes.ok) oldContent = readRes.text;
      }
      planned.push({
        relPath,
        absPath: resolved,
        mode: exists ? "overwrite" : "create",
        oldContent,
        newContent: entry.create,
        hunksApplied: 0,
        notes: [],
      });
      continue;
    }

    // Hunks mode
    if (!Array.isArray(entry.hunks) || entry.hunks.length === 0) {
      failed.push({ path: rawPath, error: "'hunks' must be a non-empty array." });
      continue;
    }

    const readRes = readTextFileSafe(resolved);
    if (!readRes.ok) {
      failed.push({ path: rawPath, error: readRes.message });
      continue;
    }

    const usesCrlf = readRes.text.includes("\r\n");
    const normText = readRes.text.replace(/\r\n/g, "\n");
    const lineStarts = computeLineStarts(normText);
    const totalLines = lineStarts.length;

    const spans: MatchSpan[] = [];
    const notes: string[] = [];
    let fileError: string | null = null;

    for (let hIdx = 0; hIdx < entry.hunks.length; hIdx++) {
      const hunk = entry.hunks[hIdx];
      if (!hunk || typeof hunk.target !== "string" || hunk.target.length === 0) {
        fileError = `Hunk #${hIdx + 1}: 'target' must be a non-empty string.`;
        break;
      }
      if (typeof hunk.replacement !== "string") {
        fileError = `Hunk #${hIdx + 1}: 'replacement' must be a string.`;
        break;
      }

      const normTarget = hunk.target.replace(/\r\n/g, "\n");
      const normReplacement = hunk.replacement.replace(/\r\n/g, "\n");
      const hasBounds = hunk.startLine !== undefined || hunk.endLine !== undefined;

      if (hasBounds) {
        const sLine = Math.max(1, Math.min(totalLines, Math.floor(hunk.startLine ?? 1)));
        const eLine = Math.max(sLine, Math.min(totalLines, Math.floor(hunk.endLine ?? totalLines)));
        const { startOffset, endOffset } = lineRangeToOffsets(normText, lineStarts, sLine, eLine);
        const matches = findMatchesInWindow(normText, normTarget, lineStarts, startOffset, endOffset);

        if (matches.length === 1) {
          spans.push({ ...matches[0], replacement: normReplacement });
        } else if (matches.length > 1) {
          if (hunk.replaceAll === true) {
            for (const m of matches) {
              spans.push({ ...m, replacement: normReplacement });
            }
          } else {
            const lineList = matches.map((m) => m.line).join(", ");
            fileError = `Hunk #${hIdx + 1}: target matched ${matches.length} times in lines ${sLine}-${eLine} (lines: ${lineList}). Narrow startLine/endLine or set replaceAll: true.`;
            break;
          }
        } else {
          // Unique-block drift auto-recovery within +-50 lines
          const expStart = Math.max(1, sLine - DRIFT_WINDOW_LINES);
          const expEnd = Math.min(totalLines, eLine + DRIFT_WINDOW_LINES);
          const expWin = lineRangeToOffsets(normText, lineStarts, expStart, expEnd);
          const expMatches = findMatchesInWindow(
            normText,
            normTarget,
            lineStarts,
            expWin.startOffset,
            expWin.endOffset,
          );
          if (expMatches.length === 1) {
            const recovered = expMatches[0];
            const delta = recovered.line - sLine;
            const sign = delta >= 0 ? "+" : "";
            notes.push(
              `hunk #${hIdx + 1} drift auto-recovered at line ${recovered.line} (${sign}${delta} lines from startLine ${sLine})`,
            );
            spans.push({ ...recovered, replacement: normReplacement });
          } else if (expMatches.length > 1) {
            const lineList = expMatches.map((m) => m.line).join(", ");
            fileError = `Hunk #${hIdx + 1}: target not found in lines ${sLine}-${eLine}, and matched ${expMatches.length} times in +-50 drift window (lines: ${lineList}).`;
            break;
          } else {
            fileError = `Hunk #${hIdx + 1}: target not found in lines ${sLine}-${eLine} (or within +-50 line drift window).`;
            break;
          }
        }
      } else {
        const matches = findMatchesInWindow(normText, normTarget, lineStarts, 0, normText.length);
        if (matches.length === 0) {
          fileError = `Hunk #${hIdx + 1}: target not found in "${relPath}".`;
          break;
        }
        if (matches.length > 1) {
          if (hunk.replaceAll === true) {
            for (const m of matches) {
              spans.push({ ...m, replacement: normReplacement });
            }
          } else {
            const lineList = matches.map((m) => m.line).join(", ");
            fileError = `Hunk #${hIdx + 1}: target matched ${matches.length} times in "${relPath}" at lines ${lineList}. Specify startLine/endLine or set replaceAll: true.`;
            break;
          }
        } else {
          spans.push({ ...matches[0], replacement: normReplacement });
        }
      }
    }

    if (fileError) {
      failed.push({ path: rawPath, error: fileError });
      continue;
    }

    // Overlap detection
    spans.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < spans.length; i++) {
      if (spans[i].start < spans[i - 1].end) {
        fileError = `Overlapping hunks detected in "${relPath}" near line ${spans[i].line}.`;
        break;
      }
    }
    if (fileError) {
      failed.push({ path: rawPath, error: fileError });
      continue;
    }

    // Apply spans in memory
    let out = "";
    let cursor = 0;
    for (const sp of spans) {
      out += normText.slice(cursor, sp.start) + sp.replacement;
      cursor = sp.end;
    }
    out += normText.slice(cursor);

    const finalContent = usesCrlf ? out.replace(/\n/g, "\r\n") : out;
    planned.push({
      relPath,
      absPath: resolved,
      mode: "edit",
      oldContent: readRes.text,
      newContent: finalContent,
      hunksApplied: spans.length,
      notes,
    });
  }

  // Atomic check: if !bestEffort and ANY entry failed, write ZERO files
  if (!bestEffort && failed.length > 0) {
    const lines = [
      `Atomic edit aborted: ${failed.length} of ${input.edits.length} file(s) failed validation (0 files written).`,
      ...failed.map((f) => `- [FAIL] ${f.path}: ${f.error}`),
    ];
    const text = sliceUtf8Safe(lines.join("\n"), MAX_OUTPUT_BYTES);
    return {
      text,
      isError: true,
      structuredContent: {
        dryRun,
        bestEffort,
        written: [],
        failed,
      },
    };
  }

  // Write valid files unless dryRun
  const written: PlannedEdit[] = [];
  if (!dryRun) {
    for (const p of planned) {
      try {
        fs.mkdirSync(path.dirname(p.absPath), { recursive: true });
        fs.writeFileSync(p.absPath, p.newContent, "utf8");
        written.push(p);
      } catch (err) {
        failed.push({
          path: p.relPath,
          error: `Write failed: ${(err as Error).message || String(err)}`,
        });
      }
    }
  }

  // Run inline verify if applicable
  let verifyText = "";
  let verifyFailed = false;
  let verifyExitCode: number | null = null;
  if (
    !dryRun &&
    input.verify &&
    input.verify.trim().length > 0 &&
    written.length > 0 &&
    (bestEffort || failed.length === 0)
  ) {
    const timeoutMs = clamp(input.verifyTimeoutSec, 60, 1, 150) * 1000;
    const maxVerifyChars = clamp(input.maxVerifyChars, 4000, 300, 7500);
    const vRes = await runShellCommand(input.verify, {
      cwd: rootDir,
      timeoutMs,
      signal: opts?.signal,
    });
    verifyExitCode = vRes.exitCode;
    verifyFailed = vRes.timedOut || vRes.exitCode !== 0 || vRes.aborted;
    const cleanedOut = stripAnsi(vRes.combined).trim();
    const cappedOut = cleanedOut
      ? sliceUtf8Safe(cleanedOut, maxVerifyChars)
      : "(no output)";
    const statusLabel = vRes.timedOut
      ? `TIMEOUT (${vRes.durationMs}ms)`
      : vRes.exitCode === 0
        ? `PASS (exit 0, ${vRes.durationMs}ms)`
        : `FAIL (exit ${vRes.exitCode ?? "unknown"}, ${vRes.durationMs}ms)`;
    verifyText = `## Verify: ${statusLabel}\n${cappedOut}`;
  }

  // Build summary output
  const activeItems = dryRun ? planned : written;
  const header = dryRun
    ? `Dry-run validated ${activeItems.length} file(s)${failed.length > 0 ? `, ${failed.length} failed` : ""} (0 files written).`
    : `Applied edits to ${written.length} file(s)${failed.length > 0 ? `, ${failed.length} failed` : ""}.`;

  const summaryLines: string[] = [header];
  for (const item of activeItems) {
    const detail =
      item.mode === "edit"
        ? `${item.hunksApplied} replacement(s)`
        : item.mode === "overwrite"
          ? "overwritten"
          : "created";
    const noteStr = item.notes.length > 0 ? ` [${item.notes.join("; ")}]` : "";
    summaryLines.push(`- [OK] ${item.relPath} (${detail})${noteStr}`);
  }
  for (const f of failed) {
    summaryLines.push(`- [FAIL] ${f.path}: ${f.error}`);
  }

  const sections: string[] = [summaryLines.join("\n")];

  if (wantDiff && activeItems.length > 0) {
    const diffBlocks = activeItems.map((item) =>
      buildUnifiedDiff(item.relPath, item.oldContent, item.newContent, 2),
    );
    const overhead =
      Buffer.byteLength(sections[0], "utf8") +
      (verifyText ? Buffer.byteLength(verifyText, "utf8") + 4 : 0) +
      32;
    const diffBudget = Math.max(256, MAX_OUTPUT_BYTES - overhead);
    const diffSizes = diffBlocks.map((d) => Buffer.byteLength(d, "utf8"));
    const diffBudgets = computeWaterFillBudgets(diffSizes, diffBudget);
    const fittedDiffs = diffBlocks.map((d, i) => {
      if (diffSizes[i] <= diffBudgets[i]) return d;
      const suffix = "\n... [diff truncated]";
      const sb = Buffer.byteLength(suffix, "utf8");
      return diffBudgets[i] > sb
        ? sliceUtf8Safe(d, diffBudgets[i] - sb) + suffix
        : sliceUtf8Safe(suffix, diffBudgets[i]);
    });
    sections.push(fittedDiffs.join("\n\n"));
  }

  if (verifyText) {
    sections.push(verifyText);
  }

  const finalText = sliceUtf8Safe(sections.join("\n\n"), MAX_OUTPUT_BYTES);
  const isError = failed.length > 0 || verifyFailed;

  return {
    text: finalText,
    isError,
    structuredContent: {
      dryRun,
      bestEffort,
      written: activeItems.map((w) => ({
        path: w.relPath,
        mode: w.mode,
        hunksApplied: w.hunksApplied,
        notes: w.notes,
      })),
      failed,
      verifyExitCode,
      totalBytes: Buffer.byteLength(finalText, "utf8"),
    },
  };
}
