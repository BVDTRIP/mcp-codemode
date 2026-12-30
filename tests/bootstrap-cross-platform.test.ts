import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { getNodeInstallRecommendation } from "../src/bootstrap/preflight.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

test("setup.sh provides cross-OS Node 24+ bootstrap for macOS and Linux with post-install verification", () => {
  const sh = fs.readFileSync(path.join(REPO_ROOT, "setup.sh"), "utf-8");
  assert.ok(sh.startsWith("#!/usr/bin/env sh"));
  assert.ok(sh.includes("brew install node@24"), "macOS Homebrew path required");
  assert.ok(sh.includes("fnm install 24"), "fnm path required");
  assert.ok(sh.includes("nvm install 24"), "nvm path required");
  assert.ok(sh.includes("--auto-install-node"), "explicit auto-install flag required");
  assert.ok(sh.includes("check_node24"), "post-install Node 24 verification required");
});

test("setup.ps1 supports local, cloud, hybrid modes and AutoInstallNode", () => {
  const ps1 = fs.readFileSync(path.join(REPO_ROOT, "setup.ps1"), "utf-8");
  assert.ok(ps1.includes('"local", "cloud", "hybrid"'));
  assert.ok(ps1.includes("[switch]$AutoInstallNode"));
  assert.ok(ps1.includes("OpenJS.NodeJS.LTS"));
  assert.ok(ps1.includes("Test-Node24"));
});

test("getNodeInstallRecommendation returns OS-specific guidance", () => {
  assert.ok(getNodeInstallRecommendation("win32").includes("winget"));
  assert.ok(getNodeInstallRecommendation("darwin").includes("brew"));
  assert.ok(getNodeInstallRecommendation("linux").includes("fnm"));
});
