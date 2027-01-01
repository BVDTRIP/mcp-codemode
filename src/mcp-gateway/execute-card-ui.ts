import { renderStaticCardHtml } from "./execute-card-astryx/static-card.ts";

export const CODEMODE_EXECUTE_CARD_URI = "ui://codemode/execute-card.html";
export const CODEMODE_EXECUTE_CARD_MIME = "text/html;profile=mcp-app";

export function renderExecuteCardHtml(): string {
  return renderStaticCardHtml();
}
