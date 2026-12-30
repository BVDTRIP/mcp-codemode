import test from "node:test";
import assert from "node:assert/strict";
import { redactSecrets, redactText } from "../src/security/redactor.ts";

test("redacts sensitive keys, Bearer headers, ghp_ and explicit secret values", () => {
  const raw = {
    env: { HF_API_KEY: "hf_super_secret_value", SAFE_VAR: "visible" },
    headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.secret" },
    stderr: "failed with token ghp_" + "1234567890abcdefghijklmnopqrstuv and customVal99",
  };
  const clean = redactSecrets(raw, ["customVal99"]) as Record<string, any>;
  assert.equal(clean.env.SAFE_VAR, "visible");
  assert.match(clean.env.HF_API_KEY, /^\[REDACTED/);
  assert.doesNotMatch(JSON.stringify(clean), /hf_super_secret_value|eyJhbGci|ghp_12345|customVal99/);
  assert.doesNotMatch(redactText("Bearer secret123", []), /secret123/);
});
