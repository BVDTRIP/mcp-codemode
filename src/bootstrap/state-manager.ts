import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SetupMode, SetupState, SetupStepRecord, StepStatus } from "./types.ts";

export const SETUP_STATE_FILENAME = ".codemode-setup-state.json";
export const BACKUP_DIRNAME = ".codemode-backups";

export function getStateFilePath(repoRoot: string): string {
  return path.join(repoRoot, SETUP_STATE_FILENAME);
}

export function loadSetupState(repoRoot: string): SetupState | null {
  const filePath = getStateFilePath(repoRoot);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as SetupState;
    if (parsed && parsed.schemaVersion === "1.0.0" && typeof parsed.steps === "object") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function createInitialSetupState(repoRoot: string, mode: SetupMode): SetupState {
  const now = new Date().toISOString();
  return {
    schemaVersion: "1.0.0",
    mode,
    repoRoot: path.resolve(repoRoot),
    startedAt: now,
    updatedAt: now,
    managedFiles: [],
    steps: {},
  };
}

export function saveSetupState(repoRoot: string, state: SetupState): void {
  const filePath = getStateFilePath(repoRoot);
  state.updatedAt = new Date().toISOString();
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", "utf-8");
  fs.renameSync(tmpPath, filePath);
}

export function recordStep(
  repoRoot: string,
  state: SetupState,
  stepId: string,
  status: StepStatus,
  detail?: { message?: string; error?: string },
): SetupStepRecord {
  const now = new Date().toISOString();
  const prev = state.steps[stepId];
  const next: SetupStepRecord = {
    id: stepId,
    status,
    startedAt: prev?.startedAt ?? now,
    ...(status === "completed" || status === "skipped" ? { completedAt: now } : {}),
    ...(detail?.message ? { message: detail.message } : {}),
    ...(detail?.error ? { error: detail.error } : {}),
  };
  state.steps[stepId] = next;
  saveSetupState(repoRoot, state);
  return next;
}

export function trackManagedFile(state: SetupState, relativePath: string): void {
  const normalized = relativePath.replace(/\\/g, "/");
  if (!state.managedFiles.includes(normalized)) {
    state.managedFiles.push(normalized);
  }
}

export function backupFileBeforeModify(
  repoRoot: string,
  targetPath: string,
): { backedUp: boolean; backupPath?: string; sha256?: string } {
  if (!fs.existsSync(targetPath)) {
    return { backedUp: false };
  }
  const content = fs.readFileSync(targetPath);
  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rel = path.relative(repoRoot, targetPath).replace(/[\\/:]/g, "_");
  const backupDir = path.join(repoRoot, BACKUP_DIRNAME);
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `${stamp}_${rel}.${sha256.slice(0, 8)}.bak`);
  fs.writeFileSync(backupPath, content);
  return { backedUp: true, backupPath, sha256 };
}

export function getFailedOrPendingSteps(state: SetupState, orderedStepIds: string[]): string[] {
  return orderedStepIds.filter((id) => {
    const rec = state.steps[id];
    return !rec || rec.status === "failed" || rec.status === "pending";
  });
}
