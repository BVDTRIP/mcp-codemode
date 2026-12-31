import { renderSharedUiHelpers, renderSharedUiStyles } from "./ui-design-system.ts";

export const CODEMODE_EXECUTE_CARD_URI = "ui://codemode/execute-card.html";
export const CODEMODE_EXECUTE_CARD_MIME = "text/html;profile=mcp-app";

export function renderExecuteCardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CodeMode Execution</title>
<style>
${renderSharedUiStyles()}

@layer layout {
  body { background: transparent; color: var(--fg); padding: var(--space-1); }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-container);
    overflow: hidden;
    display: grid;
  }
  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-3);
    padding: var(--space-2) var(--space-3);
    border-bottom: 1px solid var(--border-subtle);
  }
  .header-left { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .header-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1-5);
    color: var(--fg-muted);
    font-size: var(--text-xs);
  }
  .section {
    padding: var(--space-3);
    border-bottom: 1px solid var(--border-subtle);
    display: grid;
    gap: var(--space-2);
  }
  .section:last-child { border-bottom: 0; }
}

@layer components {
  .label { font-weight: 600; font-size: var(--text-base); color: var(--fg); }
  .meta-item { display: inline-flex; align-items: center; gap: var(--space-1); }
  .meta-sep { color: var(--border); user-select: none; }
  .meta-savings { color: var(--ok); font-weight: 600; }

  .banner {
    padding: var(--space-3);
    border-bottom: 1px solid var(--border-subtle);
    background: var(--surface-alt);
    display: none;
    gap: var(--space-1-5);
  }
  .banner[data-visible="true"] { display: grid; }
  .banner[data-variant="error"] { border-left: 3px solid var(--danger); }
  .banner[data-variant="warning"] { border-left: 3px solid var(--warn); }
  .banner-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .banner-title { font-weight: 600; font-size: var(--text-sm); }
  .banner-body { font-size: var(--text-sm); color: var(--fg-secondary); white-space: pre-wrap; }

  details { display: grid; gap: var(--space-2); }
  summary {
    cursor: pointer;
    font-size: var(--text-xs);
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
    color: var(--fg-muted);
    display: flex;
    align-items: center;
    justify-content: space-between;
    user-select: none;
    list-style: none;
    border-radius: var(--radius-inner);
  }
  summary::-webkit-details-marker { display: none; }
  .summary-label { display: inline-flex; align-items: center; gap: var(--space-1-5); }
  .summary-label::before {
    content: "\\25B8";
    display: inline-block;
    font-size: 0.7rem;
    transition: transform 140ms ease;
    color: var(--fg-muted);
  }
  details[open] > summary .summary-label::before { transform: rotate(90deg); }

  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    font-size: var(--text-xs);
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
    color: var(--fg-muted);
  }
  .section-actions { display: inline-flex; align-items: center; gap: var(--space-1-5); }
  .notes { font-size: var(--text-xs); color: var(--fg-muted); display: grid; gap: var(--space-1); }
}
</style>
</head>
<body>
<main class="card" id="card">
  <header class="header">
    <div class="header-left">
      <span class="status-wrap" aria-live="polite">
        <span class="dot" id="statusDot" data-variant="neutral" aria-hidden="true"></span>
        <span id="statusText">RUNNING</span>
      </span>
      <span class="label hidden" id="opLabel"></span>
      <code class="pill mono hidden" id="modePill"></code>
    </div>
    <div class="header-meta tabular" id="metaLine"></div>
  </header>

  <section class="banner" id="banner" data-visible="false" data-variant="error" role="status" aria-live="polite">
    <div class="banner-head">
      <div class="banner-title" id="bannerTitle"></div>
      <button type="button" class="btn btn-sm hidden" id="copyApproveBtn" aria-label="Copy approval command">Copy approve cmd</button>
    </div>
    <div class="banner-body" id="bannerBody"></div>
  </section>

  <section class="section hidden" id="inputSection">
    <details id="inputDetails" open>
      <summary>
        <span class="summary-label" id="inputSummary">Request</span>
        <button type="button" class="btn btn-sm" id="copyInputBtn" aria-label="Copy request">Copy</button>
      </summary>
      <div class="code-box"><pre id="inputPre"></pre></div>
    </details>
  </section>

  <section class="section hidden" id="outputSection">
    <div class="section-head">
      <span id="outputTitle">Output</span>
      <div class="section-actions">
        <button type="button" class="btn btn-sm hidden" id="expandOutputBtn" aria-expanded="false">Expand</button>
        <button type="button" class="btn btn-sm" id="copyOutputBtn" aria-label="Copy output">Copy</button>
      </div>
    </div>
    <div class="code-box" id="outputBox" data-expanded="false"><pre id="outputPre"></pre></div>
  </section>

  <section class="section hidden" id="notesSection">
    <div class="notes" id="notesBody"></div>
  </section>
</main>

<script>
(() => {
  "use strict";
  const root = document.documentElement;
  const card = document.getElementById("card");
  const statusDot = document.getElementById("statusDot");
  const statusText = document.getElementById("statusText");
  const opLabel = document.getElementById("opLabel");
  const modePill = document.getElementById("modePill");
  const metaLine = document.getElementById("metaLine");
  const banner = document.getElementById("banner");
  const bannerTitle = document.getElementById("bannerTitle");
  const bannerBody = document.getElementById("bannerBody");
  const copyApproveBtn = document.getElementById("copyApproveBtn");
  const inputSection = document.getElementById("inputSection");
  const inputDetails = document.getElementById("inputDetails");
  const inputSummary = document.getElementById("inputSummary");
  const inputPre = document.getElementById("inputPre");
  const copyInputBtn = document.getElementById("copyInputBtn");
  const outputSection = document.getElementById("outputSection");
  const outputTitle = document.getElementById("outputTitle");
  const outputBox = document.getElementById("outputBox");
  const outputPre = document.getElementById("outputPre");
  const expandOutputBtn = document.getElementById("expandOutputBtn");
  const copyOutputBtn = document.getElementById("copyOutputBtn");
  const notesSection = document.getElementById("notesSection");
  const notesBody = document.getElementById("notesBody");

  let approveCommand = "";

${renderSharedUiHelpers()}

  function notifySize() {
    if (window.parent && window.parent !== window) {
      const h = Math.ceil(card.getBoundingClientRect().height) + 12;
      window.parent.postMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/size-changed",
        params: { height: h }
      }, "*");
    }
  }

  wireCopyButton(copyInputBtn, () => inputPre.textContent || "", "Copy");
  wireCopyButton(copyOutputBtn, () => outputPre.textContent || "", "Copy");
  wireCopyButton(copyApproveBtn, () => approveCommand, "Copy approve cmd");

  expandOutputBtn.addEventListener("click", () => {
    const expanded = outputBox.getAttribute("data-expanded") === "true";
    const next = !expanded;
    outputBox.setAttribute("data-expanded", next ? "true" : "false");
    expandOutputBtn.setAttribute("aria-expanded", next ? "true" : "false");
    expandOutputBtn.textContent = next ? "Collapse" : "Expand";
    notifySize();
  });

  function renderMeta(payload) {
    while (metaLine.firstChild) metaLine.removeChild(metaLine.firstChild);
    const items = [];
    if (typeof payload.executionId === "string") {
      items.push({ text: payload.executionId.slice(0, 13), cls: "meta-item mono" });
    }
    if (typeof payload.durationMs === "number") {
      items.push({ text: payload.durationMs + "ms", cls: "meta-item tabular" });
    }
    if (typeof payload.invocationsCount === "number" && payload.invocationsCount > 0) {
      items.push({
        text: payload.invocationsCount + (payload.invocationsCount === 1 ? " call" : " calls"),
        cls: "meta-item tabular",
      });
    }
    if (Array.isArray(payload.serversTouched) && payload.serversTouched.length > 0) {
      items.push({ text: payload.serversTouched.join(", "), cls: "meta-item mono" });
    }
    if (typeof payload.contextReductionPct === "number" && payload.contextReductionPct > 0) {
      items.push({
        text: "-" + Math.round(payload.contextReductionPct) + "% ctx",
        cls: "meta-item tabular meta-savings",
      });
    }
    items.forEach((item, idx) => {
      if (idx > 0) {
        const sep = document.createElement("span");
        sep.className = "meta-sep";
        sep.setAttribute("aria-hidden", "true");
        sep.textContent = "/";
        metaLine.appendChild(sep);
      }
      const span = document.createElement("span");
      span.className = item.cls;
      span.textContent = item.text;
      metaLine.appendChild(span);
    });
  }

  function renderInput(args) {
    if (!args || typeof args !== "object") return;
    if (typeof args.label === "string" && args.label.trim()) {
      opLabel.textContent = args.label.trim();
      opLabel.classList.remove("hidden");
    }
    if (typeof args.mode === "string") {
      modePill.textContent = args.mode;
      modePill.classList.remove("hidden");
    }

    let formatted = "";
    let title = "Request";
    if (Array.isArray(args.code_lines) && args.code_lines.length > 0) {
      title = "Code (" + args.code_lines.length + " lines)";
      formatted = args.code_lines.join("\\n");
    } else if (typeof args.code === "string" && args.code.trim()) {
      const lines = args.code.replace(/\\r\\n/g, "\\n").split("\\n");
      title = "Code (" + lines.length + " lines)";
      formatted = args.code.replace(/\\r\\n/g, "\\n");
    } else if (typeof args.capability_id === "string") {
      title = "Call · " + args.capability_id;
      formatted = JSON.stringify(args.arguments || {}, null, 2);
    } else if (Array.isArray(args.steps) && args.steps.length > 0) {
      title = "Workflow (" + args.steps.length + " steps)";
      formatted = JSON.stringify(args.steps, null, 2);
    } else if (typeof args.snippet_id === "string") {
      title = "Snippet · " + args.snippet_id;
      formatted = args.snippet_id;
    }

    if (formatted) {
      inputSummary.textContent = title;
      inputPre.textContent = formatted;
      inputSection.classList.remove("hidden");
      notifySize();
    }
  }

  function setOutputText(text) {
    outputPre.textContent = text;
    const lineCount = text ? text.split("\\n").length : 0;
    outputTitle.textContent = lineCount > 1 ? "Output (" + lineCount + " lines)" : "Output";
    if (lineCount > 16) {
      expandOutputBtn.classList.remove("hidden");
    } else {
      expandOutputBtn.classList.add("hidden");
    }
    outputSection.classList.remove("hidden");
  }

  function renderResult(payload) {
    if (!payload || typeof payload !== "object") return;
    const status = String(payload.status || (payload.valid === true ? "PLAN VALID" : payload.valid === false ? "PLAN INVALID" : "COMPLETED"));
    statusText.textContent = status;
    statusDot.setAttribute("data-variant", statusToVariant(status));

    if (typeof payload.mode === "string") {
      modePill.textContent = payload.mode;
      modePill.classList.remove("hidden");
    }

    renderMeta(payload);

    if (status === "PENDING_CONFIRMATION" || status === "PENDING_APPROVAL") {
      approveCommand = "mcp-codemode approve " + String(payload.executionId || "");
      banner.setAttribute("data-visible", "true");
      banner.setAttribute("data-variant", "warning");
      bannerTitle.textContent = "Confirmation Required";
      bannerBody.textContent =
        (payload.error && payload.error.message ? stripAnsi(payload.error.message) + "\\n" : "") +
        approveCommand;
      copyApproveBtn.classList.remove("hidden");
    } else if (payload.error && typeof payload.error === "object") {
      approveCommand = "";
      copyApproveBtn.classList.add("hidden");
      banner.setAttribute("data-visible", "true");
      banner.setAttribute("data-variant", "error");
      bannerTitle.textContent = "Error · " + stripAnsi(payload.error.code || "EXECUTION_ERROR");
      bannerBody.textContent = stripAnsi(payload.error.message || "");
    } else {
      approveCommand = "";
      copyApproveBtn.classList.add("hidden");
      banner.setAttribute("data-visible", "false");
    }

    if (status === "COMPLETED") {
      inputDetails.removeAttribute("open");
    }

    const data = payload.data !== undefined ? payload.data : payload.waves !== undefined ? payload : undefined;
    if (data !== undefined && data !== null) {
      let text = "";
      if (typeof data === "string") {
        text = stripAnsi(data);
      } else if (typeof data === "object" && !Array.isArray(data) && typeof data.output === "string" && data.output.includes("\\n")) {
        const rest = Object.entries(data)
          .filter(([k]) => k !== "output")
          .map(([k, v]) => k + ": " + (typeof v === "string" ? stripAnsi(v) : JSON.stringify(v)))
          .join("  ·  ");
        text = (rest ? rest + "\\n\\n" : "") + stripAnsi(data.output);
      } else {
        text = stripAnsi(JSON.stringify(data, null, 2));
      }
      setOutputText(text);
    }

    const notes = [];
    if (payload.spillPath) notes.push("Full output: " + stripAnsi(payload.spillPath));
    if (payload.savedSnippetId) notes.push("Saved snippet: " + String(payload.savedSnippetId));
    if (payload.cacheTtlWarning) notes.push("Cache TTL: " + stripAnsi(payload.cacheTtlWarning));
    if (Array.isArray(payload.warnings)) {
      for (const w of payload.warnings) notes.push("Warning: " + stripAnsi(w));
    }
    if (notes.length > 0) {
      notesBody.textContent = notes.join("\\n");
      notesSection.classList.remove("hidden");
    }
    notifySize();
  }

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => notifySize()).observe(card);
  }

  if (window.parent && window.parent !== window) {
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
      if (msg.method === "ui/notifications/tool-input" && msg.params) {
        renderInput(msg.params.arguments);
        return;
      }
      if (msg.method === "ui/notifications/tool-result" && msg.params) {
        const sc = msg.params.structuredContent;
        if (sc && typeof sc === "object") {
          renderResult(sc);
        } else if (Array.isArray(msg.params.content) && msg.params.content[0] && typeof msg.params.content[0].text === "string") {
          setOutputText(stripAnsi(msg.params.content[0].text));
          notifySize();
        }
      }
    });
    window.parent.postMessage({
      jsonrpc: "2.0",
      id: initReqId,
      method: "ui/initialize",
      params: {
        appInfo: { name: "codemode-execute-card", version: "0.2.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26"
      }
    }, "*");
  }
})();
</script>
</body>
</html>`;
}
