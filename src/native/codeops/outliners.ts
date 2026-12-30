import path from "node:path";

export interface OutlineSymbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  signature: string;
  parent?: string;
  exported?: boolean;
}

export interface OutlineResult {
  path: string;
  language: string;
  totalLines: number;
  symbols: OutlineSymbol[];
  skeleton?: string;
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
  js: "js",
  jsx: "jsx",
  mjs: "mjs",
  cjs: "cjs",
  py: "py",
  pyi: "py",
  go: "go",
  rs: "rs",
  c: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  h: "h",
  hpp: "hpp",
  hh: "hpp",
  hxx: "hpp",
  cs: "cs",
  java: "java",
  kt: "kt",
  kts: "kt",
  swift: "swift",
  html: "html",
  htm: "html",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  css: "css",
  less: "css",
  scss: "scss",
  sass: "scss",
  sql: "sql",
  yaml: "yaml",
  yml: "yml",
  json: "json",
  toml: "toml",
  sh: "sh",
  zsh: "sh",
  bash: "bash",
  ps1: "ps1",
  psm1: "ps1",
  psd1: "ps1",
  mk: "makefile",
  dockerfile: "dockerfile",
  md: "md",
  markdown: "md",
  mdx: "md",
  proto: "proto",
  graphql: "graphql",
  gql: "graphql",
  tf: "tf",
  tfvars: "tf",
  hcl: "tf",
  gd: "gd",
  lua: "lua",
};

export function detectLanguage(filePath: string): string {
  const norm = filePath.replace(/\\/g, "/");
  const base = path.posix.basename(norm).toLowerCase();

  if (base === "dockerfile" || base.startsWith("dockerfile.") || base.endsWith(".dockerfile")) {
    return "dockerfile";
  }
  if (base === "makefile" || base === "gnumakefile") {
    return "makefile";
  }

  const ext = path.posix.extname(base).slice(1);
  return EXT_TO_LANG[ext] ?? "text";
}

function cleanSignature(raw: string): string {
  return raw
    .trim()
    .replace(/\s*\{\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Finds the 0-based ending line index of a brace-delimited block starting at `startIdx`,
 * ignoring braces inside string literals, template literals, and comments.
 */
function findBraceBlockEnd(lines: string[], startIdx: number): number {
  let depth = 0;
  let seenOpen = false;
  let inBlockComment = false;
  let quote: string | null = null;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    let j = 0;
    while (j < line.length) {
      const ch = line[j];
      const next = line[j + 1];

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          j += 2;
          continue;
        }
        j++;
        continue;
      }

      if (quote) {
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        j++;
        continue;
      }

      if (ch === "/" && next === "/") {
        break;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        j += 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        j++;
        continue;
      }

      if (ch === "{") {
        depth++;
        seenOpen = true;
      } else if (ch === "}") {
        depth--;
        if (seenOpen && depth <= 0) {
          return i;
        }
      }
      j++;
    }

    // Single-line statement without braces (e.g., `type Foo = string;`)
    if (!seenOpen && line.trimEnd().endsWith(";")) {
      return i;
    }
  }
  return startIdx;
}

function getIndentWidth(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") width += 1;
    else if (line[i] === "\t") width += 4;
    else break;
  }
  return width;
}

function findIndentBlockEnd(lines: string[], startIdx: number, baseIndent: number): number {
  let lastNonBlank = startIdx;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      continue;
    }
    const indent = getIndentWidth(lines[i]);
    if (indent <= baseIndent) {
      break;
    }
    lastNonBlank = i;
  }
  return lastNonBlank;
}

const JS_CONTROL_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "catch",
  "try",
  "finally",
  "return",
  "throw",
  "new",
  "typeof",
  "await",
  "yield",
  "delete",
  "void",
]);

function extractTsJsOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const containerStack: Array<{ name: string; endIdx: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    while (containerStack.length > 0 && i > containerStack[containerStack.length - 1].endIdx) {
      containerStack.pop();
    }

    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }

    const currentContainer = containerStack[containerStack.length - 1];

    if (!currentContainer) {
      const exported = /^export\s+/.test(trimmed);
      const body = trimmed.replace(/^export\s+(?:default\s+)?(?:declare\s+)?/, "");

      // Class
      let m = body.match(/^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/);
      if (m) {
        const endIdx = findBraceBlockEnd(lines, i);
        symbols.push({
          name: m[1],
          kind: "class",
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: cleanSignature(trimmed),
          exported,
        });
        containerStack.push({ name: m[1], endIdx });
        continue;
      }

      // Interface
      m = body.match(/^interface\s+([A-Za-z_$][\w$]*)/);
      if (m) {
        const endIdx = findBraceBlockEnd(lines, i);
        symbols.push({
          name: m[1],
          kind: "interface",
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: cleanSignature(trimmed),
          exported,
        });
        continue;
      }

      // Enum
      m = body.match(/^(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/);
      if (m) {
        const endIdx = findBraceBlockEnd(lines, i);
        symbols.push({
          name: m[1],
          kind: "enum",
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: cleanSignature(trimmed),
          exported,
        });
        continue;
      }

      // Type alias
      m = body.match(/^type\s+([A-Za-z_$][\w$]*)\b/);
      if (m) {
        const endIdx = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : i;
        symbols.push({
          name: m[1],
          kind: "type",
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: cleanSignature(trimmed),
          exported,
        });
        continue;
      }

      // Namespace
      m = body.match(/^namespace\s+([A-Za-z_$][\w$]*)/);
      if (m) {
        const endIdx = findBraceBlockEnd(lines, i);
        symbols.push({
          name: m[1],
          kind: "namespace",
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: cleanSignature(trimmed),
          exported,
        });
        containerStack.push({ name: m[1], endIdx });
        continue;
      }

      // Function declaration
      m = body.match(/^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/);
      if (m) {
        const endIdx = findBraceBlockEnd(lines, i);
        symbols.push({
          name: m[1],
          kind: "function",
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: cleanSignature(trimmed),
          exported,
        });
        i = endIdx;
        continue;
      }

      // Top-level arrow/function expression const/let/var
      m = body.match(
        /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>|^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/,
      );
      if (m) {
        const name = m[1] || m[2];
        const endIdx = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : i;
        symbols.push({
          name,
          kind: "function",
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: cleanSignature(trimmed),
          exported,
        });
        i = endIdx;
        continue;
      }
    } else {
      // Inside a class/namespace: detect methods
      const m = trimmed.match(
        /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$#][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/,
      );
      if (m && !JS_CONTROL_KEYWORDS.has(m[1])) {
        const endIdx = findBraceBlockEnd(lines, i);
        symbols.push({
          name: m[1],
          kind: "method",
          startLine: i + 1,
          endLine: endIdx + 1,
          signature: cleanSignature(trimmed),
          parent: currentContainer.name,
        });
        i = endIdx;
      }
    }
  }

  return symbols;
}

function extractPythonOutline(lines: string[], isGdScript = false): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const classStack: Array<{ name: string; indent: number; endIdx: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = getIndentWidth(line);
    while (
      classStack.length > 0 &&
      (i > classStack[classStack.length - 1].endIdx ||
        indent <= classStack[classStack.length - 1].indent)
    ) {
      classStack.pop();
    }

    const classMatch = trimmed.match(/^class\s+([A-Za-z_]\w*)/);
    if (classMatch) {
      const endIdx = findIndentBlockEnd(lines, i, indent);
      symbols.push({
        name: classMatch[1],
        kind: "class",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: trimmed.replace(/:$/, ""),
      });
      classStack.push({ name: classMatch[1], indent, endIdx });
      continue;
    }

    const fnRegex = isGdScript
      ? /^(?:static\s+)?func\s+([A-Za-z_]\w*)\s*\(/
      : /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;
    const fnMatch = trimmed.match(fnRegex);
    if (fnMatch) {
      const endIdx = findIndentBlockEnd(lines, i, indent);
      const parent = classStack[classStack.length - 1]?.name;
      symbols.push({
        name: fnMatch[1],
        kind: parent ? "method" : "function",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: trimmed.replace(/:$/, ""),
        parent,
      });
    }
  }

  return symbols;
}

function extractGoOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("//")) continue;

    // Method: func (r *Recv) Name(...)
    let m = trimmed.match(/^func\s+\(\s*(?:\w+\s+)?\*?([A-Za-z_]\w*)\s*\)\s+([A-Za-z_]\w*)\s*\(/);
    if (m) {
      const endIdx = findBraceBlockEnd(lines, i);
      symbols.push({
        name: m[2],
        kind: "method",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
        parent: m[1],
        exported: /^[A-Z]/.test(m[2]),
      });
      i = endIdx;
      continue;
    }

    // Function: func Name(...)
    m = trimmed.match(/^func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/);
    if (m) {
      const endIdx = findBraceBlockEnd(lines, i);
      symbols.push({
        name: m[1],
        kind: "function",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
        exported: /^[A-Z]/.test(m[1]),
      });
      i = endIdx;
      continue;
    }

    // Type struct / interface / alias
    m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/);
    if (m) {
      const endIdx = findBraceBlockEnd(lines, i);
      symbols.push({
        name: m[1],
        kind: m[2],
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
        exported: /^[A-Z]/.test(m[1]),
      });
      i = endIdx;
      continue;
    }

    m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+/);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "type",
        startLine: i + 1,
        endLine: i + 1,
        signature: cleanSignature(trimmed),
        exported: /^[A-Z]/.test(m[1]),
      });
    }
  }
  return symbols;
}

function extractRustOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const implStack: Array<{ name: string; endIdx: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    while (implStack.length > 0 && i > implStack[implStack.length - 1].endIdx) {
      implStack.pop();
    }

    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#[")) continue;

    const exported = /^pub(?:\([^)]*\))?\s+/.test(trimmed);
    const body = trimmed.replace(/^pub(?:\([^)]*\))?\s+/, "");

    let m = body.match(/^(struct|enum|trait|mod)\s+([A-Za-z_]\w*)/);
    if (m) {
      const endIdx = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : i;
      symbols.push({
        name: m[2],
        kind: m[1] === "mod" ? "module" : m[1],
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
        exported,
      });
      if (m[1] === "trait" && trimmed.includes("{")) {
        implStack.push({ name: m[2], endIdx });
      }
      continue;
    }

    // impl [Trait for] TypeName
    m = body.match(/^impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<>]*\s+for\s+)?([A-Za-z_]\w*)/);
    if (m) {
      const endIdx = findBraceBlockEnd(lines, i);
      symbols.push({
        name: m[1],
        kind: "impl",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
      });
      implStack.push({ name: m[1], endIdx });
      continue;
    }

    // fn
    m = body.match(/^(?:(?:const|async|unsafe)\s+)*fn\s+([A-Za-z_]\w*)/);
    if (m) {
      const endIdx = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : i;
      const parent = implStack[implStack.length - 1]?.name;
      symbols.push({
        name: m[1],
        kind: parent ? "method" : "function",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
        parent,
        exported,
      });
      if (trimmed.includes("{")) {
        i = endIdx;
      }
    }
  }
  return symbols;
}

function extractCFamilyOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const containerStack: Array<{ name: string; endIdx: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    while (containerStack.length > 0 && i > containerStack[containerStack.length - 1].endIdx) {
      containerStack.pop();
    }

    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }

    const exported = /^(?:public|export)\s+/.test(trimmed);
    let m = trimmed.match(
      /^(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|data|partial|export)\s+)*(class|struct|interface|enum|protocol|extension|namespace|record|object)\s+([A-Za-z_]\w*)/,
    );
    if (m) {
      const endIdx = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : i;
      symbols.push({
        name: m[2],
        kind: m[1],
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
        exported,
      });
      if (trimmed.includes("{")) {
        containerStack.push({ name: m[2], endIdx });
      }
      continue;
    }

    // Kotlin/Swift fun/func or C/Java/C# method/function
    m = trimmed.match(/^(?:(?:public|private|protected|internal|override|open|static|suspend|mutating|async|inline)\s+)*(?:fun|func)\s+([A-Za-z_]\w*)\s*\(/);
    if (m) {
      const endIdx = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : i;
      const parent = containerStack[containerStack.length - 1]?.name;
      symbols.push({
        name: m[1],
        kind: parent ? "method" : "function",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
        parent,
        exported,
      });
      if (trimmed.includes("{")) i = endIdx;
      continue;
    }

    m = trimmed.match(
      /^(?:(?:public|private|protected|internal|static|virtual|override|async|extern|inline|constexpr)\s+)*[A-Za-z_][\w<>,\s*&:\[\]?]*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?\{/,
    );
    if (m && !JS_CONTROL_KEYWORDS.has(m[1])) {
      const endIdx = findBraceBlockEnd(lines, i);
      const parent = containerStack[containerStack.length - 1]?.name;
      symbols.push({
        name: m[1],
        kind: parent ? "method" : "function",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
        parent,
        exported,
      });
      i = endIdx;
    }
  }
  return symbols;
}

function extractSqlOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("--")) continue;

    const m = trimmed.match(
      /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:UNIQUE\s+)?(?:MATERIALIZED\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE|TRIGGER|INDEX|TYPE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`[]?[\w]+["`\]]?\.)?["`[]?([A-Za-z_][\w$]*)["`\]]?/i,
    );
    if (m) {
      let endIdx = i;
      let inDollarQuote = false;
      for (let j = i; j < lines.length; j++) {
        const line = lines[j];
        const dollarMatches = line.match(/\$\$/g);
        if (dollarMatches) {
          for (let k = 0; k < dollarMatches.length; k++) {
            inDollarQuote = !inDollarQuote;
          }
        }
        if (!inDollarQuote && line.includes(";")) {
          endIdx = j;
          break;
        }
        endIdx = j;
      }

      symbols.push({
        name: m[2],
        kind: m[1].toLowerCase(),
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
      });
      i = endIdx;
    }
  }
  return symbols;
}

function extractYamlOutline(lines: string[]): OutlineSymbol[] {
  const keys: Array<{ name: string; startIdx: number; signature: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith(" ") || line.startsWith("\t") || line.startsWith("#") || line === "---") {
      continue;
    }
    const m = line.match(/^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:/);
    if (m) {
      const name = m[1].replace(/^["']|["']$/g, "");
      keys.push({ name, startIdx: i, signature: line.trim() });
    }
  }

  return keys.map((k, idx) => {
    const nextStart = idx + 1 < keys.length ? keys[idx + 1].startIdx : lines.length;
    let endIdx = k.startIdx;
    for (let j = nextStart - 1; j >= k.startIdx; j--) {
      if (lines[j].trim()) {
        endIdx = j;
        break;
      }
    }
    return {
      name: k.name,
      kind: "key",
      startLine: k.startIdx + 1,
      endLine: endIdx + 1,
      signature: k.signature,
    };
  });
}

function extractMarkdownOutline(lines: string[]): OutlineSymbol[] {
  const headings: Array<{ name: string; level: number; startIdx: number; signature: string }> = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const m = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (m) {
      headings.push({
        name: m[2].trim(),
        level: m[1].length,
        startIdx: i,
        signature: `${m[1]} ${m[2].trim()}`,
      });
    }
  }

  return headings.map((h, idx) => {
    let endIdx = lines.length - 1;
    for (let k = idx + 1; k < headings.length; k++) {
      if (headings[k].level <= h.level) {
        endIdx = headings[k].startIdx - 1;
        break;
      }
    }
    while (endIdx > h.startIdx && !lines[endIdx].trim()) {
      endIdx--;
    }
    return {
      name: h.name,
      kind: `h${h.level}`,
      startLine: h.startIdx + 1,
      endLine: Math.max(h.startIdx, endIdx) + 1,
      signature: h.signature,
    };
  });
}

function extractDockerfileOutline(lines: string[]): OutlineSymbol[] {
  const stages: Array<{ name: string; startIdx: number; signature: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const m = trimmed.match(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i);
    if (m) {
      stages.push({
        name: m[2] ?? m[1],
        startIdx: i,
        signature: trimmed,
      });
    }
  }
  return stages.map((s, idx) => ({
    name: s.name,
    kind: "stage",
    startLine: s.startIdx + 1,
    endLine: (idx + 1 < stages.length ? stages[idx + 1].startIdx : lines.length),
    signature: s.signature,
  }));
}

function extractMakefileOutline(lines: string[]): OutlineSymbol[] {
  const targets: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.startsWith("\t") || line.startsWith("#")) continue;
    const m = line.match(/^([A-Za-z0-9_./-]+)\s*:(?!=)/);
    if (m && m[1] !== ".PHONY") {
      let endIdx = i;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].startsWith("\t") || !lines[j].trim()) {
          if (lines[j].trim()) endIdx = j;
        } else {
          break;
        }
      }
      targets.push({
        name: m[1],
        kind: "target",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: line.trim(),
      });
    }
  }
  return targets;
}

function extractShellOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = trimmed.match(/^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{|^function\s+([A-Za-z_][\w-]*)\s*\{/);
    if (m) {
      const name = m[1] || m[2];
      const endIdx = findBraceBlockEnd(lines, i);
      symbols.push({
        name,
        kind: "function",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: cleanSignature(trimmed),
      });
      i = endIdx;
    }
  }
  return symbols;
}

function extractJsonOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^  "([^"]+)"\s*:/);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "key",
        startLine: i + 1,
        endLine: i + 1,
        signature: lines[i].trim(),
      });
    }
  }
  return symbols;
}

function extractTomlOutline(lines: string[]): OutlineSymbol[] {
  const sections: Array<{ name: string; startIdx: number; signature: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const m = trimmed.match(/^\[\[?([^\]]+)\]\]?$/);
    if (m) {
      sections.push({ name: m[1].trim(), startIdx: i, signature: trimmed });
    }
  }
  return sections.map((s, idx) => ({
    name: s.name,
    kind: "section",
    startLine: s.startIdx + 1,
    endLine: idx + 1 < sections.length ? sections[idx + 1].startIdx : lines.length,
    signature: s.signature,
  }));
}

function extractMarkupOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const m = trimmed.match(/^<(script|template|style)\b[^>]*>/i);
    if (m) {
      const tag = m[1].toLowerCase();
      let endIdx = i;
      const closeRe = new RegExp(`</${tag}>`, "i");
      for (let j = i; j < lines.length; j++) {
        if (closeRe.test(lines[j])) {
          endIdx = j;
          break;
        }
      }
      symbols.push({
        name: tag,
        kind: "block",
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: trimmed,
      });
      if (tag === "script" && endIdx > i + 1) {
        const innerSymbols = extractTsJsOutline(lines.slice(i + 1, endIdx));
        for (const sym of innerSymbols) {
          symbols.push({
            ...sym,
            startLine: sym.startLine + i + 1,
            endLine: sym.endLine + i + 1,
          });
        }
      }
      i = endIdx;
    }
  }
  return symbols;
}

function extractCssOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("/*") || trimmed.startsWith("//") || line.startsWith(" ") || line.startsWith("\t")) {
      continue;
    }
    if (trimmed.includes("{")) {
      const endIdx = findBraceBlockEnd(lines, i);
      const name = cleanSignature(trimmed);
      const kind = trimmed.startsWith("@") ? "at-rule" : "selector";
      symbols.push({
        name,
        kind,
        startLine: i + 1,
        endLine: endIdx + 1,
        signature: name,
      });
      i = endIdx;
    }
  }
  return symbols;
}

function extractProtoGraphqlTfLua(lines: string[], lang: string): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
      continue;
    }
    if (lang === "proto") {
      const m = trimmed.match(/^(message|service|enum|rpc)\s+([A-Za-z_]\w*)/);
      if (m) {
        const endIdx = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : i;
        symbols.push({ name: m[2], kind: m[1], startLine: i + 1, endLine: endIdx + 1, signature: cleanSignature(trimmed) });
      }
    } else if (lang === "graphql") {
      const m = trimmed.match(/^(type|interface|input|enum|union|scalar|query|mutation)\s+([A-Za-z_]\w*)/);
      if (m) {
        const endIdx = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : i;
        symbols.push({ name: m[2], kind: m[1], startLine: i + 1, endLine: endIdx + 1, signature: cleanSignature(trimmed) });
      }
    } else if (lang === "tf") {
      const m = trimmed.match(/^(resource|data|module|variable|output|locals|provider)\s+(?:"([^"]+)"(?:\s+"([^"]+)")?)?/);
      if (m) {
        const endIdx = findBraceBlockEnd(lines, i);
        const name = m[3] ? `${m[2]}.${m[3]}` : (m[2] ?? m[1]);
        symbols.push({ name, kind: m[1], startLine: i + 1, endLine: endIdx + 1, signature: cleanSignature(trimmed) });
        i = endIdx;
      }
    } else if (lang === "lua") {
      const m = trimmed.match(/^(?:local\s+)?function\s+([A-Za-z_][\w.:]*)\s*\(/);
      if (m) {
        let endIdx = i;
        for (let j = i + 1; j < lines.length; j++) {
          if (/^end\b/.test(lines[j].trim())) {
            endIdx = j;
            break;
          }
        }
        symbols.push({ name: m[1], kind: "function", startLine: i + 1, endLine: endIdx + 1, signature: trimmed });
      }
    }
  }
  return symbols;
}

function collectPreambleLines(lines: string[], lang: string): string[] {
  const preamble: string[] = [];
  for (let i = 0; i < Math.min(lines.length, 60); i++) {
    const trimmed = lines[i].trim();
    if (
      (lang === "ts" || lang === "tsx" || lang === "js" || lang === "jsx" || lang === "mjs" || lang === "cjs") &&
      (trimmed.startsWith("import ") || trimmed.startsWith("export type ") || trimmed.startsWith("export {"))
    ) {
      preamble.push(lines[i]);
    } else if (lang === "py" && (trimmed.startsWith("import ") || trimmed.startsWith("from "))) {
      preamble.push(lines[i]);
    } else if (lang === "go" && (trimmed.startsWith("package ") || trimmed.startsWith("import "))) {
      preamble.push(lines[i]);
    } else if (lang === "rs" && trimmed.startsWith("use ")) {
      preamble.push(lines[i]);
    }
  }
  return preamble;
}

function buildSkeleton(lines: string[], lang: string, symbols: OutlineSymbol[]): string {
  const out: string[] = [];
  const preamble = collectPreambleLines(lines, lang);
  if (preamble.length > 0) {
    out.push(...preamble, "");
  }

  if (lang === "py" || lang === "gd") {
    const childrenByParent = new Map<string, OutlineSymbol[]>();
    for (const s of symbols) {
      if (s.parent) {
        const list = childrenByParent.get(s.parent) ?? [];
        list.push(s);
        childrenByParent.set(s.parent, list);
      }
    }
    for (const s of symbols) {
      if (s.parent) continue;
      if (s.kind === "class") {
        out.push(`${s.signature}:`);
        const children = childrenByParent.get(s.name) ?? [];
        if (children.length === 0) {
          out.push("    ...");
        } else {
          for (const c of children) {
            out.push(`    ${c.signature}: ...`);
          }
        }
      } else {
        out.push(`${s.signature}: ...`);
      }
    }
    return out.join("\n").trim();
  }

  if (lang === "yaml" || lang === "yml" || lang === "md" || lang === "toml" || lang === "dockerfile" || lang === "makefile") {
    for (const s of symbols) {
      out.push(`${s.signature}  # L${s.startLine}-L${s.endLine}`);
    }
    return out.join("\n").trim();
  }

  if (lang === "sql") {
    for (const s of symbols) {
      out.push(`${s.signature} ...;`);
    }
    return out.join("\n").trim();
  }

  // Brace-based languages
  const emitted = new Set<OutlineSymbol>();
  for (const s of symbols) {
    if (emitted.has(s)) continue;
    // Skip child symbols that are nested inside an enclosing parent block (they are emitted under that parent)
    if (
      s.parent &&
      symbols.some(
        (p) =>
          p !== s &&
          p.name === s.parent &&
          s.startLine > p.startLine &&
          s.endLine <= p.endLine,
      )
    ) {
      continue;
    }

    const children = symbols.filter(
      (c) => c !== s && c.parent === s.name && c.startLine > s.startLine && c.endLine <= s.endLine,
    );
    if (children.length > 0) {
      out.push(`${s.signature} {`);
      for (const c of children) {
        emitted.add(c);
        out.push(`  ${c.signature} { ... }`);
      }
      out.push("}");
    } else if (s.endLine > s.startLine) {
      out.push(`${s.signature} { ... }`);
    } else {
      out.push(s.signature);
    }
    emitted.add(s);
  }

  return out.join("\n").trim();
}

export function extractOutline(
  filePath: string,
  content: string,
  mode: "outline" | "skeleton" = "outline",
): OutlineResult {
  const language = detectLanguage(filePath);
  const lines = content.split(/\r?\n/);
  let symbols: OutlineSymbol[];

  switch (language) {
    case "ts":
    case "tsx":
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      symbols = extractTsJsOutline(lines);
      break;
    case "py":
      symbols = extractPythonOutline(lines, false);
      break;
    case "gd":
      symbols = extractPythonOutline(lines, true);
      break;
    case "go":
      symbols = extractGoOutline(lines);
      break;
    case "rs":
      symbols = extractRustOutline(lines);
      break;
    case "c":
    case "cpp":
    case "h":
    case "hpp":
    case "cs":
    case "java":
    case "kt":
    case "swift":
      symbols = extractCFamilyOutline(lines);
      break;
    case "sql":
      symbols = extractSqlOutline(lines);
      break;
    case "yaml":
    case "yml":
      symbols = extractYamlOutline(lines);
      break;
    case "md":
      symbols = extractMarkdownOutline(lines);
      break;
    case "dockerfile":
      symbols = extractDockerfileOutline(lines);
      break;
    case "makefile":
      symbols = extractMakefileOutline(lines);
      break;
    case "sh":
    case "bash":
    case "ps1":
      symbols = extractShellOutline(lines);
      break;
    case "json":
      symbols = extractJsonOutline(lines);
      break;
    case "toml":
      symbols = extractTomlOutline(lines);
      break;
    case "html":
    case "vue":
    case "svelte":
    case "astro":
      symbols = extractMarkupOutline(lines);
      break;
    case "css":
    case "scss":
      symbols = extractCssOutline(lines);
      break;
    case "proto":
    case "graphql":
    case "tf":
    case "lua":
      symbols = extractProtoGraphqlTfLua(lines, language);
      break;
    default:
      symbols = [];
      break;
  }

  const result: OutlineResult = {
    path: filePath,
    language,
    totalLines: lines.length,
    symbols,
  };

  if (mode === "skeleton") {
    result.skeleton = buildSkeleton(lines, language, symbols);
  }

  return result;
}

export function formatOutlineText(
  result: OutlineResult,
  mode: "outline" | "skeleton" = "outline",
): string {
  if (mode === "skeleton" && result.skeleton !== undefined) {
    return `## Skeleton: ${result.path} (${result.totalLines} lines)\n${result.skeleton}`;
  }

  const header = `## Outline: ${result.path} (${result.totalLines} lines)`;
  if (result.symbols.length === 0) {
    return `${header}\n(no symbols found)`;
  }

  const rows = result.symbols.map((sym) => {
    const prefix = sym.parent ? `  ` : "";
    const qualified = sym.parent ? `${sym.parent}.${sym.signature}` : sym.signature;
    return `${prefix}L${sym.startLine}-L${sym.endLine} [${sym.kind}] ${qualified}`;
  });

  return `${header}\n${rows.join("\n")}`;
}
