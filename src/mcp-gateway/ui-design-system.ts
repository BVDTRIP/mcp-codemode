/**
 * Shared zero-bundle MCP App design system for CodeMode UI surfaces.
 *
 * Anchored to:
 * - assets/design-tokens.json ("The product performs — Black and crimson")
 * - Astryx foundations (semantic color tokens, 4px rem spacing, concentric radius, StatusDot)
 * - Impeccable craft-floor (WCAG AA contrast, :focus-visible, tabular-nums, reduced noise)
 */

export const CODEMODE_DESIGN_TOKENS = {
  direction: "product-performs",
  light: {
    bg: "#ffffff",
    surface: "#f3f3f1",
    surfaceElevated: "#e8e8e5",
    ink: "#0a0a0a",
    secondary: "#3f3f3f",
    muted: "#5c5c5c",
    border: "#d4d4d0",
    borderSubtle: "#e6e6e2",
    accent: "#b11226",
    accentBright: "#991021",
    info: "#0369a1",
    ok: "#15803d",
    warn: "#b45309",
    danger: "#b91c1c",
  },
  dark: {
    bg: "#0a0a0a",
    surface: "#151515",
    surfaceElevated: "#1f1f1f",
    ink: "#efefef",
    secondary: "#b8b8b8",
    muted: "#8c8c8c",
    border: "#2a2a2a",
    borderSubtle: "#222222",
    accent: "#d4263b",
    accentBright: "#e5485b",
    info: "#38bdf8",
    ok: "#4ade80",
    warn: "#fbbf24",
    danger: "#f87171",
  },
  typography: {
    sans: "'Hanken Grotesk', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
    mono: "'JetBrains Mono', 'Cascadia Code', 'SFMono-Regular', Menlo, Consolas, monospace",
  },
} as const;

export function renderSharedUiStyles(): string {
  const l = CODEMODE_DESIGN_TOKENS.light;
  const d = CODEMODE_DESIGN_TOKENS.dark;

  return `@layer reset, tokens, layout, components;

@layer reset {
  *, *::before, *::after { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: var(--font-sans);
    font-size: var(--text-base);
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  pre, code { font-family: var(--font-mono); }
  pre {
    margin: 0;
    font-size: var(--text-sm);
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-word;
  }
  :where(button, input, summary, [tabindex]):focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
  }
}

@layer tokens {
  :root {
    color-scheme: light dark;

    /* Surface & Ink — host MCP CSS variables with canonical product-performs fallbacks */
    --bg: var(--color-background-primary, light-dark(${l.bg}, ${d.bg}));
    --surface: var(--color-background-secondary, light-dark(${l.surface}, ${d.surface}));
    --surface-alt: var(--color-background-tertiary, light-dark(${l.surfaceElevated}, ${d.surfaceElevated}));
    --fg: var(--color-text-primary, light-dark(${l.ink}, ${d.ink}));
    --fg-secondary: var(--color-text-secondary, light-dark(${l.secondary}, ${d.secondary}));
    --fg-muted: var(--color-text-tertiary, light-dark(${l.muted}, ${d.muted}));
    --border: var(--color-border-primary, light-dark(${l.border}, ${d.border}));
    --border-subtle: var(--color-border-secondary, light-dark(${l.borderSubtle}, ${d.borderSubtle}));

    /* Semantic Status & Brand Accent */
    --brand-accent: light-dark(${l.accent}, ${d.accent});
    --accent: var(--color-text-info, light-dark(${l.info}, ${d.info}));
    --focus-ring: var(--color-border-info, var(--brand-accent));
    --ok: var(--color-text-success, light-dark(${l.ok}, ${d.ok}));
    --warn: var(--color-text-warning, light-dark(${l.warn}, ${d.warn}));
    --danger: var(--color-text-danger, light-dark(${l.danger}, ${d.danger}));

    /* Typography */
    --font-sans: var(--font-sans-host, ${CODEMODE_DESIGN_TOKENS.typography.sans});
    --font-mono: var(--font-mono-host, ${CODEMODE_DESIGN_TOKENS.typography.mono});
    --text-xs: 0.75rem;
    --text-sm: 0.8125rem;
    --text-base: 0.875rem;
    --text-lg: 1.25rem;

    /* Spacing Scale (4px rem rhythm) */
    --space-1: 0.25rem;
    --space-1-5: 0.375rem;
    --space-2: 0.5rem;
    --space-3: 0.75rem;
    --space-4: 1rem;
    --space-5: 1.25rem;

    /* Concentric Radius Scale */
    --radius-inner: 4px;
    --radius-element: 8px;
    --radius-container: 12px;
    --radius-full: 9999px;
    --radius: var(--radius-container);
  }
  :root[data-theme="light"] { color-scheme: light; }
  :root[data-theme="dark"] { color-scheme: dark; }
}

@layer components {
  .mono { font-family: var(--font-mono); }
  .tabular { font-variant-numeric: tabular-nums; }
  .muted { color: var(--fg-muted); font-size: var(--text-sm); }
  .hidden { display: none !important; }

  .status-wrap {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1-5);
    font-weight: 600;
    font-size: var(--text-sm);
    letter-spacing: 0.01em;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: var(--radius-full);
    background: var(--fg-muted);
    flex: none;
  }
  .dot[data-variant="success"] { background: var(--ok); }
  .dot[data-variant="warning"] { background: var(--warn); }
  .dot[data-variant="error"] { background: var(--danger); }
  .dot[data-variant="info"] { background: var(--accent); }
  .dot[data-variant="neutral"] { background: var(--fg-muted); }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--text-xs);
    font-weight: 600;
    padding: 2px var(--space-2);
    border-radius: var(--radius-full);
    background: var(--surface-alt);
    border: 1px solid var(--border);
    color: var(--fg-secondary);
  }
  .pill[data-variant="success"] { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 45%, var(--border)); }
  .pill[data-variant="warning"] { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, var(--border)); }
  .pill[data-variant="error"] { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 45%, var(--border)); }

  .btn {
    font: inherit;
    font-size: var(--text-sm);
    font-weight: 500;
    padding: var(--space-1-5) var(--space-3);
    border-radius: var(--radius-element);
    border: 1px solid var(--border);
    background: var(--surface-alt);
    color: var(--fg);
    cursor: pointer;
    transition: border-color 120ms ease, background-color 120ms ease, color 120ms ease;
  }
  .btn:hover:not(:disabled) { border-color: var(--fg-muted); }
  .btn:disabled { opacity: 0.55; cursor: progress; }
  .btn-sm {
    font-size: var(--text-xs);
    padding: 3px var(--space-2);
    border-radius: var(--radius-inner);
  }
  .btn-active {
    border-color: var(--brand-accent);
    color: var(--fg);
    background: color-mix(in srgb, var(--brand-accent) 12%, var(--surface-alt));
  }

  .code-box {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-element);
    padding: var(--space-3);
    max-height: 320px;
    overflow: auto;
  }
  .code-box[data-expanded="true"] { max-height: none; }

  .empty-state {
    padding: var(--space-4) var(--space-3);
    border: 1px dashed var(--border);
    border-radius: var(--radius-element);
    color: var(--fg-muted);
    font-size: var(--text-sm);
    text-align: center;
  }
}`;
}

/**
 * Shared inline JS utilities for zero-bundle MCP App HTML documents.
 * Strictly XSS-safe (never touches innerHTML).
 */
export function renderSharedUiHelpers(): string {
  return `  const ANSI_RE = /\\x1b\\[[0-9;?]*[ -/]*[@-~]|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)/g;
  const stripAnsi = (s) => String(s).replace(ANSI_RE, "").replace(/\\r\\n/g, "\\n");

  function statusToVariant(rawStatus) {
    const st = String(rawStatus || "").toUpperCase();
    if (st === "COMPLETED" || st === "PLAN VALID" || st === "ENABLED" || st === "REGISTERED" || st === "CONNECTED" || st === "OK") {
      return "success";
    }
    if (st === "PENDING_CONFIRMATION" || st === "PENDING_APPROVAL" || st === "DISABLED" || st === "WARNING" || st === "WARN") {
      return "warning";
    }
    if (st === "FAILED" || st === "DENIED" || st === "PLAN INVALID" || st === "ERROR") {
      return "error";
    }
    return "neutral";
  }

  function applyHostContext(rootEl, ctx) {
    if (!ctx || typeof ctx !== "object") return;
    if (ctx.theme === "light" || ctx.theme === "dark") {
      rootEl.setAttribute("data-theme", ctx.theme);
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      for (const [k, v] of Object.entries(vars)) {
        if (typeof k === "string" && k.startsWith("--") && typeof v === "string") {
          rootEl.style.setProperty(k, v);
        }
      }
    }
  }

  function wireCopyButton(btn, getText, defaultLabel = "Copy") {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = String(getText() || "");
      if (!text || !navigator.clipboard || !navigator.clipboard.writeText) return;
      navigator.clipboard.writeText(text).then(() => {
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = defaultLabel; }, 1200);
      }).catch(() => {});
    });
  }`;
}
