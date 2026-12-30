export const DEFAULT_INLINE_RESULT_BYTES = 12_288;

export function resolveDefaultMaxResultBytes(fallbackBytes = 32_768): number {
  const raw = process.env.CODEMODE_MAX_RESULT_BYTES?.trim();
  if (!raw) return fallbackBytes;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 512 ? parsed : fallbackBytes;
}

export function computeWaterFillBudgets(
  sizes: readonly number[],
  totalBudget: number,
): number[] {
  const n = sizes.length;
  if (n === 0) return [];
  const safeBudget = Math.max(0, Math.floor(totalBudget));
  const indexed = sizes
    .map((size, idx) => ({ idx, size: Math.max(0, Math.floor(size)) }))
    .sort((a, b) => a.size - b.size);

  const budgets = new Array<number>(n).fill(0);
  let remaining = safeBudget;
  let remainingCount = n;

  for (const item of indexed) {
    const share = Math.floor(remaining / remainingCount);
    const alloc = Math.min(item.size, share);
    budgets[item.idx] = alloc;
    remaining -= alloc;
    remainingCount--;
  }

  return budgets;
}

export function sliceUtf8Safe(text: string, maxBytes: number): string {
  const cap = Math.max(0, Math.floor(maxBytes));
  if (cap === 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= cap) return text;

  const buf = Buffer.from(text, "utf8");
  const limit = Math.min(cap, buf.length);
  // Find start of the last UTF-8 sequence overlapping `limit - 1`
  let seqStart = limit - 1;
  while (seqStart > 0 && (buf[seqStart] & 0xc0) === 0x80) {
    seqStart--;
  }
  const lead = buf[seqStart];
  const expectedLen =
    (lead & 0x80) === 0
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : 4;
  const end = seqStart + expectedLen <= limit ? limit : seqStart;
  return buf.subarray(0, end).toString("utf8");
}

export function fitNamedSectionsToByteBudget(
  sections: ReadonlyArray<{ key: string; text: string }>,
  maxBytes: number,
): {
  entries: Array<{ key: string; text: string; truncated: boolean }>;
  totalBytes: number;
  truncated: boolean;
} {
  const sizes = sections.map((s) => Buffer.byteLength(s.text, "utf8"));
  const budgets = computeWaterFillBudgets(sizes, maxBytes);
  let totalBytes = 0;
  let anyTruncated = false;

  const entries = sections.map((section, i) => {
    const origBytes = sizes[i];
    const budget = budgets[i];
    if (origBytes <= budget) {
      totalBytes += origBytes;
      return { key: section.key, text: section.text, truncated: false };
    }
    anyTruncated = true;
    const suffix = ` --- TRUNCATED (${origBytes}B) ---`;
    const suffixBytes = Buffer.byteLength(suffix, "utf8");
    const trimmed =
      budget > suffixBytes
        ? sliceUtf8Safe(section.text, budget - suffixBytes) + suffix
        : sliceUtf8Safe(suffix, budget);
    const trimmedBytes = Buffer.byteLength(trimmed, "utf8");
    totalBytes += trimmedBytes;
    return { key: section.key, text: trimmed, truncated: true };
  });

  return { entries, totalBytes, truncated: anyTruncated };
}
