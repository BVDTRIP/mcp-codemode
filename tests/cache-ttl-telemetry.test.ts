import assert from "node:assert/strict";
import test from "node:test";
import {
  CACHE_TTL_WARN_MS,
  buildCacheTtlWarning,
} from "../src/execution/execution-router.ts";

test("CACHE_TTL_WARN_MS is 55_000", () => {
  assert.equal(CACHE_TTL_WARN_MS, 55_000);
});

test("buildCacheTtlWarning returns undefined below threshold and concise warning at/above threshold", () => {
  assert.equal(buildCacheTtlWarning(12_000), undefined);
  assert.equal(buildCacheTtlWarning(54_999), undefined);
  const warn = buildCacheTtlWarning(58_500);
  assert.ok(warn);
  assert.ok(warn.includes("60s"));
  assert.ok(warn.includes("58.5s"));
});
