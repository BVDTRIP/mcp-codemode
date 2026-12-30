import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "../security/redactor.ts";
import { sliceUtf8Safe } from "./payload-budget.ts";

export const DEFAULT_SPILL_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SPILL_MAX_FILES = 40;
export const DEFAULT_SPILL_TTL_MS = 24 * 60 * 60 * 1000;

const SPILL_FILENAME_RE = /^spill-\d+-[A-Za-z0-9_.-]+\.json$/;

export interface SpillOptions {
  spillDir?: string;
  maxBytes?: number;
  maxFiles?: number;
  ttlMs?: number;
  nowMs?: number;
}

export interface SpillWriteResult {
  spillPath: string;
  originalBytes: number;
  writtenBytes: number;
  capped: boolean;
}

export function resolveDefaultSpillDir(): string {
  const envDir = process.env.CODEMODE_SPILL_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  return path.join(os.tmpdir(), "codemode-spill");
}

function ensureSafeSpillDir(spillDir: string): string | undefined {
  const resolved = path.resolve(spillDir);
  const parent = path.dirname(resolved);
  const expectedBase = path.basename(resolved);

  try {
    fs.mkdirSync(parent, { recursive: true });
    if (fs.existsSync(resolved)) {
      const lst = fs.lstatSync(resolved);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return undefined;
      }
    } else {
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(resolved, 0o700);
      } catch {
        // best-effort on POSIX
      }
    }
    const realParent = fs.realpathSync(parent);
    const realSpill = fs.realpathSync(resolved);
    if (
      path.dirname(realSpill).toLowerCase() !== realParent.toLowerCase() ||
      path.basename(realSpill).toLowerCase() !== expectedBase.toLowerCase()
    ) {
      return undefined;
    }
    return realSpill;
  } catch {
    return undefined;
  }
}

export function rotateSpillDirectory(
  spillDir: string,
  keepFileName: string,
  opts?: { nowMs?: number; maxFiles?: number; ttlMs?: number },
): number {
  const nowMs = opts?.nowMs ?? Date.now();
  const maxFiles = opts?.maxFiles ?? DEFAULT_SPILL_MAX_FILES;
  const ttlMs = opts?.ttlMs ?? DEFAULT_SPILL_TTL_MS;

  let removed = 0;
  let names: string[];
  try {
    names = fs.readdirSync(spillDir);
  } catch {
    return 0;
  }

  const entries: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!SPILL_FILENAME_RE.test(name)) continue;
    const fullPath = path.join(spillDir, name);
    try {
      const st = fs.lstatSync(fullPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (name !== keepFileName && ttlMs > 0 && nowMs - st.mtimeMs > ttlMs) {
        fs.unlinkSync(fullPath);
        removed++;
        continue;
      }
      entries.push({ name, fullPath, mtimeMs: st.mtimeMs });
    } catch {
      // ignore races
    }
  }

  if (maxFiles > 0 && entries.length > maxFiles) {
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let excess = entries.length - maxFiles;
    for (const entry of entries) {
      if (excess <= 0) break;
      if (entry.name === keepFileName) continue;
      try {
        fs.unlinkSync(entry.fullPath);
        removed++;
        excess--;
      } catch {
        // ignore races
      }
    }
  }

  return removed;
}

export function writePrivateSpillArtifact(
  executionId: string,
  payload: unknown,
  opts?: SpillOptions,
): SpillWriteResult | undefined {
  const spillDir = ensureSafeSpillDir(opts?.spillDir ?? resolveDefaultSpillDir());
  if (!spillDir) return undefined;

  const maxBytes = opts?.maxBytes ?? DEFAULT_SPILL_MAX_BYTES;
  const nowMs = opts?.nowMs ?? Date.now();
  const safeId = executionId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "exec";
  const fileName = `spill-${nowMs}-${safeId}.json`;
  const spillPath = path.join(spillDir, fileName);

  try {
    const redacted = redactSecrets(payload);
    const serialized = JSON.stringify(redacted, null, 2) ?? "null";
    const originalBytes = Buffer.byteLength(serialized, "utf8");

    let content = serialized;
    let capped = false;
    if (originalBytes > maxBytes) {
      capped = true;
      const notice = `\n... [spill capped at ${maxBytes} bytes; original ${originalBytes} bytes]\n`;
      const sliceBudget = Math.max(64, maxBytes - Buffer.byteLength(notice, "utf8"));
      content = sliceUtf8Safe(serialized, sliceBudget) + notice;
    }

    fs.writeFileSync(spillPath, content, { encoding: "utf-8", mode: 0o600 });
    rotateSpillDirectory(spillDir, fileName, {
      nowMs,
      maxFiles: opts?.maxFiles,
      ttlMs: opts?.ttlMs,
    });

    return {
      spillPath,
      originalBytes,
      writtenBytes: Buffer.byteLength(content, "utf8"),
      capped,
    };
  } catch {
    return undefined;
  }
}
