import net from "node:net";

const EXTENDED_UNC_PREFIX = "\\\\?\\UNC\\";
const EXTENDED_PATH_PREFIX = "\\\\?\\";

export function interpolateMacro(value: string, pluginRoot?: string): string {
  if (!pluginRoot) return value;
  return value.split("${PLUGIN_ROOT}").join(pluginRoot);
}

export function stripWindowsExtendedPrefix(filePath: string): string {
  if (filePath.startsWith(EXTENDED_UNC_PREFIX)) {
    return `\\\\${filePath.slice(EXTENDED_UNC_PREFIX.length)}`;
  }
  if (filePath.startsWith(EXTENDED_PATH_PREFIX)) {
    return filePath.slice(EXTENDED_PATH_PREFIX.length);
  }
  return filePath;
}

/**
 * Normalizes Windows extended path prefixes and `${PLUGIN_ROOT}` macros without manually wrapping
 * `.cmd`/`.bat` in `cmd.exe`, because `@modelcontextprotocol/sdk`'s `StdioClientTransport` delegates
 * directly to `cross-spawn`, which handles `.cmd`/`.bat` with CVE-2024-24576 (BatBadBut) escaping
 * (`/d /e:on /v:off /s /c`) and `windowsVerbatimArguments: true`.
 */
export function normalizeWindowsCommand(
  command: string,
  args: string[] = [],
  pluginRoot?: string,
): { command: string; args: string[] } {
  const cleanCmd = stripWindowsExtendedPrefix(interpolateMacro(command, pluginRoot));
  const cleanArgs = args.map((a) => stripWindowsExtendedPrefix(interpolateMacro(String(a), pluginRoot)));
  return { command: cleanCmd, args: cleanArgs };
}

export function checkTcpPrerequisite(
  host: string,
  port: number,
  timeoutMs = 300,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, host);
  });
}
