import * as acorn from "acorn";

// Defense-in-depth only. workerd isolate + bridge policy remain the security boundary.

export interface AstPreflightResult {
  ok: boolean;
  violations: string[];
  referencedNamespaces: string[];
}

export interface SandboxReferencedCall {
  namespace: string;
  method: string;
  inPromiseAll: boolean;
  canonicalId?: string;
}

export interface AstPreflightDetailedResult extends AstPreflightResult {
  referencedCalls: SandboxReferencedCall[];
}

const CORE_METHODS = new Set(["call", "discover", "describe"]);
const CTOR_NAMES = new Set(["Function", "AsyncFunction", "GeneratorFunction", "AsyncGeneratorFunction"]);
const PROMISE_CONCURRENT_METHODS = new Set(["all", "allSettled", "race", "any"]);

function parse(code: string): acorn.Node {
  const base = { ecmaVersion: "latest", allowAwaitOutsideFunction: true } as const;
  const attempts: Array<() => acorn.Node> = [
    () => {
      const prog = acorn.parse(`(${code}\n)`, { ...base, sourceType: "script" }) as any;
      if (prog.body.length !== 1 || prog.body[0].type !== "ExpressionStatement") {
        throw new Error("not a single expression");
      }
      return prog;
    },
    () => acorn.parse(code, { ...base, sourceType: "module" }),
    () => acorn.parse(`async () => {\n${code}\n}`, base),
  ];
  let lastErr: unknown;
  for (const attempt of attempts) {
    try {
      return attempt();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

function propName(node: any): string | undefined {
  if (!node.computed && node.property?.type === "Identifier") return node.property.name;
  if (node.computed && node.property?.type === "Literal" && typeof node.property.value === "string") {
    return node.property.value;
  }
  return undefined;
}

function objectKeyName(prop: any): string | undefined {
  if (!prop.computed && prop.key?.type === "Identifier") return prop.key.name;
  if (prop.key?.type === "Literal" && typeof prop.key.value === "string") return prop.key.value;
  return undefined;
}

function unwrapParensOrSequence(node: any): any {
  if (node?.type === "SequenceExpression" && Array.isArray(node.expressions) && node.expressions.length > 0) {
    return node.expressions[node.expressions.length - 1];
  }
  return node;
}

export function analyzeSandboxCodeDetailed(jsCode: string): AstPreflightDetailedResult {
  const violations = new Set<string>();
  const namespaces = new Set<string>();
  const referencedCalls: SandboxReferencedCall[] = [];

  let ast: acorn.Node;
  try {
    ast = parse(jsCode);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      violations: [`unparseable code rejected by preflight: ${msg.slice(0, 120)}`],
      referencedNamespaces: [],
      referencedCalls: [],
    };
  }

  // Single-pass local variable alias tracking
  const mcpAliases = new Set<string>(["mcp"]);
  const namespaceAliases = new Map<string, string>();
  const methodAliases = new Map<string, { namespace: string; method: string }>();
  const forbiddenAliases = new Map<string, string>();

  const isMcpRoot = (node: any): boolean =>
    node?.type === "Identifier" && mcpAliases.has(node.name);

  const resolveNamespaceExpr = (node: any): string | undefined => {
    if (!node) return undefined;
    if (node.type === "Identifier" && namespaceAliases.has(node.name)) {
      return namespaceAliases.get(node.name);
    }
    if (node.type === "MemberExpression" && isMcpRoot(node.object) && !node.computed) {
      const name = propName(node);
      if (name && !CORE_METHODS.has(name)) return name;
    }
    return undefined;
  };

  const resolveForbiddenExpr = (node: any): string | undefined => {
    const target = unwrapParensOrSequence(node);
    if (!target) return undefined;
    if (target.type === "Identifier") {
      if (target.name === "eval") return "eval is not allowed";
      if (CTOR_NAMES.has(target.name)) return `${target.name} constructor is not allowed`;
      if (forbiddenAliases.has(target.name)) return forbiddenAliases.get(target.name);
    } else if (target.type === "MemberExpression") {
      const name = propName(target);
      if (name === "eval") return "eval is not allowed";
      if (name && CTOR_NAMES.has(name)) return `${name} constructor is not allowed`;
      if (name === "constructor") return ".constructor(...) calls are not allowed";
      if (
        name === "construct" &&
        target.object?.type === "Identifier" &&
        target.object.name === "Reflect"
      ) {
        return "Reflect.construct is not allowed";
      }
    }
    return undefined;
  };

  const recordBinding = (id: any, init: any): void => {
    if (!id || !init) return;
    if (id.type === "Identifier") {
      const localName = id.name as string;
      const forbiddenReason = resolveForbiddenExpr(init);
      if (forbiddenReason) {
        forbiddenAliases.set(localName, forbiddenReason);
        return;
      }
      if (isMcpRoot(init)) {
        mcpAliases.add(localName);
        return;
      }
      const ns = resolveNamespaceExpr(init);
      if (ns) {
        namespaceAliases.set(localName, ns);
        namespaces.add(ns);
        return;
      }
      if (init.type === "MemberExpression" && !init.computed) {
        const parentNs = resolveNamespaceExpr(init.object);
        const method = propName(init);
        if (parentNs && method) {
          methodAliases.set(localName, { namespace: parentNs, method });
        }
      }
    } else if (id.type === "ObjectPattern" && Array.isArray(id.properties)) {
      const initIsMcp = isMcpRoot(init);
      const initNs = resolveNamespaceExpr(init);
      const initIsReflect = init.type === "Identifier" && init.name === "Reflect";
      for (const prop of id.properties) {
        if (prop?.type !== "Property") continue;
        const key = objectKeyName(prop);
        const localName = prop.value?.type === "Identifier" ? (prop.value.name as string) : undefined;
        if (!key || !localName) continue;
        if (key === "eval") {
          forbiddenAliases.set(localName, "eval is not allowed");
        } else if (CTOR_NAMES.has(key)) {
          forbiddenAliases.set(localName, `${key} constructor is not allowed`);
        } else if (key === "constructor") {
          forbiddenAliases.set(localName, ".constructor(...) calls are not allowed");
        } else if (initIsMcp && !CORE_METHODS.has(key)) {
          namespaceAliases.set(localName, key);
          namespaces.add(key);
        } else if (initNs) {
          methodAliases.set(localName, { namespace: initNs, method: key });
        } else if (initIsReflect && key === "construct") {
          forbiddenAliases.set(localName, "Reflect.construct is not allowed");
        }
      }
    }
  };

  const walk = (node: any, inPromiseAll: boolean): void => {
    if (!node || typeof node.type !== "string") return;

    switch (node.type) {
      case "VariableDeclarator":
        if (node.init) {
          recordBinding(node.id, node.init);
        }
        break;
      case "AssignmentExpression":
        if (node.operator === "=" && node.left && node.right) {
          recordBinding(node.left, node.right);
        }
        break;
      case "CallExpression":
      case "NewExpression": {
        const callee = unwrapParensOrSequence(node.callee);
        if (callee?.type === "Identifier") {
          if (callee.name === "eval") violations.add("eval is not allowed");
          if (CTOR_NAMES.has(callee.name)) violations.add(`${callee.name} constructor is not allowed`);
          const aliasedViolation = forbiddenAliases.get(callee.name);
          if (aliasedViolation) violations.add(aliasedViolation);
          const aliasedMethod = methodAliases.get(callee.name);
          if (aliasedMethod && node.type === "CallExpression") {
            referencedCalls.push({
              namespace: aliasedMethod.namespace,
              method: aliasedMethod.method,
              inPromiseAll,
            });
          }
        } else if (callee?.type === "MemberExpression") {
          const name = propName(callee);
          if (name === "eval") violations.add("eval is not allowed");
          if (name && CTOR_NAMES.has(name)) violations.add(`${name} constructor is not allowed`);
          if (name === "constructor" && node.type === "CallExpression") {
            violations.add(".constructor(...) calls are not allowed");
          }
          if (
            name === "construct" &&
            callee.object?.type === "Identifier" &&
            callee.object.name === "Reflect"
          ) {
            violations.add("Reflect.construct is not allowed");
          }

          if (node.type === "CallExpression") {
            const ns = resolveNamespaceExpr(callee.object);
            if (ns && name) {
              referencedCalls.push({ namespace: ns, method: name, inPromiseAll });
            } else if (
              isMcpRoot(callee.object) &&
              name === "call" &&
              node.arguments?.[0]?.type === "Literal" &&
              typeof node.arguments[0].value === "string"
            ) {
              referencedCalls.push({
                namespace: "__call__",
                method: node.arguments[0].value,
                canonicalId: node.arguments[0].value,
                inPromiseAll,
              });
            }
          }
        }

        // Detect Promise.all / Promise.allSettled / Promise.race / Promise.any
        const isConcurrentPromise =
          node.type === "CallExpression" &&
          callee?.type === "MemberExpression" &&
          callee.object?.type === "Identifier" &&
          callee.object.name === "Promise" &&
          PROMISE_CONCURRENT_METHODS.has(propName(callee) ?? "");

        if (isConcurrentPromise) {
          walk(node.callee, inPromiseAll);
          if (Array.isArray(node.arguments)) {
            for (const arg of node.arguments) walk(arg, true);
          }
          return;
        }
        break;
      }
      case "Identifier":
        if (node.name === "WebAssembly") violations.add("WebAssembly is not allowed");
        break;
      case "MemberExpression": {
        if (isMcpRoot(node.object)) {
          if (node.computed) {
            violations.add("dynamic computed access on mcp is not allowed");
          } else {
            const name = propName(node);
            if (name && !CORE_METHODS.has(name)) namespaces.add(name);
          }
        } else {
          const ns = resolveNamespaceExpr(node.object);
          if (ns && node.computed) {
            violations.add("dynamic computed access on mcp namespace is not allowed");
          }
        }
        break;
      }
    }

    for (const key of Object.keys(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      if (key === "property" && node.type === "MemberExpression" && !node.computed) continue;
      if (
        key === "key" &&
        !node.computed &&
        (node.type === "Property" || node.type === "MethodDefinition" || node.type === "PropertyDefinition")
      ) {
        continue;
      }
      const child = node[key];
      if (Array.isArray(child)) {
        for (const c of child) {
          if (c && typeof c.type === "string") walk(c, inPromiseAll);
        }
      } else if (child && typeof child.type === "string") {
        walk(child, inPromiseAll);
      }
    }
  };

  walk(ast, false);

  const list = [...violations];
  return {
    ok: list.length === 0,
    violations: list,
    referencedNamespaces: [...namespaces].sort(),
    referencedCalls,
  };
}

export function analyzeSandboxCode(jsCode: string): AstPreflightResult {
  const { ok, violations, referencedNamespaces } = analyzeSandboxCodeDetailed(jsCode);
  return { ok, violations, referencedNamespaces };
}
