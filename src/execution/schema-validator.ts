import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const AjvDraft07 = require("ajv");
const Ajv2019 = require("ajv/dist/2019");
const Ajv2020 = require("ajv/dist/2020");

const ajv07 = new AjvDraft07({
  allErrors: false,
  strict: false,
  validateFormats: false,
});

const ajv2019 = new Ajv2019({
  allErrors: false,
  strict: false,
  validateFormats: false,
});

const ajv2020 = new Ajv2020({
  allErrors: false,
  strict: false,
  validateFormats: false,
});

const MAX_CACHE_ENTRIES = 1024;
const validatorCache = new Map<string, (data: unknown) => boolean>();
const errorGetterCache = new Map<
  string,
  () => Array<{ instancePath?: string; message?: string }> | null | undefined
>();

export function validateToolArguments(
  inputSchema: Record<string, unknown> | undefined | null,
  args: unknown,
  cacheKey?: string,
): { valid: boolean; errors: string[] } {
  if (!inputSchema || typeof inputSchema !== "object") {
    return { valid: true, errors: [] };
  }

  let validateFn = cacheKey ? validatorCache.get(cacheKey) : undefined;
  let getErrors = cacheKey ? errorGetterCache.get(cacheKey) : undefined;

  if (!validateFn) {
    const schemaId = typeof inputSchema.$schema === "string" ? inputSchema.$schema : "";
    const is2020 = schemaId.includes("2020-12");
    const is2019 = schemaId.includes("2019-09");
    const clone = { ...inputSchema };
    if (
      typeof clone.$schema === "string" &&
      !clone.$schema.includes("draft-07") &&
      !clone.$schema.includes("2019-09") &&
      !clone.$schema.includes("2020-12")
    ) {
      delete clone.$schema;
    }

    try {
      const engine = is2020 ? ajv2020 : is2019 ? ajv2019 : ajv07;
      const compiled = engine.compile(clone);
      validateFn = (data: unknown) => Boolean(compiled(data));
      getErrors = () => compiled.errors;
      if (cacheKey) {
        if (validatorCache.size >= MAX_CACHE_ENTRIES) {
          const oldest = validatorCache.keys().next().value;
          if (oldest) {
            validatorCache.delete(oldest);
            errorGetterCache.delete(oldest);
          }
        }
        validatorCache.set(cacheKey, validateFn);
        errorGetterCache.set(cacheKey, getErrors);
      }
    } catch (err) {
      return {
        valid: false,
        errors: [
          `Schema compilation failed: ${err instanceof Error ? err.message : String(err)}`,
        ],
      };
    }
  }

  const ok = validateFn(args ?? {});
  if (ok) {
    return { valid: true, errors: [] };
  }

  const errs = (getErrors?.() ?? []).map((e) => {
    const loc = e.instancePath ? e.instancePath : "root";
    return `${loc}: ${e.message ?? "invalid value"}`;
  });
  return {
    valid: false,
    errors: errs.length > 0 ? errs : ["Arguments failed JSON Schema validation"],
  };
}

export function coerceJsonStringContainer<T>(
  value: unknown,
  expectedKind: "array" | "object",
): { ok: true; value: T; coerced: boolean } | { ok: false; error: string } {
  const matchesKind = (v: unknown): boolean =>
    expectedKind === "array"
      ? Array.isArray(v)
      : typeof v === "object" && v !== null && !Array.isArray(v);

  if (matchesKind(value)) {
    return { ok: true, value: value as T, coerced: false };
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    try {
      const parsed = JSON.parse(trimmed);
      if (matchesKind(parsed)) {
        return { ok: true, value: parsed as T, coerced: true };
      }
      return {
        ok: false,
        error: `Expected a JSON ${expectedKind}, but parsed string evaluated to ${Array.isArray(parsed) ? "array" : typeof parsed}.`,
      };
    } catch {
      return {
        ok: false,
        error: `Expected a JSON ${expectedKind}, but received a non-JSON string.`,
      };
    }
  }

  return {
    ok: false,
    error: `Expected a JSON ${expectedKind}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}.`,
  };
}

export function formatValidationErrorWithExample(
  toolName: string,
  errors: readonly string[],
  example: Record<string, unknown>,
  maxBytes = 1500,
): string {
  const header = `Invalid arguments for '${toolName}': ${errors.slice(0, 5).join("; ")}`;
  const exampleText = `\nExample: ${JSON.stringify(example)}`;
  const full = header + exampleText;
  if (Buffer.byteLength(full, "utf8") <= maxBytes) return full;
  return header.slice(0, Math.max(120, maxBytes - 4)) + "...";
}
