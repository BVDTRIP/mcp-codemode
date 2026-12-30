import test from "node:test";
import assert from "node:assert/strict";
import { parseExecJsonInput, parseCodeInput } from "../src/mcp-gateway/cli-runtime.ts";

test("parseExecJsonInput decodes base64 and stdin JSON payloads", () => {
  const b64 = Buffer.from('{"cmd":"echo hi","cwd":"C:/Users/dev"}', "utf-8").toString("base64");
  assert.deepEqual(parseExecJsonInput({ argsBase64: b64 }), { cmd: "echo hi", cwd: "C:/Users/dev" });
  assert.deepEqual(parseExecJsonInput({ stdinText: '{"limit":3}\n' }), { limit: 3 });
  assert.deepEqual(parseExecJsonInput({}), {});
});

test("parseExecJsonInput fails closed on malformed JSON or non-object JSON", () => {
  assert.throws(() => parseExecJsonInput({ inline: "{not-json" }), /Invalid JSON/i);
  assert.throws(() => parseExecJsonInput({ stdinText: "[1,2,3]" }), /JSON object/i);
  assert.throws(() => parseExecJsonInput({ argsBase64: "!!!not-base64!!!" }), /Invalid JSON|base64/i);
});

test("parseCodeInput decodes base64 and stdin JS code and rejects empty input", () => {
  const code = "async () => 42";
  const b64 = Buffer.from(code, "utf-8").toString("base64");
  assert.equal(parseCodeInput({ codeBase64: b64 }), code);
  assert.equal(parseCodeInput({ stdinText: "  async () => 1 \n" }), "async () => 1");
  assert.throws(() => parseCodeInput({}), /code is required/i);
});
