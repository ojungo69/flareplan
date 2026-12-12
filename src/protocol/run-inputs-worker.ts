// Parser-only child for attest. No project file is loaded as a module, including Vitest configuration.
import { type ImportDeclaration, parseSync, type Program, type Statement, Visitor } from "oxc-parser";
import { type Ctx, declarationOf, indexProgram, keyName, literalString, memberName, namesOnly, type N, outerOf, unwrap } from "../collect/code/ast.ts";

function unresolved(): never {
  throw new Error("unresolved");
}

function parse(file: { path: string; text: string }): Program {
  const parsed = parseSync(file.path, file.text, { sourceType: "unambiguous", preserveParens: false });
  if (parsed.errors.length > 0) unresolved();
  return parsed.program;
}

const VITEST_APIS = new Set(["vi", "vitest"]);
const AUTO_MOCKS = new Set(["mock", "doMock", "importMock"]);
const PROCESS_LOADERS = new Set(["mainModule", "getBuiltinModule"]);

// Vitest's fluent methods return the same module API. A spy returned by fn or spyOn is an ordinary value.
const FLUENT = new Set([
  "useFakeTimers", "useRealTimers", "runOnlyPendingTimers", "runOnlyPendingTimersAsync", "runAllTimers", "runAllTimersAsync",
  "runAllTicks", "advanceTimersByTime", "advanceTimersByTimeAsync", "advanceTimersToNextTimer", "advanceTimersToNextTimerAsync",
  "advanceTimersToNextFrame", "setSystemTime", "clearAllTimers", "setTimerTickMode", "clearAllMocks", "resetAllMocks",
  "restoreAllMocks", "stubGlobal", "stubEnv", "unstubAllGlobals", "unstubAllEnvs", "resetModules", "valueOf",
]);

type VitestValue = "meta" | "namespace" | "api" | "api-promise";
type Use = { ref: N; value: VitestValue };

function frameworkValue(ref: N, ctx: Ctx, uses: Map<N, N[]>): VitestValue | undefined {
  if (ref.type === "MetaProperty" && ref.meta.name === "import") return "meta";
  if (ref.type !== "Identifier" || !readsValue(ref, ctx)) return;
  const binding = declarationOf(ref, ctx);
  if (!binding) return VITEST_APIS.has(ref.name) ? "api" : undefined;
  const site = binding.site;
  if (site.type === "VariableDeclarator") {
    const entries = uses.get(site) ?? [];
    entries.push(ref);
    uses.set(site, entries);
  }
  const declaration = ctx.parent.get(site);
  if (declaration?.type !== "ImportDeclaration" || declaration.source.value !== "vitest") return;
  if (site.type === "ImportNamespaceSpecifier") return "namespace";
  if (site.type === "ImportSpecifier" && VITEST_APIS.has(keyName(site.imported, false) ?? "")) return "api";
}

function vitestMember(value: VitestValue, key: string | null): VitestValue | undefined {
  // A Promise callback can receive the API and register mocks outside this module's static import graph.
  if (key === null || value === "api-promise") unresolved();
  if (value === "meta") {
    // import.meta.glob can select files that no literal names.
    if (!["url", "env", "dirname", "filename", "vitest", "hot"].includes(key)) unresolved();
    return key === "vitest" ? "namespace" : undefined;
  }
  if (value === "namespace") return VITEST_APIS.has(key) ? "api" : undefined;
  if (AUTO_MOCKS.has(key) || key === "importActual" || FLUENT.has(key)) unresolved();
}

function aliasTargets(declarator: N, value: VitestValue, ctx: Ctx): Use[] {
  const statement = ctx.parent.get(declarator)!;
  if (statement.kind !== "const" || ctx.parent.get(statement)?.type === "ExportNamedDeclaration") unresolved();
  const id = declarator.id;
  if (id.type === "Identifier") return [{ ref: id, value }];
  if (id.type !== "ObjectPattern") unresolved();
  const names: Use[] = [];
  for (const part of id.properties) {
    if (part.type !== "Property") unresolved();
    const next = vitestMember(value, keyName(part.key, part.computed));
    if (!next) continue;
    if (part.value.type !== "Identifier") unresolved();
    names.push({ ref: part.value, value: next });
  }
  return names;
}

function followVitestMember(use: Use, ctx: Ctx, pending: Use[], add: (spec: N) => void) {
  const { ref, value } = use;
  const key = memberName(ref) ?? unresolved();
  if (value === "api" && key === "importActual") return checkLoader(ref, ctx, add, "require");
  if (value === "api" && FLUENT.has(key)) {
    const { cur, parent } = outerOf(ref, ctx);
    if (parent?.type !== "CallExpression" || parent.callee !== cur) unresolved();
    pending.push({ ref: parent, value: key.endsWith("Async") ? "api-promise" : "api" });
    return;
  }
  const next = vitestMember(value, key);
  if (next) pending.push({ ref, value: next });
}

function followAliases(decl: N, value: VitestValue, ctx: Ctx, uses: Map<N, N[]>, pending: Use[]) {
  const aliases = new Map(aliasTargets(decl, value, ctx).map(alias => [alias.ref.name, alias.value]));
  for (const ref of uses.get(decl) ?? []) {
    const next = aliases.get(ref.name);
    if (next) pending.push({ ref, value: next });
  }
}

// Index all uses first so a nested function can refer to an alias declared later.
function checkVitestUses(ctx: Ctx, add: (spec: N) => void, pending: Use[]) {
  const uses = new Map<N, N[]>();
  for (const ref of ctx.nodes) {
    const value = frameworkValue(ref, ctx, uses);
    if (value) pending.push({ ref, value });
  }
  const visited = new Set<N>();
  for (const { ref, value: original } of pending) {
    if (visited.has(ref)) continue;
    visited.add(ref);
    const { cur, parent } = outerOf(ref, ctx);
    const value = original === "api-promise" && unwrap(cur).type === "AwaitExpression" ? "api" : original;
    if (parent?.type === "MemberExpression" && parent.object === cur) {
      followVitestMember({ ref: parent, value }, ctx, pending, add);
    } else if (parent?.type === "VariableDeclarator" && parent.init === cur) {
      followAliases(parent, value, ctx, uses, pending);
    } else if (!guardOnly(parent, cur)) unresolved();
  }
}

function guardOnly(parent: N | undefined, ref: N) {
  if (!parent) return false;
  if (parent.type === "ExpressionStatement" || parent.test === ref) return true;
  if (parent.type === "UnaryExpression" && ["typeof", "!", "void"].includes(parent.operator)) return true;
  return parent.type === "LogicalExpression" && parent.operator === "&&" && parent.left === ref;
}

function readsValue(ref: N, ctx: Ctx) {
  const parent = ctx.parent.get(ref)!;
  if (parent.type === "ExportSpecifier" && ctx.parent.get(parent)?.source) return false;
  if (parent.type === "VariableDeclarator" && parent.id === ref) return false;
  if (!namesOnly(ctx, ref)) return true;
  // A TypeScript import alias can read a runtime value, including module.require.
  let root = ref;
  let alias: N | undefined = parent;
  while (alias?.type === "TSQualifiedName" && alias.left === root) {
    root = alias;
    alias = ctx.parent.get(root);
  }
  return alias?.moduleReference === root && alias.importKind !== "type";
}

function loaderName(ref: N, ctx: Ctx): string | undefined {
  if (!readsValue(ref, ctx)) return;
  const binding = declarationOf(ref, ctx);
  const declaration = binding && ctx.parent.get(binding.site);
  if (binding && declaration?.type === "ImportDeclaration" && ["process", "node:process"].includes(declaration.source.value)) {
    const imported = binding.site.imported ? keyName(binding.site.imported, false) : "default";
    if (imported === null || PROCESS_LOADERS.has(imported)) unresolved();
    if (imported === "default") return "process";
  }
  // A top-level var can redeclare a CommonJS wrapper parameter without replacing its value.
  if (binding && binding.site.importKind !== "type" && !(binding.scope.type === "Program" && declaration?.kind === "var")) return;
  if (["require", "module", "process", "global", "globalThis"].includes(ref.name)) return ref.name;
}

// Main-module and global loaders can resolve relative paths against a different entry point.
function loaderMember(name: string, key: string | null) {
  if (key === null) unresolved();
  if (name === "module") {
    if (["parent", "children", "constructor"].includes(key)) unresolved();
    return key === "require" ? "require" : undefined;
  }
  if (name === "process") {
    if (PROCESS_LOADERS.has(key)) unresolved();
    return key === "default" ? "process" : undefined;
  }
  if (!["global", "globalThis"].includes(name)) return;
  if (["module", "require"].includes(key)) unresolved();
  if (VITEST_APIS.has(key)) return "api";
  if (["process", "global", "globalThis"].includes(key)) return key;
}

// Only a static selection of ordinary metadata can leave a global object without transferring its loaders.
function checkTransfer(name: string, parent: N | undefined) {
  if (name === "module") unresolved();
  if (parent?.type === "BinaryExpression" && ["===", "!==", "==", "!=", "in"].includes(parent.operator)) return;
  const target = parent?.id ?? parent?.left;
  if (target?.type !== "ObjectPattern") unresolved();
  for (const property of target.properties) {
    if (property.type !== "Property") unresolved();
    const key = keyName(property.key, property.computed);
    if (loaderMember(name, key)) unresolved();
  }
}

/** Only a direct call can bind a loader to a literal dependency. Passing the loader on loses that edge. */
function checkLoader(ref: N, ctx: Ctx, add: (spec: N) => void, name: string): N | undefined {
  const { cur, parent } = outerOf(ref, ctx);
  if (parent?.type === "UnaryExpression" && parent.operator === "typeof") return;
  if (name === "require") {
    if (parent?.type !== "CallExpression" || parent.callee !== cur) unresolved();
    add(parent.arguments[0]);
    return;
  }
  if (parent?.type !== "MemberExpression" || parent.object !== cur) {
    checkTransfer(name, parent);
    return;
  }
  const next = loaderMember(name, memberName(parent));
  if (next === "api") return parent;
  if (next) return checkLoader(parent, ctx, add, next);
}

/** Load only explicit runtime edges. Inline type specifiers can still cause a module to load. */
function importsOf(program: Program, file: { path: string; text: string }): string[] {
  const imports = new Set<string>();
  const ctx = indexProgram(program, file, new Map());
  const add = (node: N | undefined, staticImport = false) => {
    const spec = literalString(node) ?? unresolved();
    // A module loader can create another require rooted anywhere, even when extracted through an alias.
    if (spec === "node:module" || spec === "module") unresolved();
    if (!staticImport && ["vitest", "process", "node:process"].includes(spec)) unresolved();
    imports.add(spec);
  };
  const pending: Use[] = [];
  new Visitor({
    Identifier(n) {
      const name = loaderName(n, ctx);
      if (!name) return;
      const ref = checkLoader(n, ctx, add, name);
      if (ref) pending.push({ ref, value: "api" });
    },
    ImportDeclaration(n) {
      if (n.importKind !== "type") add(n.source, true);
    },
    ExportAllDeclaration(n) {
      if (n.exportKind !== "type") add(n.source);
    },
    ExportNamedDeclaration(n) {
      if (n.exportKind !== "type" && n.source) add(n.source);
    },
    ImportExpression(n) { add(n.source); },
    TSImportEqualsDeclaration(n) {
      if (n.importKind !== "type" && n.moduleReference.type === "TSExternalModuleReference") add(n.moduleReference.expression);
    },
    CallExpression(n) {
      const call = unwrap(n.callee);
      const name = call.type === "Identifier" ? call.name : memberName(call);
      if (name === "createRequire") unresolved();
    },
  }).visit(program);
  checkVitestUses(ctx, add, pending);
  return [...imports];
}

/** No merged objects, getters, duplicate keys, or computed properties that can override another option. */
function properties(node: N): Map<string, N> {
  if (node.type !== "ObjectExpression") unresolved();
  const fields = new Map<string, N>();
  for (const p of node.properties) {
    if (p.type !== "Property" || p.kind !== "init" || p.method || p.computed) unresolved();
    const name = keyName(p.key, false);
    if (name === null || name === "__proto__" || fields.has(name)) unresolved();
    fields.set(name, unwrap(p.value));
  }
  return fields;
}

function checkLiteral(n: N): void {
  if (n.type === "Literal" || literalString(n) !== null) return;
  if (n.type === "ArrayExpression") return n.elements.forEach(checkLiteral);
  properties(n).forEach(checkLiteral);
}

function workersPath(n: N): string {
  const options = properties(n);
  options.forEach(checkLiteral);
  // Miniflare can replace Wrangler's bindings. The plugin's config: true uses a separate discovery mechanism.
  for (const key of options.keys()) if (!["wrangler", "remoteBindings", "singleWorker", "isolatedStorage"].includes(key)) unresolved();
  const wrangler = properties(options.get("wrangler") ?? unresolved());
  for (const key of wrangler.keys()) if (key !== "configPath" && key !== "environment") unresolved();
  return literalString(wrangler.get("configPath")) ?? unresolved();
}

const HELPERS = new Map([
  ["vitest/config", "defineConfig"], ["vite", "defineConfig"],
  ["@cloudflare/vitest-pool-workers/config", "defineWorkersConfig"],
  ["@cloudflare/vitest-pool-workers", "cloudflareTest"], ["@cloudflare/vitest-plugin", "cloudflareTest"],
]);

// A string literal can itself load a module (environment, diff, serializers, reporters). Unknown settings stay out.
const TEST_OPTIONS = new Set([
  "include", "exclude", "includeSource", "name", "globals", "testTimeout", "hookTimeout", "teardownTimeout",
  "isolate", "fileParallelism", "maxWorkers", "maxConcurrency", "clearMocks", "mockReset", "restoreMocks",
  "unstubEnvs", "unstubGlobals", "allowOnly", "bail", "silent", "passWithNoTests", "retry", "slowTestThreshold",
  "pool", "poolOptions", "environment", "deps",
]);

/** A legacy Workers template prebundles a bare package with deps.optimizer.ssr.include. */
function checkPrebundle(deps: N): void {
  let n = deps;
  for (const key of ["optimizer", "ssr", "include"]) {
    const fields = properties(n);
    if (fields.size !== 1) unresolved();
    n = fields.get(key) ?? unresolved();
  }
  if (n.type !== "ArrayExpression" || n.elements.some((e: N) => !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(literalString(e) ?? ""))) unresolved();
}

function checkOptions(test: Map<string, N>): void {
  for (const key of test.keys()) if (!TEST_OPTIONS.has(key)) unresolved();
  const environment = test.get("environment");
  if (environment && !["node", "jsdom", "happy-dom", "edge-runtime"].includes(literalString(environment) ?? "")) unresolved();
  if (test.has("poolOptions")) {
    for (const key of properties(test.get("poolOptions")!).keys()) {
      if (!["workers", "singleWorker", "isolatedStorage"].includes(key)) unresolved();
    }
  }
  const deps = test.get("deps");
  if (deps) checkPrebundle(deps);
}

/** A known helper means the named import from its actual package, including a local alias. */
function registerConfigHelper(n: ImportDeclaration, helpers: Map<string, string>): void {
  if (n.importKind === "type") return;
  const helper = HELPERS.get(n.source.value);
  if (!helper || !n.specifiers.length) unresolved();
  for (const spec of n.specifiers) {
    if (spec.type !== "ImportSpecifier" || spec.importKind === "type" || keyName(spec.imported, false) !== helper || helpers.has(spec.local.name)) unresolved();
    helpers.set(spec.local.name, helper);
  }
}

function configExport(n: Statement): N {
  if (n.type === "ExportDefaultDeclaration") return unwrap(n.declaration);
  if (n.type !== "ExpressionStatement" || n.expression.type !== "AssignmentExpression") unresolved();
  const { operator, left, right } = n.expression;
  if (operator !== "=" || left.type !== "MemberExpression" || memberName(left) !== "exports" || left.object.type !== "Identifier" || left.object.name !== "module") unresolved();
  return unwrap(right);
}

/** Only known imports and a single ES or CommonJS export can contribute to the configuration. */
function configModule(program: Program) {
  const helpers = new Map<string, string>();
  let root: N | undefined;
  for (const n of program.body) {
    if (n.type === "EmptyStatement") continue;
    if (n.type === "ImportDeclaration") registerConfigHelper(n, helpers);
    else if (root) unresolved();
    else root = configExport(n);
  }
  if (!root) unresolved();
  const call = (n: N) => n.type === "CallExpression" && n.callee.type === "Identifier" && n.arguments.length === 1 && !n.optional
    ? helpers.get(n.callee.name) : undefined;
  const helper = call(root);
  if (helper === "defineConfig" || helper === "defineWorkersConfig") root = unwrap(root.arguments[0]);
  return { config: properties(root), helper, call };
}

function testOptions(config: Map<string, N>): Map<string, N> {
  for (const [k, v] of config) {
    if (k === "plugins") continue;
    if (k !== "test" && k !== "esbuild") unresolved();
    if (k === "esbuild" && [...properties(v).keys()].some((name) => name !== "target")) unresolved();
    checkLiteral(v);
  }
  const test = config.has("test") ? properties(config.get("test")!) : new Map<string, N>();
  checkOptions(test);
  return test;
}

function poolPath(program: Program): string | null {
  const { config, helper, call } = configModule(program);
  const test = testOptions(config);
  const pool = test.has("pool") ? literalString(test.get("pool")) : undefined;
  const plugin = config.get("plugins");
  if (plugin && plugin.type !== "ArrayExpression") unresolved();
  const plugins: N[] = plugin?.elements ?? [];
  if (plugins.length > 0) {
    const item = plugins[0]!;
    if (plugins.length !== 1 || call(item) !== "cloudflareTest" || test.has("pool") || test.has("poolOptions") || helper === "defineWorkersConfig") unresolved();
    return workersPath(unwrap(item.arguments[0]));
  }
  if (pool !== undefined && !["threads", "forks", "vmThreads", "vmForks", "@cloudflare/vitest-pool-workers"].includes(pool ?? "")) unresolved();
  const options = test.get("poolOptions");
  const workers = options && properties(options).get("workers");
  if (workers) return workersPath(workers);
  if (helper === "defineWorkersConfig" || pool === "@cloudflare/vitest-pool-workers") unresolved();
  return null;
}

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
const send = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);
if (request.mode === "config") {
  try {
    send({ ok: true, value: poolPath(parse(request.file)), dynamic: [], lines: {} });
  } catch {
    send({ ok: false, value: null, dynamic: [], lines: {} });
  }
} else {
  for (const file of request.files) {
    try {
      send({ path: file.path, ok: true, imports: importsOf(parse(file), file), facts: [] });
    } catch {
      send({ path: file.path, ok: false, imports: [], facts: [] });
    }
  }
}
