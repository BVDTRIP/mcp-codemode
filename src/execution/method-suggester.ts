const IGNORED_PROXY_PROPS = new Set([
  "then",
  "toJSON",
  "inspect",
  "valueOf",
  "toString",
]);

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

function tokenizeIdentifier(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Rank candidate method names by combining Levenshtein similarity,
 * substring/prefix affinity, and identifier token overlap.
 */
export function suggestClosestMethods(
  target: string,
  candidates: string[],
  limit = 3,
): string[] {
  if (!Array.isArray(candidates) || candidates.length === 0 || limit <= 0) {
    return [];
  }

  const unique = Array.from(new Set(candidates.filter((c) => typeof c === "string" && c.length > 0)));
  if (unique.length === 0) return [];

  const targetNorm = target.trim().toLowerCase();
  if (!targetNorm) {
    return unique.slice(0, limit);
  }

  const targetTokens = new Set(tokenizeIdentifier(target));

  const scored = unique.map((candidate) => {
    const candNorm = candidate.toLowerCase();
    const dist = levenshteinDistance(targetNorm, candNorm);
    const maxLen = Math.max(targetNorm.length, candNorm.length, 1);
    const levSim = 1 - dist / maxLen;

    const candTokens = tokenizeIdentifier(candidate);
    let sharedTokens = 0;
    for (const tok of candTokens) {
      if (targetTokens.has(tok)) {
        sharedTokens++;
      } else {
        for (const tTok of targetTokens) {
          if (
            (tok.startsWith(tTok) || tTok.startsWith(tok)) &&
            Math.min(tok.length, tTok.length) >= 3
          ) {
            sharedTokens += 0.65;
            break;
          }
        }
      }
    }

    const tokenUnion = Math.max(targetTokens.size + candTokens.length - sharedTokens, 1);
    const tokenJaccard = sharedTokens / tokenUnion;
    const targetTokenCoverage = targetTokens.size > 0 ? Math.min(1, sharedTokens / targetTokens.size) : 0;

    let substringBonus = 0;
    if (candNorm === targetNorm) {
      substringBonus = 1.0;
    } else if (candNorm.startsWith(targetNorm) || targetNorm.startsWith(candNorm)) {
      substringBonus = 0.45;
    } else if (candNorm.includes(targetNorm) || targetNorm.includes(candNorm)) {
      substringBonus = 0.35;
    }

    const score =
      levSim * 0.45 +
      targetTokenCoverage * 0.35 +
      tokenJaccard * 0.1 +
      substringBonus * 0.25;

    return { candidate, score, dist };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.dist !== b.dist) return a.dist - b.dist;
    if (a.candidate.length !== b.candidate.length) return a.candidate.length - b.candidate.length;
    return a.candidate.localeCompare(b.candidate);
  });

  return scored.slice(0, limit).map((item) => item.candidate);
}

export function buildUnknownMethodError(
  namespace: string,
  prop: string,
  validMethods: string[],
  limit = 3,
): Error {
  const suggestions = suggestClosestMethods(prop, validMethods, limit);
  const hint =
    suggestions.length > 0
      ? ` Did you mean: ${suggestions.map((m) => `mcp.${namespace}.${m}(...)`).join(", ")}`
      : "";
  return new Error(`Unknown method mcp.${namespace}.${prop}.${hint}`);
}

export function createNamespaceProxy<T extends Record<string, unknown>>(
  namespace: string,
  target: T,
  validMethods?: string[],
): T {
  const methodList = validMethods ?? Object.keys(target);
  const validSet = new Set(methodList);

  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop !== "string") return undefined;
      if (validSet.has(prop) && Object.prototype.hasOwnProperty.call(obj, prop)) {
        return Reflect.get(obj, prop, receiver);
      }
      if (IGNORED_PROXY_PROPS.has(prop) || prop in Object.prototype) {
        return undefined;
      }
      throw buildUnknownMethodError(namespace, prop, methodList, 3);
    },
    ownKeys() {
      return methodList;
    },
    getOwnPropertyDescriptor(obj, prop) {
      if (typeof prop === "string" && validSet.has(prop) && Object.prototype.hasOwnProperty.call(obj, prop)) {
        return { enumerable: true, configurable: true, value: obj[prop] };
      }
      return undefined;
    },
  });
}
