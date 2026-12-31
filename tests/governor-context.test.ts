import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ContextOptimizer,
  estimateTokens,
  type ExactTokenizer,
} from "../src/governor/context-optimizer.ts";

describe("ContextOptimizer", () => {
  it("distinguishes bytes, chars, and tokens for multibyte UTF-8 and supports ExactTokenizer vs heuristic", () => {
    const multibyteText = '{"greeting": "こんにちは世界 🚀"}';

    // Heuristic path
    const heuristic = estimateTokens(multibyteText);
    assert.equal(heuristic.bytes, Buffer.byteLength(multibyteText, "utf8"));
    assert.equal(heuristic.chars, multibyteText.length);
    assert.ok(heuristic.bytes > heuristic.chars, "UTF-8 bytes must exceed JS char count for multibyte text");
    assert.ok(heuristic.tokens > 0);
    assert.equal(heuristic.method, "heuristic_cl100k_approx");
    assert.equal(heuristic.isEstimate, true);

    // Custom ExactTokenizer path
    const customTokenizer: ExactTokenizer = (text) => text.split(/\s+/).length * 3;
    const exact = estimateTokens(multibyteText, customTokenizer);
    assert.equal(exact.bytes, Buffer.byteLength(multibyteText, "utf8"));
    assert.equal(exact.chars, multibyteText.length);
    assert.equal(exact.tokens, customTokenizer(multibyteText));
    assert.equal(exact.method, "tokenizer");
    assert.equal(exact.isEstimate, false);

    // Empty text edge case
    const empty = estimateTokens("");
    assert.equal(empty.bytes, 0);
    assert.equal(empty.chars, 0);
    assert.equal(empty.tokens, 0);
  });

  it("detects duplicate payloads within a session while isolating across sessions", () => {
    const optimizer = new ContextOptimizer({
      duplicateWindowSize: 4,
      largePayloadTokens: 3000,
    });
    const payload = JSON.stringify({ items: [1, 2, 3], status: "ok" });

    // First delivery in sess-1: not duplicate
    const first = optimizer.analyzePayload({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "github__list_issues",
      payloadText: payload,
    });
    assert.equal(first.isDuplicatePayload, false);
    assert.equal(first.duplicateOfHash, undefined);
    assert.equal(first.isOversized, false);

    // Second identical delivery in sess-1: duplicate with advisory
    const second = optimizer.analyzePayload({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "github__list_issues",
      payloadText: payload,
    });
    assert.equal(second.isDuplicatePayload, true);
    assert.ok(second.duplicateOfHash);
    assert.ok(second.advisory && /reuse/i.test(second.advisory));

    // Same payload in a different session: NOT duplicate
    const otherSession = optimizer.analyzePayload({
      projectId: "proj-a",
      sessionId: "sess-2",
      capabilityId: "github__list_issues",
      payloadText: payload,
    });
    assert.equal(otherSession.isDuplicatePayload, false);
  });

  it("flags oversized payloads and returns an in-sandbox filtering advisory", () => {
    const optimizer = new ContextOptimizer({
      largePayloadTokens: 50,
      duplicateWindowSize: 16,
    });
    const largePayload = JSON.stringify(
      Array.from({ length: 40 }, (_, i) => ({
        id: i,
        title: `Issue number ${i} with descriptive text`,
        status: "open",
      })),
    );

    const result = optimizer.analyzePayload({
      projectId: "proj-a",
      sessionId: "sess-1",
      capabilityId: "github__list_issues",
      payloadText: largePayload,
    });

    assert.equal(result.isOversized, true);
    assert.ok(result.tokenEstimate.tokens >= 50);
    assert.ok(result.advisory && /filter|project/i.test(result.advisory));
  });

  it("calculates MCP schema definition overhead and savings from excluded servers and capabilities", () => {
    const optimizer = new ContextOptimizer();
    const schemas = [
      { serverId: "github", capabilityId: "github__list_issues", schemaTokensEst: 400 },
      { serverId: "github", capabilityId: "github__create_pr", schemaTokensEst: 600 },
      { serverId: "slack", capabilityId: "slack__post_message", schemaTokensEst: 300 },
      { serverId: "fastsh", capabilityId: "fastsh__run", schemaTokensEst: 250 },
    ];

    const overhead = optimizer.estimateSchemaOverhead(
      schemas,
      new Set(["slack"]),
      new Set(["github__create_pr"]),
    );

    assert.equal(overhead.totalTokens, 1550);
    assert.equal(overhead.excludedTokens, 900);
    assert.equal(overhead.activeTokens, 650);
  });
});
