import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_IGNORED_DIRS,
  isSkippedNoiseFile,
  expandHome,
  toPosixPath,
  assertPathWithinBoundary,
  globToRegExp,
  parseGitignoreRules,
  loadAncestorIgnoreRules,
  isIgnoredByRules,
  isLikelyBinary,
  decodeTextBuffer,
  readTextFileSafe,
  walkWorkspaceFiles,
} from "../src/native/codeops/ignore-and-fs.ts";

import {
  detectLanguage,
  extractOutline,
  formatOutlineText,
} from "../src/native/codeops/outliners.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("DEFAULT_IGNORED_DIRS, isSkippedNoiseFile, expandHome, toPosixPath", () => {
  assert.ok(DEFAULT_IGNORED_DIRS.has("node_modules"));
  assert.ok(DEFAULT_IGNORED_DIRS.has(".git"));
  assert.ok(DEFAULT_IGNORED_DIRS.has("dist"));
  assert.ok(DEFAULT_IGNORED_DIRS.has("__pycache__"));
  assert.ok(DEFAULT_IGNORED_DIRS.has(".superpowers"));

  assert.equal(isSkippedNoiseFile("package-lock.json"), true);
  assert.equal(isSkippedNoiseFile("sub/pnpm-lock.yaml"), true);
  assert.equal(isSkippedNoiseFile("yarn.lock"), true);
  assert.equal(isSkippedNoiseFile("bun.lockb"), true);
  assert.equal(isSkippedNoiseFile("Cargo.lock"), true);
  assert.equal(isSkippedNoiseFile("poetry.lock"), true);
  assert.equal(isSkippedNoiseFile("uv.lock"), true);
  assert.equal(isSkippedNoiseFile("composer.lock"), true);
  assert.equal(isSkippedNoiseFile("dist/app.min.js"), true);
  assert.equal(isSkippedNoiseFile("assets/style.min.css"), true);
  assert.equal(isSkippedNoiseFile("lib/bundle.min.mjs"), true);
  assert.equal(isSkippedNoiseFile("lib/bundle.min.cjs"), true);
  assert.equal(isSkippedNoiseFile("dist/app.js.map"), true);
  assert.equal(isSkippedNoiseFile("src/index.ts"), false);

  assert.equal(expandHome("~"), os.homedir());
  assert.equal(expandHome("~/foo/bar"), path.join(os.homedir(), "foo", "bar"));
  assert.equal(expandHome("/abs/path"), "/abs/path");

  assert.equal(toPosixPath("a\\b\\c.ts"), "a/b/c.ts");
});

test("globToRegExp supports **, *, ?, character classes, and brace expansion", () => {
  const re1 = globToRegExp("**/*.ts");
  assert.equal(re1.test("index.ts"), true);
  assert.equal(re1.test("src/a/b/index.ts"), true);
  assert.equal(re1.test("src/index.js"), false);

  const re2 = globToRegExp("src/{a,b}/*.{ts,js}");
  assert.equal(re2.test("src/a/foo.ts"), true);
  assert.equal(re2.test("src/b/bar.js"), true);
  assert.equal(re2.test("src/c/foo.ts"), false);
  assert.equal(re2.test("src/a/sub/foo.ts"), false);

  const re3 = globToRegExp("file-?.txt");
  assert.equal(re3.test("file-1.txt"), true);
  assert.equal(re3.test("file-a.txt"), true);
  assert.equal(re3.test("file-12.txt"), false);

  const re4 = globToRegExp("item-[0-9].log");
  assert.equal(re4.test("item-5.log"), true);
  assert.equal(re4.test("item-a.log"), false);

  const re5 = globToRegExp("item-[!0-9].log");
  assert.equal(re5.test("item-a.log"), true);
  assert.equal(re5.test("item-5.log"), false);
});

test("gitignore parsing: wildcards, directory-only /, negation, anchored /, nested .gitignore", () => {
  const rootRules = parseGitignoreRules(
    [
      "# comment",
      "*.log",
      "!keep.log",
      "build/",
      "/root-only",
      "docs/**/*.tmp",
    ].join("\n"),
    "",
  );

  // Wildcards & negation
  assert.equal(isIgnoredByRules("app.log", false, rootRules), true);
  assert.equal(isIgnoredByRules("sub/app.log", false, rootRules), true);
  assert.equal(isIgnoredByRules("keep.log", false, rootRules), false);
  assert.equal(isIgnoredByRules("sub/keep.log", false, rootRules), false);

  // Directory-only trailing /
  assert.equal(isIgnoredByRules("build", true, rootRules), true);
  assert.equal(isIgnoredByRules("build", false, rootRules), false);
  assert.equal(isIgnoredByRules("build/output.js", false, rootRules), true);

  // Anchored leading /
  assert.equal(isIgnoredByRules("root-only", false, rootRules), true);
  assert.equal(isIgnoredByRules("sub/root-only", false, rootRules), false);

  // ** wildcard
  assert.equal(isIgnoredByRules("docs/a/b/c.tmp", false, rootRules), true);
  assert.equal(isIgnoredByRules("docs/c.tmp", false, rootRules), true);
  assert.equal(isIgnoredByRules("other/c.tmp", false, rootRules), false);

  // Nested .gitignore
  const nestedRules = [
    ...rootRules,
    ...parseGitignoreRules("secret.txt\n!important.log\n", "packages/app"),
  ];
  assert.equal(isIgnoredByRules("packages/app/secret.txt", false, nestedRules), true);
  assert.equal(isIgnoredByRules("packages/other/secret.txt", false, nestedRules), false);
  assert.equal(isIgnoredByRules("packages/app/important.log", false, nestedRules), false);
  assert.equal(isIgnoredByRules("packages/other/important.log", false, nestedRules), true);
});

test("assertPathWithinBoundary rejects traversal, allows nested non-existent, and rejects outside symlinks", async (t) => {
  const root = makeTempDir("codeops-boundary-root-");
  const outside = makeTempDir("codeops-boundary-out-");
  try {
    const insideFile = path.join(root, "existing.txt");
    fs.writeFileSync(insideFile, "ok", "utf8");
    const outsideFile = path.join(outside, "secret.txt");
    fs.writeFileSync(outsideFile, "secret", "utf8");

    // Accepts existing file inside root
    const okExisting = assertPathWithinBoundary("existing.txt", root);
    assert.equal(path.basename(okExisting), "existing.txt");

    // Accepts nested non-existent file inside root
    const okNested = assertPathWithinBoundary("sub/deep/new.ts", root);
    assert.ok(toPosixPath(okNested).endsWith("/sub/deep/new.ts"));

    // Rejects non-existent when allowNonExistent is false
    assert.throws(() =>
      assertPathWithinBoundary("sub/deep/new.ts", root, { allowNonExistent: false }),
    );

    // Rejects ../ escape
    assert.throws(() => assertPathWithinBoundary("../outside.txt", root));
    assert.throws(() => assertPathWithinBoundary(outsideFile, root));

    await t.test("rejects symlink or junction pointing outside root", (st) => {
      const fileLink = path.join(root, "escape-link.txt");
      try {
        fs.symlinkSync(outsideFile, fileLink);
        assert.throws(() => assertPathWithinBoundary(fileLink, root));
        return;
      } catch {
        // File symlinks may require elevation on Windows; try directory junction
      }

      const dirLink = path.join(root, "escape-dir");
      try {
        fs.symlinkSync(outside, dirLink, "junction");
        assert.throws(() => assertPathWithinBoundary(path.join(dirLink, "secret.txt"), root));
        assert.throws(() => assertPathWithinBoundary(path.join(dirLink, "nonexistent.txt"), root));
      } catch {
        st.skip("Symlink/junction creation not permitted on this OS/user");
      }
    });

    await t.test("rejects broken intermediate symlink/junction escape and cyclic symlinks", (st) => {
      const brokenOutsideTarget = path.join(outside, "missing-dir");
      const brokenLink = path.join(root, "broken-link");
      let createdBroken = false;
      try {
        fs.symlinkSync(brokenOutsideTarget, brokenLink, "junction");
        createdBroken = true;
      } catch {
        try {
          fs.symlinkSync(brokenOutsideTarget, brokenLink);
          createdBroken = true;
        } catch {
          st.skip("Symlink/junction creation not permitted on this OS/user");
          return;
        }
      }
      if (createdBroken) {
        assert.throws(
          () => assertPathWithinBoundary(path.join(brokenLink, "new.ts"), root),
          /outside workspace boundary/,
        );
      }

      // Cyclic symlink/junction loop guard (a -> b -> a)
      const loopA = path.join(root, "loop-a");
      const loopB = path.join(root, "loop-b");
      try {
        fs.symlinkSync(loopB, loopA, "junction");
        fs.symlinkSync(loopA, loopB, "junction");
        assert.throws(
          () => assertPathWithinBoundary(path.join(loopA, "nested.ts"), root),
          /Symlink loop/i,
        );
      } catch {
        // If OS rejects creating cyclic junctions directly, skip only the cyclic check
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("decodeTextBuffer & isLikelyBinary & readTextFileSafe handle UTF-8, BOM, UTF-16LE/BE, binary", () => {
  // UTF-8 plain
  const utf8Buf = Buffer.from("hello world\nline2", "utf8");
  assert.equal(isLikelyBinary(utf8Buf), false);
  const d1 = decodeTextBuffer(utf8Buf);
  assert.deepEqual(d1, { text: "hello world\nline2", encoding: "utf-8", hadBom: false });

  // UTF-8 with BOM
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("bom text", "utf8")]);
  assert.equal(isLikelyBinary(utf8Bom), false);
  const d2 = decodeTextBuffer(utf8Bom);
  assert.deepEqual(d2, { text: "bom text", encoding: "utf-8", hadBom: true });

  // UTF-16LE with BOM
  const utf16leBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello16", "utf16le")]);
  assert.equal(isLikelyBinary(utf16leBom), false);
  const d3 = decodeTextBuffer(utf16leBom);
  assert.deepEqual(d3, { text: "hello16", encoding: "utf-16le", hadBom: true });

  // UTF-16BE with BOM
  const lePayload = Buffer.from("hiBE", "utf16le");
  const bePayload = Buffer.alloc(lePayload.length);
  for (let i = 0; i < lePayload.length; i += 2) {
    bePayload[i] = lePayload[i + 1];
    bePayload[i + 1] = lePayload[i];
  }
  const utf16beBom = Buffer.concat([Buffer.from([0xfe, 0xff]), bePayload]);
  assert.equal(isLikelyBinary(utf16beBom), false);
  const d4 = decodeTextBuffer(utf16beBom);
  assert.deepEqual(d4, { text: "hiBE", encoding: "utf-16be", hadBom: true });

  // Binary NUL detection
  const binBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
  assert.equal(isLikelyBinary(binBuf), true);

  // readTextFileSafe on real files
  const tmp = makeTempDir("codeops-read-");
  try {
    const txtPath = path.join(tmp, "sample.txt");
    const binPath = path.join(tmp, "sample.bin");
    fs.writeFileSync(txtPath, "a\nb\nc", "utf8");
    fs.writeFileSync(binPath, binBuf);

    const rOk = readTextFileSafe(txtPath);
    assert.equal(rOk.ok, true);
    if (rOk.ok) {
      assert.deepEqual(rOk.lines, ["a", "b", "c"]);
      assert.equal(rOk.encoding, "utf-8");
    }

    const rBin = readTextFileSafe(binPath);
    assert.equal(rBin.ok, false);
    if (!rBin.ok) assert.equal(rBin.reason, "binary");

    const rLarge = readTextFileSafe(txtPath, 2);
    assert.equal(rLarge.ok, false);
    if (!rLarge.ok) assert.equal(rLarge.reason, "too_large");

    const rMissing = readTextFileSafe(path.join(tmp, "nope.txt"));
    assert.equal(rMissing.ok, false);
    if (!rMissing.ok) assert.equal(rMissing.reason, "not_found");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadAncestorIgnoreRules & walkWorkspaceFiles respect .gitignore, nested .gitignore, and noise filtering", async () => {
  const root = makeTempDir("codeops-walk-");
  try {
    fs.mkdirSync(path.join(root, ".git", "info"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "*.bak\n", "utf8");
    fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n!keep.log\nignored_dir/\n", "utf8");
    fs.mkdirSync(path.join(root, "ignored_dir"), { recursive: true });
    fs.writeFileSync(path.join(root, "ignored_dir", "hidden.ts"), "export const x = 1;", "utf8");
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;", "utf8");

    fs.mkdirSync(path.join(root, "src", "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "index.ts"), "export const a = 1;", "utf8");
    fs.writeFileSync(path.join(root, "src", "sub", ".gitignore"), "local-secret.ts\n", "utf8");
    fs.writeFileSync(path.join(root, "src", "sub", "local-secret.ts"), "export const s = 1;", "utf8");
    fs.writeFileSync(path.join(root, "src", "sub", "util.ts"), "export const u = 1;", "utf8");
    fs.writeFileSync(path.join(root, "debug.log"), "noise", "utf8");
    fs.writeFileSync(path.join(root, "keep.log"), "keep", "utf8");
    fs.writeFileSync(path.join(root, "temp.bak"), "bak", "utf8");
    fs.writeFileSync(path.join(root, "package-lock.json"), "{}", "utf8");

    const rules = loadAncestorIgnoreRules(root);
    assert.ok(rules.length >= 3);

    const files = await walkWorkspaceFiles(root);
    const rels = files.map((f) => f.relPath).sort();
    assert.ok(rels.includes("src/index.ts"));
    assert.ok(rels.includes("src/sub/util.ts"));
    assert.ok(rels.includes("keep.log"));
    assert.equal(rels.includes("debug.log"), false);
    assert.equal(rels.includes("temp.bak"), false);
    assert.equal(rels.includes("ignored_dir/hidden.ts"), false);
    assert.equal(rels.includes("src/sub/local-secret.ts"), false);
    assert.equal(rels.includes("package-lock.json"), false);
    assert.equal(rels.some((r) => r.startsWith("node_modules/")), false);

    const tsOnly = await walkWorkspaceFiles(root, { includeGlobs: ["**/*.ts"] });
    assert.deepEqual(
      tsOnly.map((f) => f.relPath),
      ["src/index.ts", "src/sub/util.ts"],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("detectLanguage recognizes supported extensions and special filenames", () => {
  assert.equal(detectLanguage("src/app.ts"), "ts");
  assert.equal(detectLanguage("src/App.tsx"), "tsx");
  assert.equal(detectLanguage("script.py"), "py");
  assert.equal(detectLanguage("main.go"), "go");
  assert.equal(detectLanguage("lib.rs"), "rs");
  assert.equal(detectLanguage("schema.sql"), "sql");
  assert.equal(detectLanguage("config.yaml"), "yaml");
  assert.equal(detectLanguage("README.md"), "md");
  assert.equal(detectLanguage("Dockerfile"), "dockerfile");
  assert.equal(detectLanguage("docker/Dockerfile.prod"), "dockerfile");
  assert.equal(detectLanguage("Makefile"), "makefile");
  assert.equal(detectLanguage("main.tf"), "tf");
  assert.equal(detectLanguage("player.gd"), "gd");
  assert.equal(detectLanguage("init.lua"), "lua");
  assert.equal(detectLanguage("schema.graphql"), "graphql");
  assert.equal(detectLanguage("service.proto"), "proto");
});

test("extractOutline & formatOutlineText: TypeScript outline and skeleton", () => {
  const tsCode = [
    `import fs from "node:fs";`,
    ``,
    `export interface UserConfig {`,
    `  id: string;`,
    `  name: string;`,
    `}`,
    ``,
    `export class UserService {`,
    `  private cache = new Map<string, UserConfig>();`,
    ``,
    `  async getUser(id: string): Promise<UserConfig | undefined> {`,
    `    const hit = this.cache.get(id);`,
    `    if (hit) {`,
    `      return hit;`,
    `    }`,
    `    return undefined;`,
    `  }`,
    ``,
    `  saveUser(cfg: UserConfig): void {`,
    `    this.cache.set(cfg.id, cfg);`,
    `  }`,
    `}`,
    ``,
    `export async function bootstrap(path: string): Promise<void> {`,
    `  const raw = fs.readFileSync(path, "utf8");`,
    `  console.log(raw.length);`,
    `}`,
  ].join("\n");

  const outline = extractOutline("src/user-service.ts", tsCode, "outline");
  assert.equal(outline.language, "ts");
  assert.equal(outline.totalLines, 27);

  const byName = new Map(outline.symbols.map((s) => [s.name, s]));
  assert.equal(byName.get("UserConfig")?.kind, "interface");
  assert.equal(byName.get("UserConfig")?.exported, true);
  assert.equal(byName.get("UserConfig")?.startLine, 3);
  assert.equal(byName.get("UserConfig")?.endLine, 6);

  assert.equal(byName.get("UserService")?.kind, "class");
  assert.equal(byName.get("UserService")?.startLine, 8);
  assert.equal(byName.get("UserService")?.endLine, 22);

  assert.equal(byName.get("getUser")?.kind, "method");
  assert.equal(byName.get("getUser")?.parent, "UserService");
  assert.equal(byName.get("getUser")?.startLine, 11);
  assert.equal(byName.get("getUser")?.endLine, 17);

  assert.equal(byName.get("saveUser")?.kind, "method");
  assert.equal(byName.get("saveUser")?.parent, "UserService");

  assert.equal(byName.get("bootstrap")?.kind, "function");
  assert.equal(byName.get("bootstrap")?.exported, true);
  assert.equal(byName.get("bootstrap")?.startLine, 24);
  assert.equal(byName.get("bootstrap")?.endLine, 27);

  const formatted = formatOutlineText(outline, "outline");
  assert.ok(formatted.includes("## Outline: src/user-service.ts (27 lines)"));
  assert.ok(formatted.includes("L24-L27 [function]"));

  const skel = extractOutline("src/user-service.ts", tsCode, "skeleton");
  assert.ok(skel.skeleton);
  assert.ok(skel.skeleton.includes(`import fs from "node:fs";`));
  assert.ok(skel.skeleton.includes("UserService"));
  assert.ok(skel.skeleton.includes("getUser"));
  assert.ok(skel.skeleton.includes("bootstrap"));
  assert.ok(skel.skeleton.length < tsCode.length);
});

test("extractOutline: Python outline and skeleton", () => {
  const pyCode = [
    `import os`,
    ``,
    `class Worker:`,
    `    def __init__(self, name: str):`,
    `        self.name = name`,
    ``,
    `    async def run(self, task_id: int) -> bool:`,
    `        if task_id < 0:`,
    `            return False`,
    `        return True`,
    ``,
    `def helper(x: int) -> int:`,
    `    y = x + 1`,
    `    return y * 2`,
  ].join("\n");

  const res = extractOutline("worker.py", pyCode, "skeleton");
  assert.equal(res.language, "py");
  const byName = new Map(res.symbols.map((s) => [s.name, s]));
  assert.equal(byName.get("Worker")?.kind, "class");
  assert.equal(byName.get("Worker")?.startLine, 3);
  assert.equal(byName.get("Worker")?.endLine, 10);
  assert.equal(byName.get("__init__")?.parent, "Worker");
  assert.equal(byName.get("run")?.parent, "Worker");
  assert.equal(byName.get("run")?.startLine, 7);
  assert.equal(byName.get("run")?.endLine, 10);
  assert.equal(byName.get("helper")?.kind, "function");
  assert.equal(byName.get("helper")?.startLine, 12);
  assert.equal(byName.get("helper")?.endLine, 14);
  assert.ok(res.skeleton && res.skeleton.includes("import os") && res.skeleton.includes("def helper"));
});

test("extractOutline: Go, Rust, SQL, YAML, Markdown", () => {
  // Go
  const goCode = [
    `package main`,
    ``,
    `type Server struct {`,
    `  Addr string`,
    `}`,
    ``,
    `func (s *Server) Start() error {`,
    `  return nil`,
    `}`,
    ``,
    `func NewServer(addr string) *Server {`,
    `  return &Server{Addr: addr}`,
    `}`,
  ].join("\n");
  const goRes = extractOutline("server.go", goCode, "skeleton");
  assert.equal(goRes.language, "go");
  assert.ok(goRes.symbols.some((s) => s.name === "Server" && s.kind === "struct"));
  assert.ok(goRes.symbols.some((s) => s.name === "Start" && s.kind === "method" && s.parent === "Server"));
  assert.ok(goRes.symbols.some((s) => s.name === "NewServer" && s.kind === "function" && s.exported === true));
  assert.ok(goRes.skeleton && goRes.skeleton.includes("package main"));
  assert.ok(goRes.skeleton && goRes.skeleton.includes("func (s *Server) Start() error"));
  assert.ok(goRes.skeleton && goRes.skeleton.includes("func NewServer(addr string) *Server"));

  // Rust
  const rsCode = [
    `pub struct Engine {`,
    `    running: bool,`,
    `}`,
    ``,
    `impl Engine {`,
    `    pub fn start(&mut self) {`,
    `        self.running = true;`,
    `    }`,
    `}`,
    ``,
    `pub fn create_engine() -> Engine {`,
    `    Engine { running: false }`,
    `}`,
  ].join("\n");
  const rsRes = extractOutline("engine.rs", rsCode, "skeleton");
  assert.equal(rsRes.language, "rs");
  assert.ok(rsRes.symbols.some((s) => s.name === "Engine" && s.kind === "struct" && s.exported === true));
  assert.ok(rsRes.symbols.some((s) => s.kind === "impl"));
  assert.ok(rsRes.symbols.some((s) => s.name === "start" && s.parent === "Engine"));
  assert.ok(rsRes.symbols.some((s) => s.name === "create_engine" && s.kind === "function"));
  assert.ok(rsRes.skeleton && rsRes.skeleton.includes("pub fn create_engine"));

  // SQL
  const sqlCode = [
    `CREATE TABLE users (`,
    `  id SERIAL PRIMARY KEY,`,
    `  email TEXT NOT NULL`,
    `);`,
    ``,
    `CREATE OR REPLACE VIEW active_users AS`,
    `SELECT * FROM users;`,
    ``,
    `CREATE FUNCTION get_user_count() RETURNS INTEGER AS $$`,
    `BEGIN`,
    `  RETURN (SELECT COUNT(*) FROM users);`,
    `END;`,
    `$$ LANGUAGE plpgsql;`,
  ].join("\n");
  const sqlRes = extractOutline("schema.sql", sqlCode, "skeleton");
  assert.equal(sqlRes.language, "sql");
  assert.ok(sqlRes.symbols.some((s) => s.name === "users" && s.kind === "table" && s.startLine === 1 && s.endLine === 4));
  assert.ok(sqlRes.symbols.some((s) => s.name === "active_users" && s.kind === "view"));
  assert.ok(sqlRes.symbols.some((s) => s.name === "get_user_count" && s.kind === "function" && s.endLine === 13));
  assert.ok(sqlRes.skeleton && sqlRes.skeleton.includes("CREATE TABLE users"));

  // YAML
  const yamlCode = [
    `name: ci`,
    `on:`,
    `  push:`,
    `    branches: [main]`,
    `jobs:`,
    `  test:`,
    `    runs-on: ubuntu-latest`,
  ].join("\n");
  const yamlRes = extractOutline(".github/workflows/ci.yml", yamlCode, "skeleton");
  assert.equal(yamlRes.language, "yml");
  assert.deepEqual(
    yamlRes.symbols.map((s) => s.name),
    ["name", "on", "jobs"],
  );
  assert.ok(yamlRes.skeleton && yamlRes.skeleton.includes("jobs:"));

  // Markdown
  const mdCode = [
    `# Project Title`,
    `Intro paragraph.`,
    `## Installation`,
    `\`\`\`bash`,
    `# not a heading`,
    `npm install`,
    `\`\`\``,
    `## Usage`,
    `Run it.`,
  ].join("\n");
  const mdRes = extractOutline("README.md", mdCode, "skeleton");
  assert.equal(mdRes.language, "md");
  assert.deepEqual(
    mdRes.symbols.map((s) => s.name),
    ["Project Title", "Installation", "Usage"],
  );
  assert.ok(mdRes.skeleton && mdRes.skeleton.includes("## Usage"));
});
