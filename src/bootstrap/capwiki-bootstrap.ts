import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { CapWikiBootstrapStatus } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface PythonProbeOutput {
  ok: boolean;
  stdout?: string;
  stderr?: string;
}

export type PythonCommandProbe = (cmd: string, args: string[]) => PythonProbeOutput;

export interface PythonDetectionResult {
  available: boolean;
  command?: string;
  version?: string;
  hasUv: boolean;
}

export interface BootstrapCapWikiOptions {
  repoRoot: string;
  skipInstall?: boolean;
  dryRun?: boolean;
  force?: boolean;
  pythonProbe?: PythonCommandProbe;
  platform?: NodeJS.Platform;
}

export interface CapWikiBackendInspection {
  backend: "python-10-tools" | "native-4-tools";
  venvReady: boolean;
  vaultReady: boolean;
  venvDir: string;
  venvPython: string;
  vaultRoot: string;
  pythonAvailable: boolean;
  pythonVersion?: string;
  smokeCheckPassed: boolean;
}

const VENV_DIR_NAME = ".venv-capwiki";
const MIN_PYTHON_MAJOR = 3;
const MIN_PYTHON_MINOR = 12;

function defaultSyncProbe(cmd: string, args: string[]): PythonProbeOutput {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: "utf-8",
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: stdout ?? "", stderr: "" };
  } catch (err: unknown) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      ok: false,
      stdout: e.stdout ? String(e.stdout) : "",
      stderr: e.stderr ? String(e.stderr) : "",
    };
  }
}

function parsePythonVersion(text: string): { major: number; minor: number; version: string } | null {
  const match = /Python\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(text);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] ? `.${match[3]}` : "";
  return { major, minor, version: `${major}.${minor}${patch}` };
}

function isPython312OrNewer(major: number, minor: number): boolean {
  return major > MIN_PYTHON_MAJOR || (major === MIN_PYTHON_MAJOR && minor >= MIN_PYTHON_MINOR);
}

/**
 * Detect a Python >= 3.12 interpreter and whether `uv` is available on PATH.
 * Accepts an injectable `probe` for deterministic unit testing.
 */
export function detectPython312(
  probe: PythonCommandProbe = defaultSyncProbe,
  platform: NodeJS.Platform = process.platform,
): PythonDetectionResult {
  const uvRes = probe("uv", ["--version"]);
  const hasUv = Boolean(uvRes.ok);

  const candidates: Array<{ cmd: string; versionArgs: string[]; resolveArgs?: string[] }> =
    platform === "win32"
      ? [
          { cmd: "python", versionArgs: ["--version"] },
          { cmd: "python3", versionArgs: ["--version"] },
          {
            cmd: "py",
            versionArgs: ["-3", "--version"],
            resolveArgs: ["-3", "-c", "import sys; print(sys.executable)"],
          },
        ]
      : [
          { cmd: "python3.14", versionArgs: ["--version"] },
          { cmd: "python3.13", versionArgs: ["--version"] },
          { cmd: "python3.12", versionArgs: ["--version"] },
          { cmd: "python3", versionArgs: ["--version"] },
          { cmd: "python", versionArgs: ["--version"] },
        ];

  for (const candidate of candidates) {
    const res = probe(candidate.cmd, candidate.versionArgs);
    if (!res.ok) continue;
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const parsed = parsePythonVersion(combined);
    if (!parsed || !isPython312OrNewer(parsed.major, parsed.minor)) continue;

    let resolvedCmd = candidate.cmd;
    if (candidate.resolveArgs) {
      const exeRes = probe(candidate.cmd, candidate.resolveArgs);
      const exePath = (exeRes.stdout ?? "").trim().split(/\r?\n/)[0]?.trim();
      if (exeRes.ok && exePath) {
        resolvedCmd = exePath;
      }
    }

    return {
      available: true,
      command: resolvedCmd,
      version: parsed.version,
      hasUv,
    };
  }

  return {
    available: false,
    hasUv,
  };
}

/**
 * Return the platform-appropriate Python executable inside `<repoRoot>/.venv-capwiki`.
 */
export function getCapWikiVenvPython(
  repoRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return path.win32.join(repoRoot, VENV_DIR_NAME, "Scripts", "python.exe");
  }
  return path.posix.join(repoRoot, VENV_DIR_NAME, "bin", "python");
}

function buildCapWikiEnv(vaultRoot: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    ACW_VAULT_ROOT: vaultRoot,
  };
}

async function execQuiet(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      timeout: opts.timeoutMs ?? 180_000,
      windowsHide: true,
    });
    return { ok: true, output: `${stdout ?? ""}\n${stderr ?? ""}`.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      output: `${e.stdout ?? ""}\n${e.stderr ?? e.message ?? String(err)}`.trim(),
    };
  }
}

async function runImportSmokeCheck(
  venvPython: string,
  vaultRoot: string,
  vendorDir: string,
): Promise<{ ok: boolean; output: string }> {
  return execQuiet(venvPython, ["-B", "-c", "import engine.mcp_server"], {
    cwd: vendorDir,
    env: buildCapWikiEnv(vaultRoot),
    timeoutMs: 30_000,
  });
}

/**
 * Bootstrap an isolated Python `.venv-capwiki` and `data/capwiki` vault for the
 * vendored CapWiki engine, degrading gracefully to the native 4-tool backend
 * when Python >= 3.12 is unavailable or installation fails.
 */
export async function bootstrapCapWikiEngine(
  opts: BootstrapCapWikiOptions,
): Promise<CapWikiBootstrapStatus> {
  const repoRoot = path.resolve(opts.repoRoot);
  const platform = opts.platform ?? process.platform;
  const venvDir = path.join(repoRoot, VENV_DIR_NAME);
  const venvPython = getCapWikiVenvPython(repoRoot, platform);
  const vaultRoot = path.join(repoRoot, "data", "capwiki");
  const skillsDir = path.join(vaultRoot, "skills");
  const vendorDir = path.join(repoRoot, "vendor", "capwiki");

  const py = detectPython312(opts.pythonProbe, platform);

  if (opts.dryRun) {
    return {
      ok: true,
      mode: py.available ? "dry_run" : "native_fallback",
      backend: py.available ? "python-10-tools" : "native-4-tools",
      pythonAvailable: py.available,
      pythonCommand: py.command,
      pythonVersion: py.version,
      hasUv: py.hasUv,
      installer: py.available ? (py.hasUv ? "uv" : "venv") : "none",
      venvDir,
      venvPython,
      vaultRoot,
      skillsDir,
      vendorDir,
      dryRun: true,
      smokeCheckPassed: false,
      message: py.available
        ? `dry-run: would create isolated CapWiki venv at ${venvDir} (via ${py.hasUv ? "uv" : "python -m venv"}) and vault at ${vaultRoot}.`
        : "dry-run: Python >= 3.12 not available; would use native 4-tool CapWiki fallback.",
    };
  }

  if (!py.available || !py.command) {
    return {
      ok: true,
      mode: "native_fallback",
      backend: "native-4-tools",
      pythonAvailable: false,
      hasUv: py.hasUv,
      installer: "none",
      venvDir,
      venvPython,
      vaultRoot,
      skillsDir,
      vendorDir,
      smokeCheckPassed: false,
      message: "Python >= 3.12 not available; falling back to native 4-tool CapWiki backend.",
    };
  }

  // Ensure vault directories exist before smoke checks or installs
  fs.mkdirSync(skillsDir, { recursive: true });

  if (!fs.existsSync(path.join(vendorDir, "pyproject.toml"))) {
    return {
      ok: true,
      mode: "native_fallback",
      backend: "native-4-tools",
      pythonAvailable: true,
      pythonCommand: py.command,
      pythonVersion: py.version,
      hasUv: py.hasUv,
      installer: "none",
      venvDir,
      venvPython,
      vaultRoot,
      skillsDir,
      vendorDir,
      smokeCheckPassed: false,
      message: `Vendored CapWiki package missing at ${vendorDir}; falling back to native 4-tool backend.`,
    };
  }

  // Idempotency: reuse healthy existing venv unless force=true
  if (!opts.force && fs.existsSync(venvPython)) {
    const existingSmoke = await runImportSmokeCheck(venvPython, vaultRoot, vendorDir);
    if (existingSmoke.ok) {
      return {
        ok: true,
        mode: "python_venv",
        backend: "python-10-tools",
        pythonAvailable: true,
        pythonCommand: py.command,
        pythonVersion: py.version,
        hasUv: py.hasUv,
        installer: "reused",
        venvDir,
        venvPython,
        vaultRoot,
        skillsDir,
        vendorDir,
        reused: true,
        smokeCheckPassed: true,
        message: `Reused healthy isolated CapWiki venv (${py.version}) at ${venvDir}.`,
      };
    }
  }

  if (opts.skipInstall) {
    return {
      ok: true,
      mode: "native_fallback",
      backend: "native-4-tools",
      pythonAvailable: true,
      pythonCommand: py.command,
      pythonVersion: py.version,
      hasUv: py.hasUv,
      installer: "none",
      venvDir,
      venvPython,
      vaultRoot,
      skillsDir,
      vendorDir,
      smokeCheckPassed: false,
      message: "skipInstall requested and no healthy .venv-capwiki found; using native 4-tool fallback.",
    };
  }

  if (opts.force && fs.existsSync(venvDir)) {
    fs.rmSync(venvDir, { recursive: true, force: true });
  }

  let installed = false;
  let installer: "uv" | "venv" = "venv";
  let lastError = "";

  // Strategy 1: uv venv + uv pip install (fast, strictly isolated to .venv-capwiki)
  if (py.hasUv) {
    const uvVenv = await execQuiet("uv", ["venv", venvDir, "--python", py.command], {
      cwd: repoRoot,
    });
    if (uvVenv.ok && fs.existsSync(venvPython)) {
      const uvInstall = await execQuiet(
        "uv",
        ["pip", "install", "--python", venvPython, "-e", vendorDir],
        { cwd: repoRoot },
      );
      if (uvInstall.ok) {
        installed = true;
        installer = "uv";
      } else {
        lastError = `uv pip install failed: ${uvInstall.output.slice(0, 400)}`;
      }
    } else {
      lastError = `uv venv failed: ${uvVenv.output.slice(0, 400)}`;
    }
  }

  // Strategy 2: <python> -m venv + <venvPython> -m pip install -e <vendorDir>
  if (!installed) {
    if (fs.existsSync(venvDir)) {
      fs.rmSync(venvDir, { recursive: true, force: true });
    }
    const stdVenv = await execQuiet(py.command, ["-m", "venv", venvDir], { cwd: repoRoot });
    if (stdVenv.ok && fs.existsSync(venvPython)) {
      const pipInstall = await execQuiet(venvPython, ["-m", "pip", "install", "-e", vendorDir], {
        cwd: repoRoot,
      });
      if (pipInstall.ok) {
        installed = true;
        installer = "venv";
      } else {
        lastError = `pip install failed: ${pipInstall.output.slice(0, 400)}`;
      }
    } else {
      lastError = `python -m venv failed: ${stdVenv.output.slice(0, 400)}`;
    }
  }

  if (!installed) {
    return {
      ok: true,
      mode: "native_fallback",
      backend: "native-4-tools",
      pythonAvailable: true,
      pythonCommand: py.command,
      pythonVersion: py.version,
      hasUv: py.hasUv,
      installer: "none",
      venvDir,
      venvPython,
      vaultRoot,
      skillsDir,
      vendorDir,
      reused: false,
      smokeCheckPassed: false,
      error: lastError,
      message: "CapWiki Python venv setup failed; falling back to native 4-tool CapWiki backend.",
    };
  }

  const smoke = await runImportSmokeCheck(venvPython, vaultRoot, vendorDir);
  if (!smoke.ok) {
    return {
      ok: true,
      mode: "native_fallback",
      backend: "native-4-tools",
      pythonAvailable: true,
      pythonCommand: py.command,
      pythonVersion: py.version,
      hasUv: py.hasUv,
      installer,
      venvDir,
      venvPython,
      vaultRoot,
      skillsDir,
      vendorDir,
      reused: false,
      smokeCheckPassed: false,
      error: `Smoke check failed: ${smoke.output.slice(0, 400)}`,
      message: "CapWiki venv smoke check failed; falling back to native 4-tool CapWiki backend.",
    };
  }

  return {
    ok: true,
    mode: "python_venv",
    backend: "python-10-tools",
    pythonAvailable: true,
    pythonCommand: py.command,
    pythonVersion: py.version,
    hasUv: py.hasUv,
    installer,
    venvDir,
    venvPython,
    vaultRoot,
    skillsDir,
    vendorDir,
    reused: false,
    smokeCheckPassed: true,
    message: `Initialized isolated CapWiki Python venv (${py.version}, installer=${installer}) and vault at ${vaultRoot}.`,
  };
}

/**
 * Inspect current CapWiki backend readiness without mutating disk (used by doctor/verify).
 */
export function inspectCapWikiBackend(
  repoRoot: string,
  platform: NodeJS.Platform = process.platform,
): CapWikiBackendInspection {
  const resolved = path.resolve(repoRoot);
  const venvDir = path.join(resolved, VENV_DIR_NAME);
  const venvPython = getCapWikiVenvPython(resolved, platform);
  const vaultRoot = path.join(resolved, "data", "capwiki");
  const vendorDir = path.join(resolved, "vendor", "capwiki");
  const py = detectPython312(defaultSyncProbe, platform);

  const venvExists = fs.existsSync(venvPython);
  const vaultReady = fs.existsSync(vaultRoot);
  let smokeCheckPassed = false;

  if (venvExists && fs.existsSync(vendorDir)) {
    try {
      execFileSync(venvPython, ["-B", "-c", "import engine.mcp_server"], {
        cwd: vendorDir,
        env: buildCapWikiEnv(vaultRoot),
        timeout: 15_000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      smokeCheckPassed = true;
    } catch {
      smokeCheckPassed = false;
    }
  }

  const venvReady = venvExists && smokeCheckPassed;
  return {
    backend: venvReady ? "python-10-tools" : "native-4-tools",
    venvReady,
    vaultReady,
    venvDir,
    venvPython,
    vaultRoot,
    pythonAvailable: py.available,
    pythonVersion: py.version,
    smokeCheckPassed,
  };
}

/**
 * Remove only the local `.venv-capwiki` and `data/capwiki` directories inside `repoRoot`.
 * Never touches host configs, global Python environments, or user skills.
 */
export function removeLocalCapWikiVenv(repoRoot: string): { removed: boolean; paths: string[] } {
  const resolved = path.resolve(repoRoot);
  const targets = [path.join(resolved, VENV_DIR_NAME), path.join(resolved, "data", "capwiki")];
  const removedPaths: string[] = [];

  for (const target of targets) {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
      removedPaths.push(target);
    }
  }

  return {
    removed: removedPaths.length > 0,
    paths: removedPaths,
  };
}
