import { writeFile } from "node:fs/promises";
import { createKeyParser } from "./keymap.ts";
import { terminalText, type ScreenBuffer } from "./screen-buffer.ts";
import { terminalTheme } from "./theme.ts";
import { VIEWS, type TuiSource, type View, type ViewData } from "./views.ts";
import { drawFrame } from "./widgets.ts";

const FOOTER = "1-9 views  / filter  Enter inspect  Tab focus  r refresh  q exit";
const PENDING: ViewData = { summary: ["Loading…"], rows: [] };
const UNAVAILABLE: ViewData = { summary: ["Source unavailable"], rows: [] };

export async function captureSnapshot(source: TuiSource, view: View, width = 100, height = 28, query = "") {
  const data = await source(view, query).catch(() => UNAVAILABLE);
  return drawFrame(width, height, view, data, 0, 0, FOOTER).plain();
}

export async function runTui(source: TuiSource, initialView: View, initialQuery = ""): Promise<void> {
  const input = process.stdin;
  const output = process.stdout;
  const wasRaw = input.isRaw;
  const wasPaused = input.isPaused();
  const theme = terminalTheme(process.env, output.getColorDepth());
  const parse = createKeyParser();
  let view = initialView;
  let traceId: string | undefined;
  let query = initialQuery;
  let editing: string | null = null;
  let selected = 0;
  let offset = 0;
  let inspect = false;
  let data = PENDING;
  let previous: ScreenBuffer | undefined;
  let message = "";
  let generation = 0;
  let inFlight: Promise<void> | undefined;
  let stopped = false;
  let running = false;
  let resolve!: () => void;
  const finished = new Promise<void>((done) => { resolve = done; });
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let decoder = new TextDecoder();
  let exporting: Promise<void> | undefined;

  function render() {
    if (stopped) return;
    const footer = editing !== null ? `FILTER / ${editing}    Enter apply  Esc cancel` : message || (view === "audit" ? `${FOOTER}  x export` : FOOTER);
    // Avoid writing the last column: some VT hosts wrap eagerly.
    const frame = drawFrame(Math.max(1, (output.columns || 80) - 1), Math.max(1, output.rows || 24), view, data, selected, offset, footer, theme);
    const diff = frame.diff(previous);
    if (diff) output.write(diff);
    previous = frame;
  }
  function refresh() {
    generation++;
    if (inFlight) return;
    inFlight = (async () => {
      let request: number;
      do {
        request = generation;
        const report = await source(view, query, traceId).catch(() => UNAVAILABLE);
        if (stopped) return;
        if (request === generation) {
          data = report;
          selected = Math.min(selected, Math.max(0, data.rows.length - 1));
          render();
        }
      } while (request !== generation);
    })().catch(stop).finally(() => { inFlight = undefined; });
  }
  function stop() {
    stopped = true;
    resolve();
  }
  function switchTo(next: View, id?: string) {
    view = next;
    traceId = id;
    data = PENDING;
    query = message = "";
    selected = offset = 0;
    inspect = false;
    refresh();
  }
  function handle(key: string) {
    if (key === "ctrlC") { stop(); return; }
    if (editing !== null) {
      if (key === "escape") editing = null;
      else if (key === "enter") {
        query = terminalText(editing);
        editing = null;
        selected = offset = 0;
        refresh();
      } else if (key === "backspace") editing = [...editing].slice(0, -1).join("");
      else if ([...key].length === 1 && editing.length < 200) editing += key;
      return;
    }
    if (key === "q") { stop(); return; }
    message = "";
    if (/^[1-9]$/.test(key)) switchTo(VIEWS[Number(key) - 1]);
    else if (key === "/") editing = query;
    else if (key === "escape" && view === "trace" && traceId) switchTo("trace");
    else if (key === "r") refresh();
    else if (key === "tab" || key === "shiftTab" || key === "left" || key === "right") { inspect = !inspect; message = inspect ? "Inspector focused  ↑ ↓ scroll  Tab records" : "Records focused  ↑ ↓ select  Tab inspector"; }
    else if (key === "enter") {
      const target = data.rows[selected]?.traceId;
      if (target) switchTo("trace", target);
      else { inspect = true; message = "Inspector focused  ↑ ↓ scroll  Tab records"; }
    } else if (key === "a") {
      message = "Approval requires the separate `approve` command; no token is issued here.";
    } else if (key === "x" && view === "audit" && !exporting) {
      const name = `codemode-audit-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      const payload = { view, summary: data.summary.map(terminalText), rows: data.rows.map(({ title, detail }) => ({ title: terminalText(title), detail: detail.map(terminalText) })) };
      exporting = writeFile(name, JSON.stringify(payload, null, 2) + "\n", { flag: "wx", mode: 0o600 }).then(
        () => { message = `Exported ${name}`; render(); },
        () => { message = "Audit export failed; no existing file was overwritten."; render(); },
      ).catch(stop).finally(() => { exporting = undefined; });
    } else {
      const delta = ({ up: -1, k: -1, down: 1, j: 1, pageUp: -8, pageDown: 8 } as Record<string, number>)[key];
      if (delta && inspect) offset = Math.max(0, Math.min(data.summary.length + (data.rows[selected]?.detail.length ?? 0), offset + delta));
      else if (delta) { selected = Math.max(0, Math.min(data.rows.length - 1, selected + delta)); offset = 0; }
    }
  }
  function onInput(chunk: Buffer | string) {
    clearTimeout(escapeTimer);
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    for (const key of parse(text)) { if (!stopped) handle(key); }
    render();
    if (!stopped) escapeTimer = setTimeout(() => {
      for (const key of parse("", true)) if (!stopped) handle(key);
      render();
    }, 60);
  }

  try {
    input.setRawMode(true);
    running = true;
    output.write("\x1b[?1049h\x1b[?25l");
    input.on("data", onInput);
    input.once("end", stop);
    input.once("error", stop);
    output.once("error", stop);
    output.on("resize", render);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    input.resume();
    render();
    refresh();
    poll = setInterval(() => { if (!inFlight && editing === null) refresh(); }, 2_500);
    await finished;
  } finally {
    stop();
    clearTimeout(escapeTimer);
    clearInterval(poll);
    input.off("data", onInput);
    input.off("end", stop);
    input.off("error", stop);
    output.off("error", stop);
    output.off("resize", render);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (running) {
      if (wasPaused || !wasRaw) input.pause();
      try { input.setRawMode(Boolean(wasRaw)); }
      finally { if (!output.destroyed) output.write("\x1b[0m\x1b[?25h\x1b[?1049l"); }
    }
    await Promise.allSettled([inFlight, exporting]);
  }
}
