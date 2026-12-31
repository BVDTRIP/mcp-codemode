import { renderSharedUiHelpers, renderSharedUiStyles } from "./ui-design-system.ts";

export const CODEMODE_EXECUTE_CARD_URI = "ui://codemode/execute-card.html";
export const CODEMODE_EXECUTE_CARD_MIME = "text/html;profile=mcp-app";


import { renderStaticCardHtml } from "./execute-card-astryx/static-card.js";

export function renderExecuteCardHtml(): string {
  return renderStaticCardHtml();
}
