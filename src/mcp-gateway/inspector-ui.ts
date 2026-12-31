import { redactText } from "../security/redactor.ts";
import { renderSharedUiHelpers, renderSharedUiStyles } from "./ui-design-system.ts";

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
${renderSharedUiStyles()}

@layer layout {
  body {
    background: var(--bg);
    color: var(--fg);
    padding: var(--space-4);
  }
  .shell {
    max-width: 1120px;
    margin: 0 auto;
    display: grid;
    gap: var(--space-4);
    container-type: inline-size;
  }
  .topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-container);
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: var(--space-3);
  }
  .panels {
    display: grid;
    grid-template-columns: 1fr;
    gap: var(--space-4);
    align-items: start;
  }
  @container (min-width: 720px) {
    .panels {
      grid-template-columns: 1fr 1.65fr;
    }
  }
}

@layer components {
  .brand-row { display: flex; align-items: center; gap: var(--space-2); }
  .brand-mark {
    width: 10px;
    height: 10px;
    border-radius: 2px;
    background: var(--brand-accent);
    flex: none;
  }
  .brand { font-weight: 700; font-size: 1rem; letter-spacing: -0.015em; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }

  input[type="password"],
  input[type="search"] {
    font: inherit;
    font-size: var(--text-sm);
    padding: var(--space-1-5) var(--space-2);
    border-radius: var(--radius-element);
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
  }
  input[type="search"] { min-width: 170px; flex: 1 1 170px; }

  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-container);
    padding: var(--space-3) var(--space-4);
  }
  .kpi-label {
    font-size: var(--text-xs);
    color: var(--fg-muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .kpi-value {
    font-size: var(--text-lg);
    font-weight: 700;
    margin-top: var(--space-1);
    letter-spacing: -0.01em;
  }

  .panel-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: var(--space-2);
    margin: 0 0 var(--space-3);
  }
  .panel-title {
    font-size: var(--text-base);
    font-weight: 600;
    margin: 0;
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
  }
  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1-5);
    margin-bottom: var(--space-3);
  }
  .filter-chips { display: inline-flex; gap: var(--space-1); }

  /* Quieter hairline-divided rows (replaces nested heavy boxes) */
  .list { display: grid; }
  .row {
    content-visibility: auto;
    contain-intrinsic-size: auto 56px;
    display: grid;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-2);
    border: 0;
    border-bottom: 1px solid var(--border-subtle);
    border-radius: 0;
    background: transparent;
    color: var(--fg);
  }
  .row:last-child { border-bottom: 0; }
  .row-clickable {
    cursor: pointer;
    text-align: left;
    width: 100%;
    font: inherit;
    border-radius: var(--radius-element);
    transition: background-color 120ms ease;
  }
  .row-clickable:hover { background: var(--surface-alt); }
  .row-head {
    display: flex;
    justify-content: space-between;
    gap: var(--space-2);
    align-items: center;
    font-weight: 600;
    font-size: var(--text-sm);
  }
  .row-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }

  .auth-bar { display: none; gap: var(--space-2); align-items: center; }
  .auth-bar[data-visible="true"] { display: flex; }

  [popover] {
    background: var(--surface);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: var(--radius-container);
    padding: var(--space-3) var(--space-4);
    max-width: 360px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
  }
  dialog {
    background: var(--surface);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: var(--radius-container);
    padding: var(--space-4);
    width: min(740px, 92vw);
    max-height: 84vh;
  }
  dialog::backdrop { background: rgba(0, 0, 0, 0.58); }
  .dialog-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    margin-bottom: var(--space-2);
    gap: var(--space-2);
  }
  .dialog-actions { display: inline-flex; align-items: center; gap: var(--space-2); }
  .dialog-meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-bottom: var(--space-3);
    font-size: var(--text-xs);
    color: var(--fg-muted);
  }
  .dialog-body {
    overflow: auto;
    max-height: 62vh;
    padding: var(--space-3);
    background: var(--bg);
    border-radius: var(--radius-element);
    border: 1px solid var(--border);
  }
}
</style>
</head>
<body>
<main class="shell">
  <header class="topbar">
    <div>
      <div class="brand-row">
        <span class="brand-mark" aria-hidden="true"></span>
        <div class="brand">CodeMode Gateway Inspector</div>
      </div>
      <div class="muted" id="mode-subtitle" aria-live="polite">Initializing...</div>
    </div>
    <div class="actions">
      <div class="auth-bar" id="auth-bar" data-visible="false">
        <input id="token-input" type="password" placeholder="Bearer token" autocomplete="off" aria-label="Bearer token">
        <button id="token-apply" class="btn" type="button">Apply</button>
      </div>
      <button type="button" class="btn" popovertarget="ttl-popover">Cache TTL</button>
      <button id="refresh-btn" class="btn" type="button">Refresh</button>
    </div>
  </header>

  <div id="ttl-popover" popover>
    <div class="panel-title">Prompt Cache TTL Indicator</div>
    <div class="muted" id="ttl-popover-text">No executions recorded yet.</div>
  </div>

  <section class="kpi-grid" aria-label="Gateway summary">
    <div class="card"><div class="kpi-label">Profile</div><div class="kpi-value mono" id="kpi-profile">-</div></div>
    <div class="card"><div class="kpi-label">Capabilities</div><div class="kpi-value tabular" id="kpi-caps">-</div></div>
    <div class="card"><div class="kpi-label">Servers</div><div class="kpi-value tabular" id="kpi-servers">-</div></div>
    <div class="card"><div class="kpi-label">Cache TTL</div><div class="kpi-value tabular" id="kpi-ttl">-</div></div>
  </section>

  <section class="panels">
    <div class="card">
      <div class="panel-head">
        <h2 class="panel-title"><span>Servers</span><span class="pill tabular" id="servers-count">0</span></h2>
      </div>
      <div class="list" id="servers-list"></div>
    </div>
    <div class="card">
      <div class="panel-head">
        <h2 class="panel-title"><span>Recent Executions</span><span class="pill tabular" id="execs-count">0</span></h2>
      </div>
      <div class="filter-bar">
        <input id="exec-filter" type="search" placeholder="Filter by ID, mode, or target..." aria-label="Filter executions">
        <div class="filter-chips" role="group" aria-label="Filter by status">
          <button type="button" class="btn btn-sm btn-active" data-status-filter="all">All</button>
          <button type="button" class="btn btn-sm" data-status-filter="error">Failed</button>
          <button type="button" class="btn btn-sm" data-status-filter="warning">Pending</button>
        </div>
      </div>
      <div class="list" id="execs-list"></div>
    </div>
  </section>
</main>

<dialog id="detail-dialog">
  <div class="dialog-head">
    <strong class="mono" id="dialog-title">Execution Detail</strong>
    <div class="dialog-actions">
      <button id="dialog-copy" class="btn btn-sm" type="button">Copy JSON</button>
      <button id="dialog-close" class="btn btn-sm" type="button">Close</button>
    </div>
  </div>
  <div class="dialog-meta tabular" id="dialog-meta"></div>
  <div class="dialog-body"><pre id="dialog-json"></pre></div>
</dialog>

<script>
(() => {
  "use strict";
  const root = document.documentElement;
  const apiBase = root.dataset.apiBase || "";
  let bearerToken = "";
  let isEmbeddedMcpApp = false;
  let allExecutions = [];
  let statusFilter = "all";
  let queryFilter = "";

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
  const execFilter = $("exec-filter");
  const detailDialog = $("detail-dialog");
  const dialogTitle = $("dialog-title");
  const dialogMeta = $("dialog-meta");
  const dialogJson = $("dialog-json");
  const dialogCopy = $("dialog-copy");
  const dialogClose = $("dialog-close");
  const filterBtns = Array.from(document.querySelectorAll("[data-status-filter]"));

${renderSharedUiHelpers()}

  function clearNode(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function makeStatusPill(text, variant) {
    const span = document.createElement("span");
    span.className = "pill";
    span.setAttribute("data-variant", variant);
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.setAttribute("data-variant", variant);
    dot.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.textContent = String(text);
    span.appendChild(dot);
    span.appendChild(label);
    return span;
  }

  function openDetail(title, payload) {
    dialogTitle.textContent = String(title);
    clearNode(dialogMeta);
    if (payload && typeof payload === "object") {
      const parts = [];
      if (payload.status) parts.push("status: " + String(payload.status));
      if (payload.mode) parts.push("mode: " + String(payload.mode));
      if (typeof payload.durationMs === "number") parts.push(String(payload.durationMs) + "ms");
      if (typeof payload.invocationsCount === "number") parts.push(String(payload.invocationsCount) + " calls");
      dialogMeta.textContent = parts.join("  ·  ");
    }
    dialogJson.textContent = JSON.stringify(payload, null, 2);
    if (typeof detailDialog.showModal === "function") {
      detailDialog.showModal();
    } else {
      detailDialog.setAttribute("open", "");
    }
  }

  function closeDetail() {
    if (typeof detailDialog.close === "function") {
      detailDialog.close();
    } else {
      detailDialog.removeAttribute("open");
    }
  }

  dialogClose.addEventListener("click", closeDetail);
  detailDialog.addEventListener("click", (e) => {
    if (e.target === detailDialog) closeDetail();
  });
  wireCopyButton(dialogCopy, () => dialogJson.textContent || "", "Copy JSON");

  function renderExecutionsList() {
    const q = queryFilter.trim().toLowerCase();
    const filtered = allExecutions.filter((ex) => {
      const st = String(ex.status || "UNKNOWN");
      const variant = statusToVariant(st);
      if (statusFilter !== "all" && variant !== statusFilter) return false;
      if (!q) return true;
      const hay = [ex.executionId, ex.mode, ex.targetSummary, st].join(" ").toLowerCase();
      return hay.includes(q);
    });

    execsCount.textContent = q || statusFilter !== "all"
      ? String(filtered.length) + "/" + String(allExecutions.length)
      : String(allExecutions.length);
    clearNode(execsList);

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = allExecutions.length === 0 ? "No executions recorded yet." : "No executions match the current filter.";
      execsList.appendChild(empty);
      return;
    }

    for (const ex of filtered) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "row row-clickable";
      const head = document.createElement("div");
      head.className = "row-head";
      const label = document.createElement("span");
      label.className = "mono";
      label.textContent = String(ex.executionId || "exec");
      const st = String(ex.status || "UNKNOWN");
      head.appendChild(label);
      head.appendChild(makeStatusPill(st, statusToVariant(st)));

      const meta = document.createElement("div");
      meta.className = "row-meta tabular";
      meta.textContent = String(ex.mode || "?") + "  ·  " + String(ex.targetSummary || "-") + "  ·  " + String(ex.durationMs ?? 0) + "ms";

      btn.appendChild(head);
      btn.appendChild(meta);
      btn.addEventListener("click", () => openDetail(ex.executionId || "Execution", ex));
      execsList.appendChild(btn);
    }
  }

  execFilter.addEventListener("input", () => {
    queryFilter = execFilter.value;
    renderExecutionsList();
  });

  for (const btn of filterBtns) {
    btn.addEventListener("click", () => {
      statusFilter = btn.getAttribute("data-status-filter") || "all";
      for (const b of filterBtns) {
        b.classList.toggle("btn-active", b === btn);
      }
      renderExecutionsList();
    });
  }

  function renderState(state) {
    const profile = state && state.profile != null ? String(state.profile) : "-";
    const totalCaps = state && typeof state.totalCapabilities === "number" ? String(state.totalCapabilities) : "-";
    const servers = Array.isArray(state && state.servers) ? state.servers : [];
    allExecutions = Array.isArray(state && state.recentExecutions)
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
      empty.className = "empty-state";
      empty.textContent = "No servers registered.";
      serversList.appendChild(empty);
    } else {
      for (const srv of servers) {
        const row = document.createElement("div");
        row.className = "row";
        const head = document.createElement("div");
        head.className = "row-head";
        const name = document.createElement("span");
        name.className = "mono";
        name.textContent = String(srv.serverId || srv.displayName || "unknown");
        const stateText = String(srv.state || (srv.enabled ? "ENABLED" : "DISABLED"));
        const variant = srv.disabled ? "warning" : statusToVariant(stateText);
        head.appendChild(name);
        head.appendChild(makeStatusPill(stateText, variant));
        const meta = document.createElement("div");
        meta.className = "row-meta tabular";
        meta.textContent = String(srv.transport || "?") + "  ·  " + String(srv.toolCount ?? 0) + " tools";
        row.appendChild(head);
        row.appendChild(meta);
        serversList.appendChild(row);
      }
    }

    renderExecutionsList();
  }

  async function fetchHttpState() {
    subtitleEl.textContent = "Standalone HTTP Inspector";
    refreshBtn.disabled = true;
    refreshBtn.textContent = "Refreshing...";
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
    } finally {
      refreshBtn.disabled = false;
      refreshBtn.textContent = "Refresh";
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

  if (window.parent && window.parent !== window) {
    isEmbeddedMcpApp = true;
    subtitleEl.textContent = "MCP App Inspector (SEP-1865)";
    const initReqId = 1;
    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
      if (msg.id === initReqId && msg.result) {
        applyHostContext(root, msg.result.hostContext);
        window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*");
        return;
      }
      if (msg.method === "ui/notifications/host-context-changed") {
        applyHostContext(root, msg.params);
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
        appInfo: { name: "codemode-inspector", version: "0.2.0" },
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
