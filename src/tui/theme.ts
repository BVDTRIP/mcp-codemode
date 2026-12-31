/**
 * Terminal TUI theme harmonized with assets/design-tokens.json
 * ("The product performs — Black and crimson": #0a0a0a / #151515 / #1f1f1f / #efefef / #d4263b).
 */
export function terminalTheme(env: NodeJS.ProcessEnv, colors: number) {
  const plain = "NO_COLOR" in env || env.TERM === "dumb";
  const trueColor = colors >= 24;
  return {
    ascii: env.CODEMODE_TUI_ASCII === "1" || env.TERM === "dumb",
    title: plain ? "" : trueColor ? "\x1b[1;38;2;239;239;239;48;2;21;21;21m" : "\x1b[1;37m",
    selected: plain ? "" : trueColor ? "\x1b[1;38;2;255;255;255;48;2;177;18;38m" : "\x1b[1;31m",
  };
}
