import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const configPath = path.join(root, "config", "servers.json");
const baselinePath = path.join(root, "config", "capability-parity-baseline.json");

test("Codex profiles separate Antigravity mirror, pilot and full gateway target", () => {
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
    activeProfile: string;
    profiles: Record<string, { enabledServers: string[] }>;
  };
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8")) as {
    mcp: Array<{ sourceClient: string; sourceServerId: string; registryServerId: string; routeState: string }>;
  };
  const extended = config.profiles.extended.enabledServers;
  const pilot = config.profiles.pilot.enabledServers;
  const candidates = baseline.mcp
    .filter((item) => item.sourceClient === "codex" && item.routeState === "GATEWAY_CANDIDATE")
    .map((item) => item.registryServerId);
  const directPreserved = baseline.mcp
    .filter((item) => item.sourceClient === "codex" && item.routeState === "DIRECT_PRESERVED")
    .map((item) => item.registryServerId);
  const aasId = baseline.mcp.find((item) => item.sourceClient === "codex" && item.sourceServerId === "aas")?.registryServerId;

  const expectedCodexFull = new Set([...extended, ...candidates]);

  assert.equal(config.activeProfile, "extended");
  assert.ok(extended.length >= 41, `Expected >=41 extended servers, got ${extended.length}`);
  assert.deepEqual(config.profiles["codex-antigravity"].enabledServers, extended);
  assert.equal(config.profiles["codex-antigravity"].enabledServers.length, extended.length);

  assert.equal(config.profiles["codex-pilot"].enabledServers.length, pilot.length + 1);
  assert.deepEqual(config.profiles["codex-pilot"].enabledServers.slice(0, pilot.length), pilot);
  assert.ok(aasId);
  assert.equal(config.profiles["codex-pilot"].enabledServers[pilot.length], aasId);

  assert.equal(config.profiles["codex-full"].enabledServers.length, expectedCodexFull.size);
  assert.equal(new Set(config.profiles["codex-full"].enabledServers).size, expectedCodexFull.size);
  assert.ok(config.profiles["codex-full"].enabledServers.includes("codex-user-mcp-docker-3405bbdd4c"));
  assert.ok(config.profiles["codex-full"].enabledServers.includes("codex-plugin-codex-sift-plugin-agent-context-sif-53eb632302"));
  assert.ok(extended.every((id) => config.profiles["codex-full"].enabledServers.includes(id)));
  assert.ok(candidates.every((id) => config.profiles["codex-full"].enabledServers.includes(id)));
  assert.ok(directPreserved.every((id) => !config.profiles["codex-full"].enabledServers.includes(id)));
});
