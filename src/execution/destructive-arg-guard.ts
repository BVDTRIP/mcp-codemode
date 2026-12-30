export interface DestructiveArgGuardResult {
  blocked: boolean;
  reason?: string;
  matchedPattern?: string;
}

const SHELL_TOOL_RE =
  /(?:^|__|[_-])fastsh(?:__|[_-]|$)|^(?:shell|bash|powershell|cmd)__(?:run|exec|command|session)/i;

const COMMIT_MSG_RE = /(?:-m|--message)(?:=|\s+)(?:"[^"]*"|'[^']*')/g;

const ARG_TOK = `(?:"[^"]*"|'[^']*'|\\S+)`;
const GIT_GLOBAL_FLAG = `(?:-[Cc]\\s+${ARG_TOK}|--(?:git-dir|work-tree|namespace|config-env|super-prefix)(?:=${ARG_TOK}|\\s+${ARG_TOK})|-[Pp]|--no-pager|--bare|--no-optional-locks|--literal-pathspecs|--no-replace-objects)`;
const GIT_PREFIX = `\\bgit(?:\\.exe)?(?:\\s+${GIT_GLOBAL_FLAG})*\\s+`;

const DESTRUCTIVE_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp; isGit?: boolean }> = [
  {
    label: "git reset --hard",
    regex: new RegExp(`${GIT_PREFIX}reset\\b[^\\n;&|]*--hard\\b`, "i"),
    isGit: true,
  },
  {
    label: "git push --force / -f",
    regex: new RegExp(
      `${GIT_PREFIX}push\\b[^\\n;&|]*(?:\\s--force(?!-with-lease|-if-includes)\\b|\\s-(?!-)[a-zA-Z]*f[a-zA-Z]*\\b)`,
      "i",
    ),
    isGit: true,
  },
  {
    label: "git clean -f",
    regex: new RegExp(
      `${GIT_PREFIX}clean\\b[^\\n;&|]*(?:\\s--force\\b|\\s-(?!-)[a-zA-Z]*f[a-zA-Z]*\\b)`,
      "i",
    ),
    isGit: true,
  },
  {
    label: "rm -rf on critical path",
    regex:
      /\brm\b[^\n;&|]*(?:\s-(?!-)[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|\s-(?!-)[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|\s(?:--recursive|-r)\b[^\n;&|]*\s(?:--force|-f)\b|\s(?:--force|-f)\b[^\n;&|]*\s(?:--recursive|-r)\b)[^\n;&|]*\s["']?(?:\/\*?|\*|~(?:\/\*?)?|\$HOME(?:\/\*?)?|%USERPROFILE%(?:\\\*?)?|[a-zA-Z]:[\\/]\*?|\.\.?[\\/]?)["']?(?:\s|$|[;&|])/i,
  },
  {
    label: "Remove-Item -Recurse -Force on critical path",
    regex:
      /\b(?:Remove-Item|ri|del|rd|rmdir)\b(?=[^\n;&|]*(?:-Recurse\b|-r\b))(?=[^\n;&|]*(?:-Force\b|-fo\b))[^\n;&|]*\s["']?(?:[a-zA-Z]:[\\/]\*?|[\\/]\*?|\*|~(?:[\\/]\*?)?|\$HOME(?:[\\/]\*?)?|\$env:USERPROFILE(?:[\\/]\*?)?|\.\.?[\\/]?)["']?(?:\s|$|[;&|])/i,
  },
  {
    label: "format volume/drive",
    regex: /(?:^|[;&|]\s*)(?:format(?:\.com)?\s+[a-zA-Z]:|Format-Volume\b)/i,
  },
  {
    label: "diskpart",
    regex: /\bdiskpart(?:\.exe)?\b/i,
  },
  {
    label: "bcdedit",
    regex: /\bbcdedit(?:\.exe)?\b/i,
  },
  {
    label: "reg delete",
    regex: /\breg(?:\.exe)?\s+delete\b/i,
  },
  {
    label: "Stop-Computer",
    regex: /\bStop-Computer\b/i,
  },
  {
    label: "Restart-Computer",
    regex: /\bRestart-Computer\b/i,
  },
  {
    label: "shutdown /s or /r",
    regex: /\bshutdown(?:\.exe)?\s+(?:[^\n;&|]*\s)?(?:\/[sr]|-[sr])\b/i,
  },
];

function extractCommandStrings(args: Record<string, unknown> | undefined): string[] {
  if (!args || typeof args !== "object") return [];
  const out: string[] = [];

  for (const key of ["cmd", "command", "CommandLine", "input"] as const) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      out.push(val);
    }
  }

  if (Array.isArray(args.cmds)) {
    for (const item of args.cmds) {
      if (typeof item === "string" && item.trim().length > 0) {
        out.push(item);
      }
    }
  }

  if (Array.isArray(args.jobs)) {
    for (const job of args.jobs) {
      if (job && typeof job === "object") {
        const j = job as Record<string, unknown>;
        for (const key of ["cmd", "command"] as const) {
          const val = j[key];
          if (typeof val === "string" && val.trim().length > 0) {
            out.push(val);
          }
        }
      }
    }
  }

  return out;
}

export function evaluateDestructiveArgs(
  canonicalId: string,
  args: Record<string, unknown> | undefined,
): DestructiveArgGuardResult {
  if (!SHELL_TOOL_RE.test(canonicalId)) {
    return { blocked: false };
  }

  const commands = extractCommandStrings(args);
  if (commands.length === 0) {
    return { blocked: false };
  }

  for (const rawCmd of commands) {
    const sanitizedGit = rawCmd.replace(COMMIT_MSG_RE, '""');
    for (const pat of DESTRUCTIVE_PATTERNS) {
      const target = pat.isGit ? sanitizedGit : rawCmd;
      if (pat.regex.test(target)) {
        return {
          blocked: true,
          matchedPattern: pat.label,
          reason: `Destructive argument detected on '${canonicalId}' (matched: ${pat.label})`,
        };
      }
    }
  }

  return { blocked: false };
}
