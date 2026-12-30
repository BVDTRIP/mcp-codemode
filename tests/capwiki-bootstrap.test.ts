import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  bootstrapCapWikiEngine,
  detectPython312,
  getCapWikiVenvPython,
  removeLocalCapWikiVenv,
} from "../src/bootstrap/capwiki-bootstrap.ts";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("getCapWikiVenvPython resolves platform-specific venv python paths", () => {
  assert.equal(
    getCapWikiVenvPython("C:\\workspace\\mcp-codemode", "win32"),
    "C:\\workspace\\mcp-codemode\\.venv-capwiki\\Scripts\\python.exe",
  );
  assert.equal(
    getCapWikiVenvPython("/opt/mcp-codemode", "linux"),
    "/opt/mcp-codemode/.venv-capwiki/bin/python",
  );
  assert.equal(
    getCapWikiVenvPython("/Users/dev/mcp-codemode", "darwin"),
    "/Users/dev/mcp-codemode/.venv-capwiki/bin/python",
  );
});

test("bootstrapCapWikiEngine dryRun reports planned venv and vault paths without mutating disk", async () => {
  const tmp = makeTempDir("capwiki-dryrun-");
  try {
    const res = await bootstrapCapWikiEngine({
      repoRoot: tmp,
      dryRun: true,
      pythonProbe: (cmd, args) => {
        if (cmd === "python" && args[0] === "--version") {
          return { ok: true, stdout: "Python 3.12.7" };
        }
        if (cmd === "uv" && args[0] === "--version") {
          return { ok: true, stdout: "uv 0.5.0" };
        }
        return { ok: false };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.mode, "dry_run");
    assert.equal(res.backend, "python-10-tools");
    assert.equal(res.pythonAvailable, true);
    assert.equal(res.hasUv, true);
    assert.equal(res.venvDir, path.join(tmp, ".venv-capwiki"));
    assert.equal(res.vaultRoot, path.join(tmp, "data", "capwiki"));
    assert.equal(res.skillsDir, path.join(tmp, "data", "capwiki", "skills"));
    assert.equal(fs.existsSync(path.join(tmp, ".venv-capwiki")), false, "dryRun must not create venv");
    assert.equal(fs.existsSync(path.join(tmp, "data", "capwiki")), false, "dryRun must not create vault");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("detectPython312 and bootstrapCapWikiEngine fall back cleanly when Python >= 3.12 is unavailable", async () => {
  const tmp = makeTempDir("capwiki-nopy-");
  try {
    // Missing Python completely
    const missingProbe = () => ({ ok: false });
    const detectedMissing = detectPython312(missingProbe);
    assert.equal(detectedMissing.available, false);
    assert.equal(detectedMissing.hasUv, false);

    const resMissing = await bootstrapCapWikiEngine({
      repoRoot: tmp,
      pythonProbe: missingProbe,
    });
    assert.equal(resMissing.ok, true);
    assert.equal(resMissing.mode, "native_fallback");
    assert.equal(resMissing.backend, "native-4-tools");
    assert.equal(resMissing.pythonAvailable, false);
    assert.equal(fs.existsSync(path.join(tmp, ".venv-capwiki")), false);

    // Old Python 3.11 (< 3.12)
    const oldProbe = (cmd: string, args: string[]) => {
      if ((cmd === "python" || cmd === "python3") && args[0] === "--version") {
        return { ok: true, stdout: "Python 3.11.9" };
      }
      return { ok: false };
    };
    const detectedOld = detectPython312(oldProbe);
    assert.equal(detectedOld.available, false);

    const resOld = await bootstrapCapWikiEngine({
      repoRoot: tmp,
      pythonProbe: oldProbe,
    });
    assert.equal(resOld.ok, true);
    assert.equal(resOld.mode, "native_fallback");
    assert.equal(resOld.backend, "native-4-tools");
    assert.equal(resOld.pythonAvailable, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("real isolated venv bootstrap, idempotency, smoke check, and clean removal", async (t) => {
  const py = detectPython312();
  if (!py.available) {
    t.skip("Python >= 3.12 not installed on this machine");
    return;
  }

  const tmp = makeTempDir("capwiki-real-venv-");
  try {
    // Copy vendored CapWiki engine into isolated temp repo
    fs.cpSync(path.join(REPO_ROOT, "vendor", "capwiki"), path.join(tmp, "vendor", "capwiki"), {
      recursive: true,
    });

    // First run: creates isolated .venv-capwiki, installs vendor/capwiki, initializes data/capwiki, passes smoke check
    const first = await bootstrapCapWikiEngine({ repoRoot: tmp });
    assert.equal(first.ok, true, first.error ?? first.message);
    assert.equal(first.mode, "python_venv", first.error ?? first.message);
    assert.equal(first.backend, "python-10-tools");
    assert.equal(first.pythonAvailable, true);
    assert.equal(first.smokeCheckPassed, true);
    assert.equal(first.reused, false);
    assert.equal(fs.existsSync(first.venvPython), true, "venv python must exist");
    assert.equal(fs.existsSync(first.vaultRoot), true, "data/capwiki must exist");
    assert.equal(fs.existsSync(first.skillsDir), true, "data/capwiki/skills must exist");

    // Second run: idempotent reuse
    const second = await bootstrapCapWikiEngine({ repoRoot: tmp });
    assert.equal(second.ok, true);
    assert.equal(second.mode, "python_venv");
    assert.equal(second.backend, "python-10-tools");
    assert.equal(second.reused, true);
    assert.equal(second.installer, "reused");
    assert.equal(second.smokeCheckPassed, true);

    // Removal: deletes only .venv-capwiki and data/capwiki
    const markerFile = path.join(tmp, "keep-me.txt");
    fs.writeFileSync(markerFile, "preserved", "utf-8");
    const removed = removeLocalCapWikiVenv(tmp);
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(path.join(tmp, ".venv-capwiki")), false);
    assert.equal(fs.existsSync(path.join(tmp, "data", "capwiki")), false);
    assert.equal(fs.existsSync(markerFile), true, "unrelated files must be preserved");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
