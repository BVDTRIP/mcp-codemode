import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const BRIDGE_SECRET_FILENAME = ".codemode-bridge.secret";

export function getBridgeSecretPath(repoRoot: string): string {
  return path.join(repoRoot, BRIDGE_SECRET_FILENAME);
}

export function readBridgeSecret(repoRoot: string): string | null {
  const secretPath = getBridgeSecretPath(repoRoot);
  if (!fs.existsSync(secretPath)) return null;
  try {
    const raw = fs.readFileSync(secretPath, "utf-8").trim();
    return raw.length >= 32 ? raw : null;
  } catch {
    return null;
  }
}

export function writeBridgeSecret(repoRoot: string, token: string): string {
  const secretPath = getBridgeSecretPath(repoRoot);
  fs.writeFileSync(secretPath, `${token.trim()}\n`, { encoding: "utf-8", mode: 0o600 });
  try {
    fs.chmodSync(secretPath, 0o600);
  } catch {
    // Windows ACLs ignore POSIX mode bits; file remains gitignored and local-only.
  }
  return secretPath;
}

/**
 * Resolves a shared bridge bearer token for Cloud/Hybrid deployments so both
 * the remote Cloudflare Worker (BRIDGE_TOKEN secret) and the local Loopback RPC
 * Bridge authenticate with the exact same secret across restarts.
 * Local Mode remains ephemeral per-session unless explicitly configured.
 */
export function resolveOrCreateBridgeSecret(
  repoRoot: string,
  explicitToken?: string,
): { token: string; secretPath: string; created: boolean } {
  const secretPath = getBridgeSecretPath(repoRoot);
  const trimmedExplicit = explicitToken?.trim();
  if (trimmedExplicit && trimmedExplicit.length >= 32) {
    const existing = readBridgeSecret(repoRoot);
    if (existing !== trimmedExplicit) {
      writeBridgeSecret(repoRoot, trimmedExplicit);
      return { token: trimmedExplicit, secretPath, created: existing === null };
    }
    return { token: trimmedExplicit, secretPath, created: false };
  }

  const existing = readBridgeSecret(repoRoot);
  if (existing) {
    return { token: existing, secretPath, created: false };
  }

  const generated = crypto.randomBytes(32).toString("hex");
  writeBridgeSecret(repoRoot, generated);
  return { token: generated, secretPath, created: true };
}
