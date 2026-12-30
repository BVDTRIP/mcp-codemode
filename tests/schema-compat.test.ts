import assert from "node:assert/strict";
import test from "node:test";
import {
  coerceJsonStringContainer,
  formatValidationErrorWithExample,
} from "../src/execution/schema-validator.ts";

test("coerceJsonStringContainer parses JSON-stringified arrays and objects", () => {
  const arrRes = coerceJsonStringContainer<Array<{ id: string }>>(
    '[{"id":"s1","capabilityId":"fastsh__run","arguments":{}}]',
    "array",
  );
  assert.equal(arrRes.ok, true);
  if (arrRes.ok) {
    assert.equal(arrRes.coerced, true);
    assert.equal(arrRes.value.length, 1);
    assert.equal(arrRes.value[0].id, "s1");
  }

  const objRes = coerceJsonStringContainer<{ cmd: string }>('{"cmd":"ls"}', "object");
  assert.equal(objRes.ok, true);
  if (objRes.ok) {
    assert.equal(objRes.coerced, true);
    assert.deepEqual(objRes.value, { cmd: "ls" });
  }

  const passthrough = coerceJsonStringContainer<{ a: number }>({ a: 1 }, "object");
  assert.equal(passthrough.ok, true);
  if (passthrough.ok) {
    assert.equal(passthrough.coerced, false);
    assert.deepEqual(passthrough.value, { a: 1 });
  }
});

test("coerceJsonStringContainer rejects invalid JSON or wrong container kind with clear hint", () => {
  const badJson = coerceJsonStringContainer("not-json", "array");
  assert.equal(badJson.ok, false);
  if (!badJson.ok) {
    assert.ok(badJson.error.toLowerCase().includes("array"));
  }

  const wrongKind = coerceJsonStringContainer('{"a":1}', "array");
  assert.equal(wrongKind.ok, false);
  if (!wrongKind.ok) {
    assert.ok(wrongKind.error.toLowerCase().includes("array"));
  }
});

test("formatValidationErrorWithExample produces compact error with minimal valid example", () => {
  const msg = formatValidationErrorWithExample(
    "execute",
    ["/steps: must be array"],
    {
      mode: "workflow",
      steps: [{ id: "s1", capabilityId: "fastsh__run", arguments: { cmd: "git status" } }],
    },
  );
  assert.ok(Buffer.byteLength(msg, "utf8") <= 1500);
  assert.ok(msg.includes("/steps: must be array"));
  assert.ok(msg.includes('"mode":"workflow"'));
});
