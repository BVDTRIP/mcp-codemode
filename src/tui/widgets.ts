import { ScreenBuffer, layoutFor, padText } from "./screen-buffer.ts";
import { terminalTheme } from "./theme.ts";
import { VIEWS, type View, type ViewData } from "./views.ts";

export function drawFrame(width: number, height: number, view: View, data: ViewData, selected: number, offset: number, footer: string, theme = terminalTheme({ NO_COLOR: "" }, 0)) {
  const frame = new ScreenBuffer(width, height, theme.ascii);
  frame.setLine(0, `CODE MODE  /  ${view.toUpperCase()}`, theme.title);
  const layout = layoutFor(width);
  const nav = VIEWS.map((name, i) => `${i + 1}:${name}`).join("  ");
  if (layout !== "wide") {
    frame.setLine(1, width >= 115 ? nav : VIEWS.slice(0, 5).map((name, i) => `${i + 1}:${name}`).join("  "));
    if (width < 115) frame.setLine(2, VIEWS.slice(5).map((name, i) => `${i + 6}:${name}`).join("  "));
  }
  const row = data.rows[selected];
  const ascii = theme.ascii;
  const border = ascii ? " | " : " │ ";
  const col = (s: string, w: number) => padText(s, w, true, ascii);
  const mark = (i: number) => i === selected ? "> " : "  ";
  let y = layout === "wide" ? 2 : 4;
  if (layout === "stacked") {
    const summaryLines = Math.min(data.summary.length, Math.max(0, Math.floor((height - y - 2) / 4)));
    for (const summary of data.summary.slice(0, summaryLines)) frame.setLine(y++, summary);
    const listHeight = Math.max(1, Math.floor((height - y - 2) / 2));
    const start = Math.max(0, selected - listHeight + 1);
    for (let i = 0; i < listHeight && y < height - 2; i++) {
      const item = data.rows[start + i];
      frame.setLine(y++, item ? mark(start + i) + item.title : i ? "" : "No records", start + i === selected && item ? theme.selected : "");
    }
    if (y < height - 1) frame.setLine(y++, "INSPECTOR", theme.title);
    for (const detail of (row?.detail ?? data.summary).slice(offset)) {
      if (y >= height - 1) break;
      frame.setLine(y++, detail);
    }
  } else {
    const wide = layout === "wide";
    const navWidth = wide ? 18 : 0;
    const listWidth = Math.floor((width - navWidth - (wide ? 6 : 3)) / 2);
    const prefix = (left: string, list: string) => (wide ? col(left, navWidth) + border : "") + col(list, listWidth) + border;
    frame.setLine(y++, prefix("VIEWS", "RECORDS") + "INSPECTOR", theme.title);
    const listHeight = Math.max(1, height - y - 1);
    const start = Math.max(0, selected - listHeight + 1);
    const inspector = [...data.summary, ...(row?.detail.length ? ["", ...row.detail] : [])].slice(offset);
    for (let i = 0; i < listHeight; i++) {
      const item = data.rows[start + i];
      const name = VIEWS[i];
      frame.setLine(y++, prefix(name ? `${name === view ? ">" : " "} ${i + 1}:${name}` : "", item ? mark(start + i) + item.title : i ? "" : "No records") + (inspector[i] ?? ""), item && start + i === selected ? theme.selected : "");
    }
  }
  frame.setLine(height - 1, footer, theme.title);
  return frame;
}
