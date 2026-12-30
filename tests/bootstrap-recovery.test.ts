import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runLifecycle } from "../src/bootstrap/orchestrator.ts";
import { loadSetupState } from "../src/bootstrap/state-manager.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function copyStarterFiles(dst: string) {
  fs.mkdirSync(path.join(dst, "config"), { recursive: true });
  fs.mkdirSync(path.join(dst, "skills"), { recursive: true });
  fs.mkdirSync(path.join(dst, "node_modules"), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, ".env.example"), path.join(dst, ".env.example"));
  fs.copyFileSync(
    path.join(REPO_ROOT, "config", "servers.example.json"),
    path.join(dst, "config", "servers.example.json"),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "config", "policies.json"),
    path.join(dst, "config", "policies.json"),
  );
}

test("Review Focus #5: interrupted setup recovers via --resume without re-running completed steps", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-recover-"));
  try {
    copyStarterFiles(tmp);
    const buildCalls: string[] = [];

    // 1. First run fails mid-way during build-worker
    const first = await runLifecycle({
      repoRoot: tmp,
      command: "setup",
      mode: "local",
      skipInstall: true,
      nonInteractive: true,
      runShell: async (cmd, args) => {
        buildCalls.push(`${cmd} ${args.join(" ")}`);
        return { ok: false, output: "Simulated mid-setup crash during build-worker" };
      },
    });
    assert.equal(first.ok, false);

    const crashedState = loadSetupState(tmp);
    assert.ok(crashedState);
    assert.equal(crashedState.steps.preflight?.status, "completed");
    assert.equal(crashedState.steps.dependencies?.status, "completed");
    assert.equal(crashedState.steps.configuration?.status, "completed");
    assert.equal(crashedState.steps["build-worker"]?.status, "failed");

    const preflightCompletedAt = crashedState.steps.preflight?.completedAt;
    const configCompletedAt = crashedState.steps.configuration?.completedAt;

    // 2. Resume after fixing build-worker (copy real worker bundle in simulated build)
    const resumed = await runLifecycle({
      repoRoot: tmp,
      command: "setup",
      mode: "local",
      resume: true,
      skipInstall: true,
      nonInteractive: true,
      runShell: async (cmd, args) => {
        buildCalls.push(`resumed:${cmd} ${args.join(" ")}`);
        fs.mkdirSync(path.join(tmp, "dist"), { recursive: true });
        fs.copyFileSync(
          path.join(REPO_ROOT, "dist", "codemode-worker.mjs"),
          path.join(tmp, "dist", "codemode-worker.mjs"),
        );
        return { ok: true, output: "built" };
      },
    });

    const resumedState = loadSetupState(tmp);
    assert.ok(resumedState);
    // Completed steps were NOT re-run (timestamps unchanged)
    assert.equal(resumedState.steps.preflight?.completedAt, preflightCompletedAt);
    assert.equal(resumedState.steps.configuration?.completedAt, configCompletedAt);
    assert.equal(resumedState.steps["build-worker"]?.status, "completed");
    assert.equal(buildCalls.length, 2, "build-worker should run once on failure and once on resume");
    assert.ok(resumed.details.state, "resume must persist updated setup state");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
