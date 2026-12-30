import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bootstrapCapWikiEngine, detectPython312 } from "../src/bootstrap/capwiki-bootstrap.ts";
import { createGatewayRuntime } from "../src/mcp-gateway/cli-runtime.ts";
import { CAPWIKI_SERVER_ID, createCapWikiProvider } from "../src/native/capwiki/index.ts";

const REPO_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);

const EXPECTED_PYTHON_10_TOOLS = [
  "get_dependencies",
  "get_plugin_details",
  "get_skill_metadata",
  "load_skill",
  "plan_skill_discovery",
  "read_skill",
  "read_skill_resource",
  "record_skill_feedback",
  "search_plugins",
  "search_skills",
];

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = process.env[key];
    const next = overrides[key];
    if (next === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = next;
    }
  }
  try {
    await fn();
  } finally {
    for (const key of Object.keys(saved)) {
      const prev = saved[key];
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

async function waitForPidExit(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

test("CODEMODE_CAPWIKI_MODE=auto falls back cleanly to TS native CapWiki when .venv-capwiki is absent", async () => {
  const tmpRepo = makeTempDir("codemode-capwiki-auto-fallback-");
  const expectedNativeCount = createCapWikiProvider({ repoRoot: REPO_ROOT }).tools.length;
  try {
    fs.cpSync(path.join(REPO_ROOT, "skills"), path.join(tmpRepo, "skills"), { recursive: true });
    await withEnv({ CODEMODE_CAPWIKI_MODE: "auto" }, async () => {
      const runtime = await createGatewayRuntime({
        repoRoot: tmpRepo,
        dbPath: path.join(tmpRepo, "registry.sqlite"),
        auditLogPath: path.join(tmpRepo, "audit.jsonl"),
        serversConfigPath: path.join(REPO_ROOT, "config", "servers.example.json"),
        policiesConfigPath: path.join(REPO_ROOT, "config", "policies.json"),
        profileOverride: "core",
        autoImportGemini: false,
        autoImportCodex: false,
      });
      try {
        const caps = runtime.registry.listCapabilities({ serverId: CAPWIKI_SERVER_ID });
        assert.equal(
          caps.length,
          expectedNativeCount,
          `auto fallback must register only native CapWiki (${expectedNativeCount} tools), got ${caps.length}`,
        );
        const toolNames = caps.map((c) => c.original.toolName);
        assert.ok(toolNames.includes("search_skills"));
        assert.ok(toolNames.includes("load_skill"));
        assert.ok(
          !toolNames.includes("get_dependencies"),
          "native fallback must not expose Python-only tools",
        );
      } finally {
        await runtime.close();
      }
    });
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("CODEMODE_CAPWIKI_MODE=python fails fast with actionable error when .venv-capwiki is missing", async () => {
  const tmpRepo = makeTempDir("codemode-capwiki-python-missing-");
  try {
    await withEnv({ CODEMODE_CAPWIKI_MODE: "python" }, async () => {
      await assert.rejects(
        () =>
          createGatewayRuntime({
            repoRoot: tmpRepo,
            dbPath: path.join(tmpRepo, "registry.sqlite"),
            auditLogPath: path.join(tmpRepo, "audit.jsonl"),
            serversConfigPath: path.join(REPO_ROOT, "config", "servers.example.json"),
            policiesConfigPath: path.join(REPO_ROOT, "config", "policies.json"),
            profileOverride: "core",
            autoImportGemini: false,
            autoImportCodex: false,
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /CODEMODE_CAPWIKI_MODE=native/i);
          assert.match(err.message, /setup|\.venv-capwiki/i);
          return true;
        },
      );
    });
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("CODEMODE_CAPWIKI_MODE=external skips vendored Python and TS native CapWiki registration", async () => {
  const tmpRepo = makeTempDir("codemode-capwiki-external-");
  try {
    await withEnv({ CODEMODE_CAPWIKI_MODE: "external" }, async () => {
      const runtime = await createGatewayRuntime({
        repoRoot: tmpRepo,
        dbPath: path.join(tmpRepo, "registry.sqlite"),
        auditLogPath: path.join(tmpRepo, "audit.jsonl"),
        serversConfigPath: path.join(REPO_ROOT, "config", "servers.example.json"),
        policiesConfigPath: path.join(REPO_ROOT, "config", "policies.json"),
        profileOverride: "core",
        autoImportGemini: false,
        autoImportCodex: false,
      });
      try {
        const caps = runtime.registry.listCapabilities({ serverId: CAPWIKI_SERVER_ID });
        assert.equal(caps.length, 0, "external mode must not register native or vendored CapWiki");
      } finally {
        await runtime.close();
      }
    });
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("CODEMODE_CAPWIKI_MODE=python wires 10-tool vendored CapWiki into workerd and terminates Python cleanly on close()", { timeout: 300_000 }, async (t) => {
  const py = detectPython312();
  if (!py.available) {
    t.skip("Python >= 3.12 not installed on this machine");
    return;
  }

  const tmpRepo = makeTempDir("codemode-capwiki-py-e2e-");
  const fakeHome = path.join(tmpRepo, "fake-home");
  try {
    fs.cpSync(path.join(REPO_ROOT, "vendor", "capwiki"), path.join(tmpRepo, "vendor", "capwiki"), {
      recursive: true,
    });
    fs.cpSync(path.join(REPO_ROOT, "skills"), path.join(fakeHome, ".agents", "skills"), {
      recursive: true,
    });

    const boot = await bootstrapCapWikiEngine({ repoRoot: tmpRepo });
    assert.equal(boot.ok, true, boot.error ?? boot.message);
    assert.equal(boot.mode, "python_venv", boot.error ?? boot.message);
    assert.equal(boot.smokeCheckPassed, true);

    await withEnv(
      {
        CODEMODE_CAPWIKI_MODE: "python",
        ACW_VAULT_ROOT: path.join(tmpRepo, "data", "capwiki"),
        ACW_CLIENT: "antigravity",
        CAPWIKI_TARGET_HOME: fakeHome,
      },
      async () => {
        const runtime = await createGatewayRuntime({
          repoRoot: tmpRepo,
          dbPath: path.join(tmpRepo, "registry.sqlite"),
          auditLogPath: path.join(tmpRepo, "audit.jsonl"),
          serversConfigPath: path.join(REPO_ROOT, "config", "servers.example.json"),
          policiesConfigPath: path.join(REPO_ROOT, "config", "policies.json"),
          profileOverride: "core",
          autoImportGemini: false,
          autoImportCodex: false,
        });

        let spawnedPid: number | null = null;
        try {
          const caps = runtime.registry.listCapabilities({ serverId: CAPWIKI_SERVER_ID });
          const toolNames = caps.map((c) => c.original.toolName).sort();
          assert.equal(
            caps.length,
            10,
            `Expected exactly 10 vendored CapWiki tools (no native double-registration), got ${caps.length}: ${toolNames.join(", ")}`,
          );
          assert.deepEqual(toolNames, EXPECTED_PYTHON_10_TOOLS);

          const session = (runtime.connectionManager as any).sessions?.get(CAPWIKI_SERVER_ID);
          spawnedPid = session?.transport?.pid ?? null;
          assert.ok(
            typeof spawnedPid === "number" && spawnedPid > 0,
            `Expected live spawned Python PID, got ${String(spawnedPid)}`,
          );
          assert.equal(isPidAlive(spawnedPid), true, "Python child process should be running");
          t.after(() => {
            // safety net: never leak the Python child if an assertion/timeout aborts before close()
            try {
              if (spawnedPid !== null && isPidAlive(spawnedPid)) process.kill(spawnedPid, "SIGKILL");
            } catch {
              /* already gone */
            }
          });

          const host = await runtime.getWorkerdHost();
          const execRes = await host.executeCode({
            code: `async () => {
              const plan = await mcp.capability_wiki.plan_skill_discovery({
                request: "deploy cloudflare worker safely"
              });
              const search = await mcp.capability_wiki.search_skills({
                query: "cloudflare wrangler"
              });
              const loaded = await mcp.capability_wiki.load_skill({
                identifier: "cloudflare-workers-setup"
              });
              return {
                planOk: Boolean(plan && !plan.isError),
                searchOk: Boolean(search && !search.isError),
                loadOk: Boolean(loaded && !loaded.isError),
                loadText: typeof loaded?.text === "string" ? loaded.text : JSON.stringify(loaded?.data ?? "")
              };
            }`,
            timeoutMs: 120_000,
          });
          assert.equal(execRes.status, "COMPLETED", execRes.error?.message);
          const data = execRes.data as {
            planOk: boolean;
            searchOk: boolean;
            loadOk: boolean;
            loadText: string;
          };
          assert.equal(data.planOk, true, "plan_skill_discovery must succeed inside workerd");
          assert.equal(data.searchOk, true, "search_skills must succeed inside workerd");
          assert.equal(data.loadOk, true, "load_skill must succeed inside workerd");
          assert.ok(data.loadText.length > 0, "load_skill must return content");
        } finally {
          await runtime.close();
        }

        assert.equal(
          runtime.connectionManager.isConnected(CAPWIKI_SERVER_ID),
          false,
          "capability-wiki connection must be closed after runtime.close()",
        );
        if (spawnedPid !== null) {
          const exited = await waitForPidExit(spawnedPid, 4000);
          assert.equal(
            exited,
            true,
            `Spawned Python process (PID ${spawnedPid}) must terminate cleanly after runtime.close()`,
          );
        }
      },
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("close() terminates the Python CapWiki child even when workerd warm-up is still pending", { timeout: 300_000 }, async (t) => {
  const py = detectPython312();
  if (!py.available) {
    t.skip("Python >= 3.12 not installed on this machine");
    return;
  }
  const tmpRepo = makeTempDir("codemode-capwiki-py-close-");
  let spawnedPid: number | null = null;
  t.after(() => {
    try {
      if (spawnedPid !== null && isPidAlive(spawnedPid)) process.kill(spawnedPid, "SIGKILL");
    } catch {
      /* already gone */
    }
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });
  fs.cpSync(path.join(REPO_ROOT, "vendor", "capwiki"), path.join(tmpRepo, "vendor", "capwiki"), {
    recursive: true,
  });
  fs.cpSync(path.join(REPO_ROOT, "skills"), path.join(tmpRepo, "skills"), { recursive: true });
  const boot = await bootstrapCapWikiEngine({ repoRoot: tmpRepo });
  assert.equal(boot.mode, "python_venv", boot.error ?? boot.message);

  await withEnv(
    { CODEMODE_CAPWIKI_MODE: "python", ACW_VAULT_ROOT: path.join(tmpRepo, "data", "capwiki") },
    async () => {
      const runtime = await createGatewayRuntime({
        repoRoot: tmpRepo,
        dbPath: path.join(tmpRepo, "registry.sqlite"),
        auditLogPath: path.join(tmpRepo, "audit.jsonl"),
        serversConfigPath: path.join(REPO_ROOT, "config", "servers.example.json"),
        policiesConfigPath: path.join(REPO_ROOT, "config", "policies.json"),
        profileOverride: "core",
        autoImportGemini: false,
        autoImportCodex: false,
        warmUpWorkerd: true, // warm-up promise is pending when close() runs
      });
      const session = (runtime.connectionManager as any).sessions?.get(CAPWIKI_SERVER_ID);
      spawnedPid = session?.transport?.pid ?? null;
      assert.ok(typeof spawnedPid === "number" && spawnedPid > 0, "expected live Python PID");
      await runtime.close();
      assert.equal(await waitForPidExit(spawnedPid as number, 8000), true, "Python child must be gone after close()");
    },
  );
});
