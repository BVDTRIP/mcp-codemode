import { createHash } from "node:crypto";
import type {
  ContextAnalysisResult,
  GovernorContextOptimizerConfig,
  TokenEstimate,
} from "./types.ts";

export type ExactTokenizer = (text: string) => number;

export interface PayloadAnalysisInput {
  projectId: string;
  sessionId: string;
  capabilityId: string;
  payloadText: string;
  schemaTokensEst?: number;
  tokenizer?: ExactTokenizer;
}

export interface SchemaOverheadEntry {
  serverId: string;
  capabilityId: string;
  schemaTokensEst: number;
}

export interface SchemaOverheadResult {
  totalTokens: number;
  excludedTokens: number;
  activeTokens: number;
}

const DEFAULT_LARGE_PAYLOAD_TOKENS = 3000;
const DEFAULT_DUPLICATE_WINDOW_SIZE = 64;
const MAX_TRACKED_SESSIONS = 512;

const STRUCTURAL_SEGMENT_RE =
  /[A-Za-z0-9_]+|[ \t\r\n]+|[\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]+|[^\x00-\x7F]/gu;

function estimateHeuristicTokens(text: string): number {
  if (text.length === 0) return 0;

  let tokens = 0;
  for (const match of text.matchAll(STRUCTURAL_SEGMENT_RE)) {
    const segment = match[0];
    const firstCode = segment.codePointAt(0) ?? 0;

    if (firstCode > 0x7f) {
      // Non-ASCII / multibyte UTF-8 characters (CJK, emoji, accented scripts)
      const byteLen = Buffer.byteLength(segment, "utf8");
      tokens += Math.ceil(byteLen / 1.5);
    } else if (/^[A-Za-z0-9_]+$/.test(segment)) {
      // ASCII words, identifiers, and numeric literals (~4 chars/token)
      tokens += Math.ceil(segment.length / 4);
    } else if (/^[ \t\r\n]+$/.test(segment)) {
      // Newlines and repeated indentation whitespace
      const newlines = (segment.match(/\n/g) ?? []).length;
      const otherWs = segment.length - newlines;
      tokens += Math.ceil(newlines * 0.75) + (otherWs > 1 ? Math.ceil(otherWs / 4) : 0);
    } else {
      // JSON/code punctuation runs
      tokens += Math.ceil(segment.length / 2);
    }
  }

  return Math.max(1, tokens);
}

export function estimateTokens(text: string, tokenizer?: ExactTokenizer): TokenEstimate {
  const bytes = Buffer.byteLength(text, "utf8");
  const chars = text.length;

  if (tokenizer) {
    return {
      bytes,
      chars,
      tokens: Math.max(0, Math.floor(tokenizer(text))),
      method: "tokenizer",
      isEstimate: false,
    };
  }

  return {
    bytes,
    chars,
    tokens: estimateHeuristicTokens(text),
    method: "heuristic_cl100k_approx",
    isEstimate: true,
  };
}

function normalizePayload(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function hashPayload(text: string): string {
  return createHash("sha256").update(normalizePayload(text)).digest("hex");
}

function makeSessionKey(projectId: string, sessionId: string): string {
  return `${projectId}::${sessionId}`;
}

export class ContextOptimizer {
  private readonly largePayloadTokens: number;
  private readonly duplicateWindowSize: number;
  private readonly tokenizer?: ExactTokenizer;
  private readonly sessionWindows = new Map<string, Set<string>>();

  constructor(
    opts?: Partial<GovernorContextOptimizerConfig> & { tokenizer?: ExactTokenizer },
  ) {
    this.largePayloadTokens = Math.max(
      1,
      opts?.largePayloadTokens ?? DEFAULT_LARGE_PAYLOAD_TOKENS,
    );
    this.duplicateWindowSize = Math.max(
      1,
      opts?.duplicateWindowSize ?? DEFAULT_DUPLICATE_WINDOW_SIZE,
    );
    this.tokenizer = opts?.tokenizer;
  }

  estimateTokens(text: string, tokenizer?: ExactTokenizer): TokenEstimate {
    return estimateTokens(text, tokenizer ?? this.tokenizer);
  }

  analyzePayload(input: PayloadAnalysisInput): ContextAnalysisResult {
    const tokenEstimate = this.estimateTokens(input.payloadText, input.tokenizer);
    const payloadHash = hashPayload(input.payloadText);
    const sessionKey = makeSessionKey(input.projectId, input.sessionId);

    let window = this.sessionWindows.get(sessionKey);
    if (!window) {
      window = new Set<string>();
      this.sessionWindows.set(sessionKey, window);
      if (this.sessionWindows.size > MAX_TRACKED_SESSIONS) {
        const oldestSession = this.sessionWindows.keys().next().value;
        if (oldestSession !== undefined) {
          this.sessionWindows.delete(oldestSession);
        }
      }
    } else {
      // Refresh session recency in outer map
      this.sessionWindows.delete(sessionKey);
      this.sessionWindows.set(sessionKey, window);
    }

    const isDuplicatePayload = window.has(payloadHash);
    if (isDuplicatePayload) {
      // Refresh hash recency in LRU window
      window.delete(payloadHash);
      window.add(payloadHash);
    } else {
      window.add(payloadHash);
      if (window.size > this.duplicateWindowSize) {
        const oldestHash = window.values().next().value;
        if (oldestHash !== undefined) {
          window.delete(oldestHash);
        }
      }
    }

    const isOversized = tokenEstimate.tokens >= this.largePayloadTokens;

    const advisories: string[] = [];
    if (isDuplicatePayload) {
      advisories.push(
        `Duplicate payload from ${input.capabilityId} already delivered in this session; reuse prior result instead of re-fetching.`,
      );
    }
    if (isOversized) {
      advisories.push(
        `Oversized payload (~${tokenEstimate.tokens} tokens, ${tokenEstimate.bytes} bytes) from ${input.capabilityId}; filter or project fields in-sandbox before returning.`,
      );
    }

    return {
      tokenEstimate,
      isDuplicatePayload,
      ...(isDuplicatePayload ? { duplicateOfHash: payloadHash } : {}),
      isOversized,
      ...(advisories.length > 0 ? { advisory: advisories.join(" ") } : {}),
    };
  }

  estimateSchemaOverhead(
    schemas: SchemaOverheadEntry[],
    excludedServerIds: Set<string>,
    excludedCapabilityIds: Set<string>,
  ): SchemaOverheadResult {
    let excludedTokens = 0;
    let activeTokens = 0;

    for (const schema of schemas) {
      const tokens = Math.max(0, Math.floor(schema.schemaTokensEst));
      if (
        excludedServerIds.has(schema.serverId) ||
        excludedCapabilityIds.has(schema.capabilityId)
      ) {
        excludedTokens += tokens;
      } else {
        activeTokens += tokens;
      }
    }

    return {
      totalTokens: excludedTokens + activeTokens,
      excludedTokens,
      activeTokens,
    };
  }
}
