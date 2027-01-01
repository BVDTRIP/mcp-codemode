// Adapter UI MCP execute card: design system Astryx emulato in HTML statico,
// zero dipendenze e zero bundle React/StyleX, per rispettare i limiti MCP App.
// Inspirazione da componenti Astryx (CodeBlock, Card, Section, VStack, HStack,
// Text, Heading, Button, Icon, Badge, Divider, Layout, LayoutContent,
// VisuallyHidden, ChatMessage, Token, Timestamp) e regole Impeccable craft-floor:
// contrasto >= 4.5:1, spacing ritmo, radius 12-16px, focus-visible, stati reali,
// monospace solo per codice/dati, nessun gradiente/glass/stripe laterale.

export const CARD_PADDING = 20;
export const RADIUS = 14;
export const GAP = 12;

const escapeHtml = (s: string): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

export function renderStaticCardHtml(): string {
  const css = `
:root {
  --codemode-bg: #ffffff;
  --codemode-bg-inverse: #0f172a;
  --codemode-surface: #f8fafc;
  --codemode-surface-hover: #f1f5f9;
  --codemode-border: #cbd5e1;
  --codemode-border-focus: #2563eb;
  --codemode-text-primary: #0f172a;
  --codemode-text-secondary: #475569;
  --codemode-text-muted: #64748b;
  --codemode-accent: #2563eb;
  --codemode-accent-hover: #1d4ed8;
  --codemode-code-bg: #f1f5f9;
  --codemode-code-text: #1e293b;
  --codemode-error: #dc2626;
  --codemode-radius: ${RADIUS}px;
  --codemode-gap: ${GAP}px;
  --codemode-card-padding: ${CARD_PADDING}px;
  --codemode-font-ui: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --codemode-font-mono: ui-monospace, SFMono-Regular, "SF Mono", Consolas, "Liberation Mono", monospace;
  --color-background-primary: var(--codemode-bg);
  --color-text-primary: var(--codemode-text-primary);
}
@media (prefers-color-scheme: dark) {
  :root {
    --codemode-bg: #0b0f17;
    --codemode-bg-inverse: #f1f5f9;
    --codemode-surface: #111827;
    --codemode-surface-hover: #1f2937;
    --codemode-border: #334155;
    --codemode-border-focus: #60a5fa;
    --codemode-text-primary: #f1f5f9;
    --codemode-text-secondary: #cbd5e1;
    --codemode-text-muted: #94a3b8;
    --codemode-accent: #60a5fa;
    --codemode-accent-hover: #93c5fd;
    --codemode-code-bg: #1e293b;
    --codemode-code-text: #e2e8f0;
    --codemode-error: #f87171;
  }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; }
body {
  font-family: var(--codemode-font-ui);
  font-size: 13px;
  line-height: 1.5;
  color: var(--codemode-text-primary);
  background: var(--codemode-bg);
  -webkit-font-smoothing: antialiased;
}
#card {
  background: var(--codemode-bg);
  border: 1px solid var(--codemode-border);
  border-radius: var(--codemode-radius);
  padding: var(--codemode-card-padding);
  display: flex;
  flex-direction: column;
  gap: var(--codemode-gap);
  width: 100%;
  max-width: 720px;
  box-shadow: 0 1px 3px rgba(0,0,0,0.06);
}
.header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--codemode-border);
  margin-bottom: 4px;
}
.statusDot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--codemode-accent);
  flex-shrink: 0;
}
.statusDot.completed { background: var(--codemode-accent); }
.statusDot.failed { background: var(--codemode-error); }
.statusDot.pending { background: var(--codemode-text-muted); }
.opLabel { font-weight: 600; font-size: 13px; color: var(--codemode-text-primary); }
.modePill {
  margin-left: auto;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: var(--codemode-text-muted);
  background: var(--codemode-surface);
  border: 1px solid var(--codemode-border);
  border-radius: 999px;
  padding: 2px 8px;
  white-space: nowrap;
}
.metaLine {
  display: flex;
  gap: 12px;
  font-size: 11px;
  color: var(--codemode-text-muted);
  padding-top: 4px;
}
.metaSep { color: var(--codemode-border); }
.metaItem { white-space: nowrap; }
.metaItem.mono { font-family: var(--codemode-font-mono); }
.section { display: flex; flex-direction: column; gap: 8px; }
.section.hidden { display: none !important; }
.sectionHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sectionTitle {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.01em;
  text-transform: uppercase;
  color: var(--codemode-text-muted);
}
.summary-label::before {
  content: "▸";
  display: inline-block;
  width: 12px;
  margin-right: 6px;
  font-size: 11px;
  color: var(--codemode-text-muted);
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--codemode-text-primary);
  background: var(--codemode-surface);
  border: 1px solid var(--codemode-border);
  border-radius: 8px;
  padding: 6px 10px;
  cursor: pointer;
  line-height: 1;
}
.btn:hover { background: var(--codemode-surface-hover); border-color: var(--codemode-border-focus); }
.btn:focus-visible { outline: 2px solid var(--codemode-border-focus); outline-offset: 2px; }
.btn.hidden { display: none !important; }
.btn.sm { font-size: 11px; padding: 4px 8px; }
.btn.primary {
  background: var(--codemode-accent);
  border-color: var(--codemode-accent);
  color: #ffffff;
}
.btn.primary:hover { background: var(--codemode-accent-hover); border-color: var(--codemode-accent-hover); }
.codeBox {
  background: var(--codemode-code-bg);
  border: 1px solid var(--codemode-border);
  border-radius: 10px;
  overflow: auto;
  max-height: 420px;
  position: relative;
}
.codePre {
  font-family: var(--codemode-font-mono);
  font-size: 12px;
  line-height: 1.45;
  color: var(--codemode-code-text);
  white-space: pre-wrap;
  word-break: break-all;
  margin: 0;
  padding: 12px 14px;
  overflow-wrap: anywhere;
}
.outputBox {
  border: 1px solid var(--codemode-border);
  border-radius: 10px;
  overflow: auto;
  max-height: 360px;
}
.outputPre {
  font-family: var(--codemode-font-mono);
  font-size: 12px;
  line-height: 1.45;
  color: var(--codemode-text-primary);
  white-space: pre-wrap;
  word-break: break-all;
  margin: 0;
  padding: 12px 14px;
  overflow-wrap: anywhere;
}
.errorBanner {
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #991b1b;
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 12px;
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
@media (prefers-color-scheme: dark) {
  .errorBanner { background: #450a0a; border-color: #7f1d1d; color: #fecaca; }
}
.bannerTitle { font-weight: 700; font-size: 12px; margin-bottom: 2px; }
.bannerBody { font-size: 12px; color: var(--codemode-text-secondary); }
.notesBody { font-size: 12px; color: var(--codemode-text-secondary); white-space: pre-wrap; word-break: break-word; }
`;  
  const html = `<!DOCTYPE html>
<html lang="it">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Execute · Codemode</title><style>${css}</style></head>
<body>
<div id="card" role="region" aria-label="Esecuzione Codemode">
  <div class="header">
    <div id="statusDot" class="statusDot" aria-hidden="true"></div>
    <span id="opLabel" class="opLabel">Execute</span>
    <span id="modePill" class="modePill">code</span>
  </div>
  <div id="metaLine" class="metaLine"></div>

  <section id="inputSection" class="section hidden">
    <div class="sectionHead">
      <span id="inputTitle" class="sectionTitle">Request</span>
      <button id="copyInputBtn" class="btn sm" aria-label="Copia input">Copy</button>
    </div>
    <div class="codeBox">
      <pre id="inputPre" class="codePre"></pre>
    </div>
  </section>

  <section id="outputSection" class="section hidden">
    <div class="sectionHead">
      <span id="outputTitle" class="sectionTitle">Output</span>
      <button id="expandOutputBtn" class="btn sm" aria-expanded="false">Expand</button>
      <button id="copyOutputBtn" class="btn sm" aria-label="Copia output">Copy</button>
    </div>
    <div class="outputBox" id="outputBox" data-expanded="false">
      <pre id="outputPre" class="outputPre"></pre>
    </div>
  </section>

  <section id="notesSection" class="section hidden">
    <div id="notesBody" class="notesBody"></div>
  </section>

  <div id="banner" class="errorBanner hidden" role="alert" aria-live="polite">
    <div>
      <div id="bannerTitle" class="bannerTitle">Errore</div>
      <div id="bannerBody" class="bannerBody"></div>
    </div>
    <button id="copyApproveBtn" class="btn primary sm" aria-label="Copia comando di approvazione">Copy approve cmd</button>
  </div>
</div>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;
  const card = $("card");
  const statusDot = $("statusDot");
  const opLabel = $("opLabel");
  const modePill = $("modePill");
  const metaLine = $("metaLine");
  const inputSection = $("inputSection");
  const inputTitle = $("inputTitle");
  const inputPre = $("inputPre");
  const copyInputBtn = $("copyInputBtn");
  const outputSection = $("outputSection");
  const outputTitle = $("outputTitle");
  const outputBox = $("outputBox");
  const outputPre = $("outputPre");
  const expandOutputBtn = $("expandOutputBtn");
  const copyOutputBtn = $("copyOutputBtn");
  const notesSection = $("notesSection");
  const notesBody = $("notesBody");
  const banner = $("banner");
  const bannerTitle = $("bannerTitle");
  const bannerBody = $("bannerBody");
  const copyApproveBtn = $("copyApproveBtn");

  let approveCommand = "";

  function notifySize() {
    if (window.parent && window.parent !== window) {
      const h = Math.ceil(card.getBoundingClientRect().height) + 12;
      window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: h } }, "*");
    }
  }

  function setMeta(payload) {
    while (metaLine.firstChild) metaLine.removeChild(metaLine.firstChild);
    const items = [];
    if (typeof payload.executionId === "string") items.push({ text: payload.executionId.slice(0, 13), mono: true });
    if (typeof payload.durationMs === "number") items.push({ text: payload.durationMs + "ms" });
    if (typeof payload.invocationsCount === "number" && payload.invocationsCount > 0)
      items.push({ text: payload.invocationsCount + (payload.invocationsCount === 1 ? " call" : " calls") });
    if (Array.isArray(payload.serversTouched) && payload.serversTouched.length > 0) items.push({ text: payload.serversTouched.join(", "), mono: true });
    if (typeof payload.contextReductionPct === "number" && payload.contextReductionPct > 0) items.push({ text: "-" + Math.round(payload.contextReductionPct) + "% ctx" });
    items.forEach((item, idx) => {
      if (idx > 0) {
        const sep = document.createElement("span"); sep.className = "metaSep"; sep.setAttribute("aria-hidden", "true"); sep.textContent = "/"; metaLine.appendChild(sep);
      }
      const span = document.createElement("span"); span.className = "metaItem" + (item.mono ? " mono" : ""); span.textContent = item.text; metaLine.appendChild(span);
    });
  }

  function setStatus(status) {
    statusDot.className = "statusDot " + (status === "COMPLETED" ? "completed" : status === "FAILED" || status === "DENIED" ? "failed" : "pending");
  }

  function renderInput(args) {
    if (!args || typeof args !== "object") return;
    if (typeof args.label === "string" && args.label.trim()) { opLabel.textContent = args.label.trim(); opLabel.classList.remove("hidden"); }
    if (typeof args.mode === "string") { modePill.textContent = args.mode; modePill.classList.remove("hidden"); }

    let formatted = ""; let title = "Request";
    if (Array.isArray(args.code_lines) && args.code_lines.length > 0) {
      title = "Code (" + args.code_lines.length + " lines)";
      formatted = args.code_lines.join("\\n");
    } else if (typeof args.code === "string" && args.code.trim()) {
      const normalized = args.code.replace(/\\r\\n/g, "\\n");
      const lines = normalized.split("\\n");
      title = "Code (" + lines.length + " lines)";
      formatted = normalized;
    } else if (typeof args.capability_id === "string") {
      title = "Call · " + args.capability_id;
      formatted = JSON.stringify(args.arguments || {}, null, 2);
    } else if (Array.isArray(args.steps) && args.steps.length > 0) {
      title = "Workflow (" + args.steps.length + " steps)";
      formatted = JSON.stringify(args.steps, null, 2);
    } else if (typeof args.snippet_id === "string") {
      title = "Snippet · " + args.snippet_id; formatted = args.snippet_id;
    }
    if (formatted) {
      inputTitle.textContent = title;
      inputPre.textContent = formatted;
      inputSection.classList.remove("hidden");
      notifySize();
    }
  }

  function setOutputText(text) {
    outputPre.textContent = text;
    outputTitle.textContent = text ? "Output (" + text.split("\\n").length + " lines)" : "Output";
    outputSection.classList.remove("hidden");
    notifySize();
  }

  function setBanner(message, command) {
    if (!message) { banner.classList.add("hidden"); return; }
    banner.classList.remove("hidden");
    bannerTitle.textContent = "Errore";
    bannerBody.textContent = message;
    approveCommand = command || "";
    copyApproveBtn.classList.toggle("hidden", !command);
    notifySize();
  }

  function setNotes(text) {
    if (!text) { notesSection.classList.add("hidden"); return; }
    notesBody.textContent = text;
    notesSection.classList.remove("hidden");
    notifySize();
  }

  function wireCopy(btn, getter, label) {
    btn.addEventListener("click", () => {
      const val = getter();
      navigator.clipboard.writeText(val).then(() => {
        const old = btn.textContent; btn.textContent = "Copiato"; setTimeout(() => btn.textContent = label, 1200);
      });
    });
  }

  wireCopy(copyInputBtn, () => inputPre.textContent || "", "Copy");
  wireCopy(copyOutputBtn, () => outputPre.textContent || "", "Copy");
  wireCopy(copyApproveBtn, () => approveCommand, "Copy approve cmd");

  expandOutputBtn.addEventListener("click", () => {
    const expanded = outputBox.getAttribute("data-expanded") === "true";
    const next = !expanded;
    outputBox.setAttribute("data-expanded", next ? "true" : "false");
    expandOutputBtn.setAttribute("aria-expanded", String(next));
    expandOutputBtn.textContent = next ? "Collapse" : "Expand";
    outputBox.style.maxHeight = next ? "none" : "360px";
    notifySize();
  });

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    if (ctx.theme === "dark" || ctx.theme === "light") {
      root.setAttribute("data-theme", ctx.theme);
    }
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === "object") {
      Object.entries(vars).forEach(([k, v]) => {
        if (typeof k === "string" && k.startsWith("--") && typeof v === "string") {
          root.style.setProperty(k, v);
        }
      });
    }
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
        applyHostContext(msg.result.hostContext);
        window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*");
        notifySize();
        return;
      }
      if (msg.method === "ui/notifications/host-context-changed") {
        applyHostContext(msg.params);
        return;
      }
      if (msg.method === "ui/notifications/tool-input" && msg.params) {
        renderInput(msg.params.arguments);
        setMeta(msg.params.result || {});
        return;
      }
      if (msg.method === "ui/notifications/tool-result" && msg.params) {
        const sc = msg.params.structuredContent;
        if (sc && typeof sc === "object") {
          if (typeof sc.status === "string") setStatus(sc.status);
          const payload = sc.data !== undefined ? sc.data : sc;
          const out = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
          setOutputText(out);
          setMeta(sc);
          const errMsg = sc.error
            ? (typeof sc.error === "string" ? sc.error : (sc.error.message || sc.error.code || "Execution error"))
            : (sc.status === "FAILED" || sc.status === "DENIED" ? sc.status : null);
          setBanner(errMsg, sc.approveCommand || null);
        } else if (Array.isArray(msg.params.content) && msg.params.content[0] && typeof msg.params.content[0].text === "string") {
          setOutputText(msg.params.content[0].text);
        }
        notifySize();
      }
    });
    window.parent.postMessage({ jsonrpc: "2.0", id: initReqId, method: "ui/initialize", params: { appInfo: { name: "codemode-execute-card", version: "0.3.0" }, appCapabilities: {}, protocolVersion: "2026-01-26" } }, "*");
  }
})();
</script>
</body>
</html>`;
  return html;
}
