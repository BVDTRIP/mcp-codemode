import { redactText } from "../security/redactor.ts";

export const CODEMODE_INSPECTOR_URI = "ui://codemode/inspector.html";
export const CODEMODE_INSPECTOR_MIME = "text/html;profile=mcp-app";

function escapeHtmlAttr(value: string): string {
  return redactText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderInspectorHtml(opts?: { apiBaseUrl?: string }): string {
  const safeApiBase = escapeHtmlAttr((opts?.apiBaseUrl ?? "").trim().replace(/\/+$/, ""));

  return `<!doctype html>
<html lang="en" data-api-base="${safeApiBase}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CodeMode Inspector</title>
<style>
@layer reset, tokens, layout, components;

@layer reset {
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; font-family: var(--font-sans, system-ui, -apple-system, sans-serif); line-height: 1.45; }
  pre { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.8125rem; white-space: pre-wrap; word-break: break-word; }
}

@layer tokens {
  :root {
    color-scheme: light dark;
    --bg: var(--color-background-primary, light-dark(#f8fafc, #0f1318));
    --surface: var(--color-background-secondary, light-dark(#ffffff, #171c23));
    --surface-alt: var(--color-background-tertiary, light-dark(#f1f5f9, #1f2630));
    --fg: var(--color-text-primary, light-dark(#0f172a, #e5e9f0));
    --fg-muted: var(--color-text-secondary, light-dark(#475569, #94a3b8));
    --border: var(--color-border-primary, light-dark(#cbd5e1, #2e3846));
    --accent: var(--color-text-info, light-dark(#0284c7, #38bdf8));
    --ok: var(--color-text-success, light-dark(#15803d, #4ade80));
    --warn: var(--color-text-warning, light-dark(#b45309, #fbbf24));
    --danger: var(--color-text-danger, light-dark(#b91c1c, #f87171));
    --radius: 10px;
  }
  :root[data-theme="light"] { color-scheme: light; }
  :root[data-theme="dark"] { color-scheme: dark; }
}

@layer layout {
  body {
    background: var(--bg);
    color: var(--fg);
    padding: 16px;
  }
  .shell {
    max-width: 1120px;
    margin: 0 auto;
    display: grid;
    gap: 14px;
    container-type: inline-size;
  }
  .topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 12px 14px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: 10px;
  }
  .panels {
    display: grid;
    grid-template-columns: 1fr;
    gap: 14px;
  }
  @container (min-width: 720px) {
    .panels {
      grid-template-columns: 1fr 1.6fr;
    }
  }
}

@layer components {
  .brand { font-weight: 700; font-size: 1rem; letter-spacing: -0.01em; }
  .muted { color: var(--fg-muted); font-size: 0.8125rem; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  button {
    font: inherit;
    font-size: 0.8125rem;
    padding: 6px 10px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--surface-alt);
    color: var(--fg);
    cursor: pointer;
  }
  button:hover { border-color: var(--accent); }
  input[type="password"] {
    font: inherit;
    font-size: 0.8125rem;
    padding: 5px 8px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px 14px;
  }
  .kpi-label { font-size: 0.75rem; color: var(--fg-muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi-value { font-size: 1.25rem; font-weight: 700; margin-top: 4px; }
  .panel-title { font-size: 0.875rem; font-weight: 600; margin: 0 0 10px; display: flex; justify-content: space-between; align-items: center; }
  .list { display: grid; gap: 8px; }
  .row {
    content-visibility: auto;
    contain-intrinsic-size: auto 56px;
    display: grid;
    gap: 4px;
    padding: 9px 11px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-alt);
  }
  .row-clickable { cursor: pointer; text-align: left; width: 100%; }
  .row-clickable:hover { border-color: var(--accent); }
  .row-head { display: flex; justify-content: space-between; gap: 8px; align-items: center; font-weight: 600; font-size: 0.85rem; }
  .badge {
    font-size: 0.72rem;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid var(--border);
  }
  .badge-ok { color: var(--ok); border-color: var(--ok); }
  .badge-warn { color: var(--warn); border-color: var(--warn); }
  .badge-err { color: var(--danger); border-color: var(--danger); }
  .auth-bar { display: none; gap: 8px; align-items: center; }
  .auth-bar[data-visible="true"] { display: flex; }
  [popover] {
    background: var(--surface);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px 14px;
    max-width: 360px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25);
  }
  dialog {
    background: var(--surface);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
    width: min(720px, 92vw);
    max-height: 82vh;
  }
  dialog::backdrop { background: rgba(0, 0, 0, 0.55); }
  .dialog-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; gap: 8px; }
  .dialog-body { overflow: auto; max-height: 64vh; padding: 10px; background: var(--surface-alt); border-radius: 8px; border: 1px solid var(--border); }
}
</style>
</head>
<body>
<main class="shell">
  <header class="topbar">
    <div>
      <div class="brand">CodeMode Gateway Inspector</div>
      <div class="muted" id="mode-subtitle">Initializing...</div>
    </div>
    <div class="actions">
      <div class="auth-bar" id="auth-bar" data-visible="false">
        <input id="token-input" type="password" placeholder="Bearer token" autocomplete="off">
        <button id="token-apply" type="button">Apply</button>
      </div>
      <button type="button" popovertarget="ttl-popover">Cache TTL</button>
      <button id="refresh-btn" type="button">Refresh</button>
    </div>
  </header>

  <div id="ttl-popover" popover>
    <div class="panel-title">Prompt Cache TTL Indicator</div>
    <div class="muted" id="ttl-popover-text">No executions recorded yet.</div>
  </div>

  <section class="kpi-grid" aria-label="Gateway summary">
    <div class="card"><div class="kpi-label">Profile</div><div class="kpi-value" id="kpi-profile">-</div></div>
    <div class="card"><div class="kpi-label">Capabilities</div><div class="kpi-value" id="kpi-caps">-</div></div>
    <div class="card"><div class="kpi-label">Servers</div><div class="kpi-value" id="kpi-servers">-</div></div>
    <div class="card"><div class="kpi-label">Cache TTL</div><div class="kpi-value" id="kpi-ttl">-</div></div>
  </section>

  <section class="panels">
    <div class="card">
      <h2 class="panel-title"><span>Servers</span><span class="muted" id="servers-count">0</span></h2>
      <div class="list" id="servers-list"></div>
    </div>
    <div class="card">
      <h2 class="panel-title"><span>Recent Executions</span><span class="muted" id="execs-count">0</span></h2>
      <div class="list" id="execs-list"></div>
    </div>
  </section>
</main>

<dialog id="detail-dialog">
  <div class="dialog-head">
    <strong id="dialog-title">Execution Detail</strong>
    <button id="dialog-close" type="button">Close</button>
  </div>
  <div class="dialog-body"><pre id="dialog-json"></pre></div>
</dialog>

<script>
(() => {
  "use strict";
  const root = document.documentElement;
  const apiBase = root.dataset.apiBase || "";
  let bearerToken = "";
  let isEmbeddedMcpApp = false;

  const $ = (id) => document.getElementById(id);
  const subtitleEl = $("mode-subtitle");
  const authBarEl = $("auth-bar");
  const tokenInput = $("token-input");
  const tokenApply = $("token-apply");
  const refreshBtn = $("refresh-btn");
  const kpiProfile = $("kpi-profile");
  const kpiCaps = $("kpi-caps");
  const kpiServers = $("kpi-servers");
  const kpiTtl = $("kpi-ttl");
  const ttlPopoverText = $("ttl-popover-text");
  const serversCount = $("servers-count");
  const serversList = $("servers-list");
  const execsCount = $("execs-count");
  const execsList = $("execs-list");
  const detailDialog = $("detail-dialog");
  const dialogTitle = $("dialog-title");
  const dialogJson = $("dialog-json");
  const dialogClose = $("dialog-close");

  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function makeBadge(text, kind) {
    const span = document.createElement("span");
    span.className = "badge " + (kind === "ok" ? "badge-ok" : kind === "warn" ? "badge-warn" : "badge-err");
    span.textContent = String(text);
    return span;
  }

  function openDetail(title, payload) {
    dialogTitle.textContent = String(title);
    dialogJson.textContent = JSON.stringify(payload, null, 2);
    if (typeof detailDialog.showModal === "function") {
      detailDialog.showModal();
    } else {
      detailDialog.setAttribute("open", "");
    }
  }

  dialogClose.addEventListener("click", () => {
    if (typeof detailDialog.close === "function") {
      detailDialog.close();
    } else {
      detailDialog.removeAttribute("open");
    }
  });

  function renderState(state) {
    const profile = state && state.profile != null ? String(state.profile) : "-";
    const totalCaps = state && typeof state.totalCapabilities === "number" ? String(state.totalCapabilities) : "-";
    const servers = Array.isArray(state && state.servers) ? state.servers : [];
    const execs = Array.isArray(state && state.recentExecutions)
      ? state.recentExecutions
      : Array.isArray(state && state.recent)
        ? state.recent
        : state && state.execution
          ? [state.execution]
          : [];

    kpiProfile.textContent = profile;
    kpiCaps.textContent = totalCaps;
    kpiServers.textContent = String(servers.length);

    const ttl = state && state.cacheTtlIndicator ? state.cacheTtlIndicator : null;
    if (ttl) {
      kpiTtl.textContent = ttl.status === "warning" ? "WARN" : "OK";
      ttlPopoverText.textContent = ttl.warning
        ? String(ttl.warning)
        : "Latest duration: " + String(ttl.latestDurationMs ?? 0) + "ms (threshold " + String(ttl.warnThresholdMs ?? 55000) + "ms).";
    } else {
      kpiTtl.textContent = "-";
      ttlPopoverText.textContent = "Cache TTL telemetry unavailable in this view.";
    }

    serversCount.textContent = String(servers.length);
    clearNode(serversList);
    if (servers.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "No servers reported.";
      serversList.appendChild(empty);
    } else {
      for (const srv of servers) {
        const row = document.createElement("div");
        row.className = "row";
        const head = document.createElement("div");
        head.className = "row-head";
        const name = document.createElement("span");
        name.textContent = String(srv.serverId || srv.displayName || "unknown");
        const stateText = String(srv.state || (srv.enabled ? "ENABLED" : "DISABLED"));
        head.appendChild(name);
        head.appendChild(makeBadge(stateText, srv.disabled ? "warn" : "ok"));
        const meta = document.createElement("div");
        meta.className = "muted";
        meta.textContent = "transport=" + String(srv.transport || "?") + " | tools=" + String(srv.toolCount ?? 0);
        row.appendChild(head);
        row.appendChild(meta);
        serversList.appendChild(row);
      }
    }

    execsCount.textContent = String(execs.length);
    clearNode(execsList);
    if (execs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "No executions yet.";
      execsList.appendChild(empty);
    } else {
      for (const ex of execs) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "row row-clickable";
        const head = document.createElement("div");
        head.className = "row-head";
        const label = document.createElement("span");
        label.textContent = String(ex.executionId || "exec") + " (" + String(ex.mode || "?") + ")";
        const st = String(ex.status || "UNKNOWN");
        const kind = st === "COMPLETED" ? "ok" : st === "PENDING_APPROVAL" ? "warn" : "err";
        head.appendChild(label);
        head.appendChild(makeBadge(st, kind));
        const meta = document.createElement("div");
        meta.className = "muted";
        meta.textContent = String(ex.targetSummary || "-") + " | " + String(ex.durationMs ?? 0) + "ms";
        btn.appendChild(head);
        btn.appendChild(meta);
        btn.addEventListener("click", () => openDetail(ex.executionId || "Execution", ex));
        execsList.appendChild(btn);
      }
    }
  }

  async function fetchHttpState() {
    subtitleEl.textContent = "Standalone HTTP Inspector";
    const headers = {};
    if (bearerToken) {
      headers.authorization = "Bearer " + bearerToken;
    }
    try {
      const res = await fetch(apiBase + "/api/inspector-state", { headers });
      if (res.status === 401) {
        authBarEl.setAttribute("data-visible", "true");
        subtitleEl.textContent = "Authentication required (enter Bearer token)";
        return;
      }
      if (!res.ok) {
        subtitleEl.textContent = "Failed to load state (HTTP " + String(res.status) + ")";
        return;
      }
      authBarEl.setAttribute("data-visible", "false");
      const data = await res.json();
      renderState(data);
    } catch (err) {
      subtitleEl.textContent = "Network error: " + String(err && err.message ? err.message : err);
    }
  }

  tokenApply.addEventListener("click", () => {
    bearerToken = tokenInput.value.trim();
    void fetchHttpState();
  });

  refreshBtn.addEventListener("click", () => {
    if (!isEmbeddedMcpApp) {
      void fetchHttpState();
    }
  });

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    if (ctx.theme === "light" || ctx.theme === "dark") {
      root.setAttribute("data-theme", ctx.theme);
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      for (const [key, val] of Object.entries(vars)) {
        if (typeof key === "string" && key.startsWith("--") && typeof val === "string") {
          root.style.setProperty(key, val);
        }
      }
    }
  }

  if (window.parent && window.parent !== window) {
    isEmbeddedMcpApp = true;
    subtitleEl.textContent = "MCP App Inspector (SEP-1865)";
    let initReqId = 1;
    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      if (msg.id === initReqId && msg.result) {
        applyHostContext(msg.result.hostContext);
        window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*");
        return;
      }
      if (msg.method === "ui/notifications/host-context-changed") {
        applyHostContext(msg.params);
        return;
      }
      if (msg.method === "ui/notifications/tool-result" && msg.params) {
        const sc = msg.params.structuredContent;
        if (sc && typeof sc === "object") {
          renderState(sc);
        } else if (Array.isArray(msg.params.content) && msg.params.content[0] && typeof msg.params.content[0].text === "string") {
          try {
            renderState(JSON.parse(msg.params.content[0].text));
          } catch {
            // ignore non-JSON text
          }
        }
      }
    });
    window.parent.postMessage({
      jsonrpc: "2.0",
      id: initReqId,
      method: "ui/initialize",
      params: {
        appInfo: { name: "codemode-inspector", version: "0.1.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      },
    }, "*");
  } else {
    void fetchHttpState();
  }
})();
</script>
</body>
</html>`;
}
