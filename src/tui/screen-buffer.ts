const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function terminalText(text: string): string {
  return text
    .replace(/[\x1b][\]P^_X][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/[\x90\x98\x9d-\x9f][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "");
}

function widthOf(cluster: string): number {
  if (/^[\p{Mark}\u200d\ufe0f]+$/u.test(cluster)) return 0;
  if (/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u.test(cluster)) return 2;
  return 1;
}

export function padText(text: string, width: number, pad = false, ascii = false): string {
  const safe = terminalText(text).replace(ascii ? /[^\x20-\x7e]/gu : /$^/, "?");
  let used = 0;
  let out = "";
  for (const { segment } of graphemes.segment(safe)) {
    const cells = widthOf(segment);
    if (!cells) continue;
    if (used + cells > width) break;
    used += cells;
    out += segment;
  }
  return pad ? out + " ".repeat(Math.max(0, width - used)) : out;
}

export function clipText(text: string, width: number): string {
  return padText(text, width);
}

export function layoutFor(width: number): "wide" | "split" | "stacked" {
  return width >= 120 ? "wide" : width >= 90 ? "split" : "stacked";
}

export class ScreenBuffer {
  private readonly lines: Array<{ text: string; style: string }>;
  constructor(readonly width: number, readonly height: number, readonly ascii = false) {
    this.lines = Array.from({ length: height }, () => ({ text: "", style: "" }));
  }

  setLine(y: number, text: string, style = ""): void {
    if (y >= 0 && y < this.height) this.lines[y] = { text: padText(text, this.width, false, this.ascii), style };
  }

  plain(): string {
    return this.lines.map(({ text }) => text.trimEnd()).join("\n") + "\n";
  }

  diff(previous?: ScreenBuffer): string {
    const resized = !previous || previous.width !== this.width || previous.height !== this.height;
    let output = resized ? "\x1b[2J" : "";
    for (const [y, { text, style }] of this.lines.entries()) {
      const old = previous?.lines[y];
      if (!resized && old?.text === text && old.style === style) continue;
      output += `\x1b[${y + 1};1H\x1b[2K${style}${text}${style ? "\x1b[0m" : ""}`;
    }
    return output;
  }
}
