import assert from "node:assert/strict";
import test from "node:test";
import {
  computeWaterFillBudgets,
  fitNamedSectionsToByteBudget,
  sliceUtf8Safe,
} from "../src/execution/payload-budget.ts";

test("computeWaterFillBudgets preserves small sections and caps only oversized ones", () => {
  assert.deepEqual(
    computeWaterFillBudgets([500, 500, 50_000, 500], 10_000),
    [500, 500, 8_500, 500],
  );
  assert.deepEqual(
    computeWaterFillBudgets([5_000, 5_000, 5_000], 9_000),
    [3_000, 3_000, 3_000],
  );
  assert.deepEqual(computeWaterFillBudgets([], 1_000), []);
});

test("sliceUtf8Safe never splits multi-byte UTF-8 or surrogate pairs", () => {
  const input = "hello 🚀 world café";
  for (let maxBytes = 0; maxBytes <= Buffer.byteLength(input, "utf8"); maxBytes++) {
    const sliced = sliceUtf8Safe(input, maxBytes);
    assert.ok(Buffer.byteLength(sliced, "utf8") <= maxBytes);
    assert.equal(sliced.includes("\uFFFD"), false);
  }
});

test("fitNamedSectionsToByteBudget preserves small siblings while trimming oversized section", () => {
  const sections = [
    { key: "status", text: "clean" },
    { key: "branch", text: "master" },
    { key: "hugeLog", text: "L".repeat(20_000) },
    { key: "count", text: "42" },
  ];
  const res = fitNamedSectionsToByteBudget(sections, 2_000);
  assert.equal(res.truncated, true);
  assert.ok(res.totalBytes <= 2_000);
  const byKey = Object.fromEntries(res.entries.map((e) => [e.key, e]));
  assert.equal(byKey.status.text, "clean");
  assert.equal(byKey.status.truncated, false);
  assert.equal(byKey.branch.text, "master");
  assert.equal(byKey.branch.truncated, false);
  assert.equal(byKey.count.text, "42");
  assert.equal(byKey.count.truncated, false);
  assert.equal(byKey.hugeLog.truncated, true);
  assert.ok(byKey.hugeLog.text.includes("TRUNCATED"));
});
