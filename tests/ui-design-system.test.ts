import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  CODEMODE_DESIGN_TOKENS,
  renderSharedUiHelpers,
  renderSharedUiStyles,
} from "../src/mcp-gateway/ui-design-system.ts";
import { renderExecuteCardHtml } from "../src/mcp-gateway/execute-card-ui.ts";
import { renderInspectorHtml } from "../src/mcp-gateway/inspector-ui.ts";

test("CODEMODE_DESIGN_TOKENS aligns with canonical assets/design-tokens.json when present", () => {
  const canonicalPath = path.resolve(process.cwd(), "assets/design-tokens.json");
  let raw: string | null = null;
  try {
    raw = readFileSync(canonicalPath, "utf8");
  } catch {
    // Worktree may not contain untracked assets/ folder; verify token invariants directly.
  }

  if (raw) {
    const parsed = JSON.parse(raw) as {
      themes: { dark: Record<string, string>; light: Record<string, string> };
    };
    assert.equal(CODEMODE_DESIGN_TOKENS.dark.bg, parsed.themes.dark.bg);
    assert.equal(CODEMODE_DESIGN_TOKENS.dark.surface, parsed.themes.dark.surface);
    assert.equal(CODEMODE_DESIGN_TOKENS.dark.ink, parsed.themes.dark.ink);
    assert.equal(CODEMODE_DESIGN_TOKENS.light.bg, parsed.themes.light.bg);
    assert.equal(CODEMODE_DESIGN_TOKENS.light.surface, parsed.themes.light.surface);
    assert.equal(CODEMODE_DESIGN_TOKENS.light.accent, parsed.themes.light.accent);
  } else {
    assert.equal(CODEMODE_DESIGN_TOKENS.dark.bg, "#0a0a0a");
    assert.equal(CODEMODE_DESIGN_TOKENS.dark.surface, "#151515");
    assert.equal(CODEMODE_DESIGN_TOKENS.light.accent, "#b11226");
  }
});

test("renderSharedUiStyles provides Astryx spacing, concentric radii, focus-visible, and tabular-nums", () => {
  const css = renderSharedUiStyles();
  assert.match(css, /@layer reset, tokens, layout, components;/);
  assert.match(css, /--space-1:\s*0\.25rem/);
  assert.match(css, /--space-4:\s*1rem/);
  assert.match(css, /--radius-inner:\s*4px/);
  assert.match(css, /--radius-element:\s*8px/);
  assert.match(css, /--radius-container:\s*12px/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /light-dark\(/);
  assert.doesNotMatch(css, /https?:\/\//i, "Zero external CDN URLs");
});

test("renderSharedUiHelpers handles unified status mapping and stays strictly XSS-safe", () => {
  const js = renderSharedUiHelpers();
  assert.match(js, /PENDING_CONFIRMATION/);
  assert.match(js, /PENDING_APPROVAL/);
  assert.match(js, /applyHostContext/);
  assert.match(js, /wireCopyButton/);
  assert.doesNotMatch(js, /\binnerHTML\b/);
});

test("both inspector-ui and execute-card-ui consume the unified design system without innerHTML", () => {
  const inspector = renderInspectorHtml();
  const card = renderExecuteCardHtml();

  for (const html of [inspector, card]) {
    assert.match(html, /--space-3:\s*0\.75rem/);
    assert.match(html, /--radius-container:\s*12px/);
    assert.match(html, /:focus-visible/);
    assert.match(html, /statusToVariant/);
    assert.doesNotMatch(html, /\binnerHTML\b/);
    assert.doesNotMatch(html, /<script[^>]+src\s*=\s*["']https?:/i);
    assert.doesNotMatch(html, /<link[^>]+href\s*=\s*["']https?:/i);
  }
});
