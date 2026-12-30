import { spawn } from "node:child_process";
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
import type { CodeopsToolResult } from "./batch-search.ts";
import { expandHome } from "./ignore-and-fs.ts";

export interface CheckCommand {
  name?: string;
  command: string;
  cwd?: string;
  timeoutSec?: number;
}

export interface RunChecksInput {
  cwd?: string;
  commands: CheckCommand[];
  concurrency?: number;
  timeoutSec?: number;
  outputMode?: "compact" | "full";
  failFast?: boolean;
  maxChars?: number;
}

export interface RunChecksOptions {
  spillOptions?: SpillOptions;
  spillDir?: string;
  executionId?: string;
  signal?: AbortSignal;
}

export interface ShellCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  combined: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
}

const SHARED_BUDGET_MS = 150_000;
const MAX_CAPTURE_BYTES = 512 * 1024;

// ANSI CSI, OSC, and 2-byte escape sequences
const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

const IMPORTANT_LINE_RE =
  /(?:^|\b)(?:error|fail(?:ed|ure)?|fatal|exception|panic|assert(?:ion)?|expected|actual|received|traceback|warning|summary|ts\d{4}|enoent|eexist|syntaxerror|typeerror|referenceerror)/i;
const FILE_LOC_RE = /(?:\.[a-z0-9]{1,6}:\d+(?::\d+)?|\(\S+:\d+:\d+\))/i;
const DIFF_LINE_RE = /^\s*(?:[+-]\s|>\s|\|\s|expected:|actual:|received:)/i;
const NOISY_STACK_FRAME_RE =
  /^\s*at\s+(?:.*(?:node:internal\/|internal\/|node_modules\/)|Object\.<anonymous>|Module\._compile|processTicksAndRejections)/;

export function compactFailureOutput(text: string, maxBytes: number): string {
  const budget = Math.max(64, Math.floor(maxBytes));
  const cleaned = stripAnsi(text).trim();
  if (!cleaned) return "(no output)";

  const rawLines = cleaned.split("\n");
  const filtered: string[] = [];
  let consecutiveBlanks = 0;
  let skippedFrames = 0;

  const flushSkippedFrames = () => {
    if (skippedFrames > 0) {
      filtered.push(`    ... (${skippedFrames} internal/node_modules stack frame${skippedFrames === 1 ? "" : "s"} omitted)`);
      skippedFrames = 0;
    }
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      consecutiveBlanks++;
      if (consecutiveBlanks <= 1 && filtered.length > 0) {
        flushSkippedFrames();
        filtered.push("");
      }
      continue;
    }
    consecutiveBlanks = 0;

    if (NOISY_STACK_FRAME_RE.test(line)) {
      skippedFrames++;
      continue;
    }
    flushSkippedFrames();
    filtered.push(line);
  }
  flushSkippedFrames();

  const joined = filtered.join("\n").trim();
  if (Buffer.byteLength(joined, "utf8") <= budget) {
    return joined;
  }

  // Prioritize important lines (headers, diagnostics, diffs) plus tail summary lines
  const lines = joined.split("\n");
  const tailCount = Math.min(8, lines.length);
  const tailStart = Math.max(0, lines.length - tailCount);
  const prioritized: string[] = [];
  const includedIdx = new Set<number>();

  // Always include first 6 lines
  for (let i = 0; i < Math.min(6, lines.length); i++) {
    prioritized.push(lines[i]);
    includedIdx.add(i);
  }
  // Important middle lines
  for (let i = 6; i < tailStart; i++) {
    const ln = lines[i];
    if (IMPORTANT_LINE_RE.test(ln) || FILE_LOC_RE.test(ln) || DIFF_LINE_RE.test(ln)) {
      prioritized.push(ln);
      includedIdx.add(i);
    }
  }
  // Tail summary lines
  if (tailStart > 6 && !includedIdx.has(tailStart - 1)) {
    prioritized.push("... [omitted middle lines] ...");
  }
  for (let i = tailStart; i < lines.length; i++) {
    if (!includedIdx.has(i)) {
      prioritized.push(lines[i]);
    }
  }

  const candidate = prioritized.join("\n");
  if (Buffer.byteLength(candidate, "utf8") <= budget) {
    return candidate;
  }

  // Final byte-safe head + tail slice
  const marker = "\n... [output truncated] ...\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (budget <= markerBytes + 32) {
    return sliceUtf8Safe(candidate, budget);
  }
  const avail = budget - markerBytes;
  const headBudget = Math.floor(avail * 0.65);
  const tailBudget = avail - headBudget;

  const head = sliceUtf8Safe(candidate, headBudget);
  const tailBuf = Buffer.from(candidate, "utf8");
  const tailSliceStart = Math.max(0, tailBuf.length - tailBudget);
  // Advance past UTF-8 continuation bytes
  let pos = tailSliceStart;
  while (pos < tailBuf.length && (tailBuf[pos] & 0xc0) === 0x80) {
    pos++;
  }
  const tail = tailBuf.subarray(pos).toString("utf8");
  return `${head}${marker}${tail}`;
}

export function killProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already exited
        }
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
}

export function runShellCommand(
  command: string,
  opts: {
    cwd: string;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<ShellCommandResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CI: process.env.CI === "" ? "" : "1",
    };

    const child = spawn(command, {
      shell: true,
      cwd: opts.cwd,
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const combinedChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let combinedBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const pushChunk = (
      chunks: Buffer[],
      currentBytes: number,
      chunk: Buffer,
    ): number => {
      if (currentBytes >= MAX_CAPTURE_BYTES) return currentBytes;
      const remain = MAX_CAPTURE_BYTES - currentBytes;
      const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
      chunks.push(slice);
      return currentBytes + slice.length;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes = pushChunk(stdoutChunks, stdoutBytes, chunk);
      combinedBytes = pushChunk(combinedChunks, combinedBytes, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes = pushChunk(stderrChunks, stderrBytes, chunk);
      combinedBytes = pushChunk(combinedChunks, combinedBytes, chunk);
    });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        combined: Buffer.concat(combinedChunks).toString("utf8"),
        durationMs: Date.now() - startedAt,
        timedOut,
        aborted,
      });
    };

    const onAbort = () => {
      aborted = true;
      if (child.pid) killProcessTree(child.pid);
    };

    if (opts.signal?.aborted) {
      onAbort();
    } else {
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killProcessTree(child.pid);
    }, Math.max(1, opts.timeoutMs));

    child.on("error", (err) => {
      const errBuf = Buffer.from(`Spawn error: ${err.message}\n`, "utf8");
      stderrBytes = pushChunk(stderrChunks, stderrBytes, errBuf);
      combinedBytes = pushChunk(combinedChunks, combinedBytes, errBuf);
      finish(1, null);
    });

    child.on("close", (code, sig) => {
      finish(code, sig);
    });
  });
}

interface SingleCheckOutcome {
  index: number;
  name: string;
  status: "pass" | "fail" | "timeout" | "skipped";
  exitCode: number | null;
  durationMs: number;
  text: string;
}

export async function runChecks(
  input: RunChecksInput,
  opts?: RunChecksOptions,
): Promise<CodeopsToolResult> {
  if (!Array.isArray(input.commands) || input.commands.length === 0 || input.commands.length > 12) {
    return {
      text: "Error: 'commands' must be an array containing between 1 and 12 commands.",
      isError: true,
    };
  }

  const baseCwd = input.cwd ? path.resolve(expandHome(input.cwd)) : process.cwd();
  try {
    const st = fs.statSync(baseCwd);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }

  const concurrency = clamp(input.concurrency, 4, 1, 8);
  const defaultTimeoutSec = clamp(input.timeoutSec, 60, 1, 150);
  const outputMode = input.outputMode === "full" ? "full" : "compact";
  const failFast = input.failFast === true;
  const maxBytes = clamp(input.maxChars, 8000, 500, 8800);

  const deadlineMs = Date.now() + SHARED_BUDGET_MS;
  const outcomes = new Array<SingleCheckOutcome>(input.commands.length);
  let nextIdx = 0;
  let failFastTriggered = false;

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= input.commands.length) return;

      const cmd = input.commands[idx];
      const name = (cmd.name && cmd.name.trim()) || `cmd-${idx + 1}`;

      if (!cmd.command || typeof cmd.command !== "string" || !cmd.command.trim()) {
        outcomes[idx] = {
          index: idx,
          name,
          status: "fail",
          exitCode: 1,
          durationMs: 0,
          text: `FAIL [${name}] (exit 1, 0ms)\nError: command must be a non-empty string.`,
        };
        if (failFast) failFastTriggered = true;
        continue;
      }

      const remainingMs = deadlineMs - Date.now();
      if (failFastTriggered || opts?.signal?.aborted || remainingMs <= 0) {
        outcomes[idx] = {
          index: idx,
          name,
          status: "skipped",
          exitCode: null,
          durationMs: 0,
          text: `SKIPPED [${name}] (not run)`,
        };
        continue;
      }

      const cmdCwd = cmd.cwd
        ? path.isAbsolute(expandHome(cmd.cwd))
          ? path.resolve(expandHome(cmd.cwd))
          : path.resolve(baseCwd, expandHome(cmd.cwd))
        : baseCwd;

      if (!fs.existsSync(cmdCwd) || !fs.statSync(cmdCwd).isDirectory()) {
        outcomes[idx] = {
          index: idx,
          name,
          status: "fail",
          exitCode: 1,
          durationMs: 0,
          text: `FAIL [${name}] (exit 1, 0ms)\nError: cwd does not exist or is not a directory: ${cmdCwd}`,
        };
        if (failFast) failFastTriggered = true;
        continue;
      }

      const perCmdTimeoutMs = clamp(cmd.timeoutSec, defaultTimeoutSec, 1, 150) * 1000;
      const effectiveTimeoutMs = Math.min(perCmdTimeoutMs, remainingMs);

      const res = await runShellCommand(cmd.command, {
        cwd: cmdCwd,
        timeoutMs: effectiveTimeoutMs,
        signal: opts?.signal,
      });

      if (res.timedOut) {
        const body = compactFailureOutput(res.combined, 3500);
        outcomes[idx] = {
          index: idx,
          name,
          status: "timeout",
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          text: `TIMEOUT [${name}] (${res.durationMs}ms)\n${body}`,
        };
        if (failFast) failFastTriggered = true;
      } else if (res.exitCode === 0 && !res.aborted) {
        if (outputMode === "full") {
          const out = stripAnsi(res.combined).trim();
          outcomes[idx] = {
            index: idx,
            name,
            status: "pass",
            exitCode: 0,
            durationMs: res.durationMs,
            text: out
              ? `PASS [${name}] (${res.durationMs}ms)\n${out}`
              : `PASS [${name}] (${res.durationMs}ms)`,
          };
        } else {
          outcomes[idx] = {
            index: idx,
            name,
            status: "pass",
            exitCode: 0,
            durationMs: res.durationMs,
            text: `PASS [${name}] (${res.durationMs}ms)`,
          };
        }
      } else {
        const codeLabel = res.exitCode ?? (res.signal ? `signal ${res.signal}` : "unknown");
        const body = compactFailureOutput(res.combined, 3500);
        outcomes[idx] = {
          index: idx,
          name,
          status: "fail",
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          text: `FAIL [${name}] (exit ${codeLabel}, ${res.durationMs}ms)\n${body}`,
        };
        if (failFast) failFastTriggered = true;
      }
    }
  };

  const workerCount = Math.min(concurrency, input.commands.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const anyFailed = outcomes.some((o) => o.status === "fail" || o.status === "timeout");
  const passedCount = outcomes.filter((o) => o.status === "pass").length;
  const failedCount = outcomes.filter((o) => o.status === "fail").length;
  const timedOutCount = outcomes.filter((o) => o.status === "timeout").length;
  const skippedCount = outcomes.filter((o) => o.status === "skipped").length;

  const separator = "\n\n";
  const rawText = outcomes.map((o) => o.text).join(separator);
  const rawBytes = Buffer.byteLength(rawText, "utf8");

  const structuredSummary = {
    passed: passedCount,
    failed: failedCount,
    timedOut: timedOutCount,
    skipped: skippedCount,
    total: outcomes.length,
    results: outcomes.map((o) => ({
      name: o.name,
      status: o.status,
      exitCode: o.exitCode,
      durationMs: o.durationMs,
    })),
  };

  if (rawBytes <= maxBytes) {
    return {
      text: rawText,
      isError: anyFailed,
      structuredContent: {
        ...structuredSummary,
        truncated: false,
        totalBytes: rawBytes,
      },
    };
  }

  const spillOpts: SpillOptions | undefined =
    opts?.spillOptions ?? (opts?.spillDir ? { spillDir: opts.spillDir } : undefined);
  const spill = writePrivateSpillArtifact(
    opts?.executionId ?? "codeops-run-checks",
    { text: rawText, summary: structuredSummary },
    spillOpts,
  );
  const spillNotice = spill ? `\n\n[Full output saved: ${spill.spillPath}]` : "";

  const sepBytes = Buffer.byteLength(separator, "utf8") * Math.max(0, outcomes.length - 1);
  const noticeBytes = Buffer.byteLength(spillNotice, "utf8");
  const contentBudget = Math.max(64, maxBytes - sepBytes - noticeBytes);

  const sizes = outcomes.map((o) => Buffer.byteLength(o.text, "utf8"));
  const budgets = computeWaterFillBudgets(sizes, contentBudget);

  const fitted = outcomes.map((o, i) => {
    if (sizes[i] <= budgets[i]) return o.text;
    const suffix = ` --- TRUNCATED (${sizes[i]}B) ---`;
    const suffixBytes = Buffer.byteLength(suffix, "utf8");
    return budgets[i] > suffixBytes
      ? sliceUtf8Safe(o.text, budgets[i] - suffixBytes) + suffix
      : sliceUtf8Safe(suffix, budgets[i]);
  });

  const finalText = sliceUtf8Safe(fitted.join(separator) + spillNotice, maxBytes);

  return {
    text: finalText,
    isError: anyFailed,
    structuredContent: {
      ...structuredSummary,
      truncated: true,
      originalBytes: rawBytes,
      totalBytes: Buffer.byteLength(finalText, "utf8"),
      spillPath: spill?.spillPath,
    },
  };
}
