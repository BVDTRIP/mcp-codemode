export function terminalTheme(env: NodeJS.ProcessEnv, colors: number) {
  const plain = "NO_COLOR" in env || env.TERM === "dumb";
  const trueColor = colors >= 24;
  return {
    ascii: env.CODEMODE_TUI_ASCII === "1" || env.TERM === "dumb",
    title: plain ? "" : trueColor ? "\x1b[1;38;2;20;184;166;48;2;13;17;23m" : "\x1b[1;36m",
    selected: plain ? "" : trueColor ? "\x1b[38;2;16;185;129;48;2;22;27;34m" : "\x1b[1;32m",
  };
}
