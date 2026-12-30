const SENSITIVE_KEY_PATTERN =
  /(?:^|[_-])(tokens?|access_tokens?|refresh_tokens?|auth_tokens?|api_tokens?|key|api_keys?|apikeys?|secrets?|client_secrets?|passwords?|passwd|auth|authorization|cookies?|credentials?|pat|gh_pat|api_pat|session_id)(?:$|[_-])|^(Authorization|Cookie|Set-Cookie|X-Api-Key|ApiKey|ApiKeys|ClientSecret)$/i;

const TOKEN_VALUE_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35,}(?![A-Za-z0-9_-])/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/gi,
  /\bsk-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  /\bhf_[A-Za-z0-9]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}(?![A-Za-z0-9-])/g,
];

function isSensitiveKeyName(key: string): boolean {
  if (key === "authMode" || key === "approvalTokenRequired" || key === "tokenEstimatorNote") {
    return false;
  }
  if (SENSITIVE_KEY_PATTERN.test(key)) return true;
  // CamelCase suffix checks (e.g. apiKey, apiKeys, accessToken, clientSecret, authHeader, bearerToken)
  return /(ApiKeys?|Secrets?|Passwords?|Passwd|AccessTokens?|RefreshTokens?|AuthTokens?|BearerTokens?|ApprovalTokens?|Cookies?|Credentials?)$/.test(
    key,
  );
}

export function redactText(text: string, extraSecretValues: string[] = []): string {
  if (!text) return text;
  let out = text;
  for (const pattern of TOKEN_VALUE_PATTERNS) {
    out = out.replace(pattern, (match) => {
      if (/^Bearer\s+/i.test(match)) {
        return "Bearer [REDACTED]";
      }
      if (/^https?:\/\//i.test(match)) {
        const proto = match.slice(0, match.indexOf("://") + 3);
        return `${proto}[REDACTED]@`;
      }
      return `[REDACTED len=${match.length}]`;
    });
  }
  for (const secret of extraSecretValues) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join(`[REDACTED len=${secret.length}]`);
    }
  }
  return out;
}

export function hasRecognizableSecret(text: string, extraSecretValues: string[] = []): boolean {
  if (redactText(text, extraSecretValues) !== text) return true;
  // Recognize literal credential values in common JS assignments/object fields and metadata.
  const assignments = text.matchAll(/\b([\w-]+)["']?\s*[:=]\s*(["'`])([^\r\n]+?)\2/g);
  return Array.from(assignments).some(([, key]) => isSensitiveKeyName(key) || isSensitiveKeyName(key.toLowerCase()));
}

export function redactSecrets(
  input: unknown,
  extraSecretValues: string[] = [],
  seen = new WeakSet<object>(),
): unknown {
  if (input === null || input === undefined) return input;
  if (typeof input === "string") {
    return redactText(input, extraSecretValues);
  }
  if (typeof input !== "object") {
    return input;
  }
  if (seen.has(input as object)) {
    return "[Circular]";
  }
  seen.add(input as object);

  if (Array.isArray(input)) {
    return input.map((item) => redactSecrets(item, extraSecretValues, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (isSensitiveKeyName(k)) {
      if (typeof v === "string") {
        out[k] = v.length > 0 ? `[REDACTED len=${v.length}]` : "";
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) =>
          typeof item === "string"
            ? item.length > 0
              ? `[REDACTED len=${item.length}]`
              : ""
            : item && typeof item === "object"
              ? redactSecrets(item, extraSecretValues, seen)
              : "[REDACTED]",
        );
      } else if (v && typeof v === "object") {
        out[k] = redactSecrets(v, extraSecretValues, seen);
      } else {
        out[k] = "[REDACTED]";
      }
    } else {
      out[k] = redactSecrets(v, extraSecretValues, seen);
    }
  }
  return out;
}

export function extractSecretValuesFromConfig(
  env?: Record<string, string>,
  headers?: Record<string, string>,
): string[] {
  const values: string[] = [];
  for (const src of [env, headers]) {
    if (!src) continue;
    for (const [k, v] of Object.entries(src)) {
      if (typeof v === "string" && v.length >= 6 && isSensitiveKeyName(k)) {
        values.push(v);
      }
    }
  }
  return values;
}
