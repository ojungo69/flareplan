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

/** Follow the Vitest API object through static imports and simple aliases. Refuse a mock even if only extracted. */
function vitestBindings(program: Program) {
  const apis = new Set(VITEST_APIS); // globals mode
  const namespaces = new Set<string>();
  for (const n of program.body) {
    if (n.type !== "ImportDeclaration" || n.source.value !== "vitest" || n.importKind === "type") continue;
    for (const spec of n.specifiers) {
      if (spec.type === "ImportNamespaceSpecifier") namespaces.add(spec.local.name);
      if (spec.type === "ImportSpecifier" && spec.importKind !== "type" && VITEST_APIS.has(keyName(spec.imported, false) ?? "")) apis.add(spec.local.name);
    }
  }
  const namespace = (n: N) => n.type === "Identifier" ? namespaces.has(n.name)
    : n.type === "MemberExpression" && n.object.type === "MetaProperty" && n.object.meta.name === "import" && memberName(n) === "vitest";
  const api = (n: N) => n.type === "Identifier" ? apis.has(n.name)
    : n.type === "MemberExpression" && namespace(unwrap(n.object)) && VITEST_APIS.has(memberName(n) ?? "");
  const bindProperty = (p: N, source: N) => {
    if (p.type !== "Property") unresolved();
    const key = keyName(p.key, p.computed) ?? unresolved();
    if (api(source) && (AUTO_MOCKS.has(key) || key === "importActual")) unresolved();
    if (namespace(source) && VITEST_APIS.has(key)) {
      if (p.value.type !== "Identifier") unresolved();
      apis.add(p.value.name);
    }
  };
  const bind = (target: N, source: N) => {
    if (!api(source) && !namespace(source)) return;
    if (target.type === "Identifier") {
      (api(source) ? apis : namespaces).add(target.name);
      return;
    }
    if (target.type !== "ObjectPattern") unresolved();
    for (const p of target.properties) bindProperty(p, source);
  };
  // A function using an alias can appear before the declaration of that alias.
  new Visitor({
    VariableDeclarator(n) { if (n.init) bind(n.id, unwrap(n.init)); },
    AssignmentExpression(n) { bind(n.left, unwrap(n.right)); },
  }).visit(program);
  return { api, namespace };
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
    const imported = binding.site.imported?.name ?? "default";
    if (imported === "mainModule") unresolved();
    if (imported === "default") return "process";
  }
  // A top-level var can redeclare a CommonJS wrapper parameter without replacing its value.
  if (binding && binding.site.importKind !== "type" && !(binding.scope.type === "Program" && declaration?.kind === "var")) return;
  if (["require", "module", "process", "global", "globalThis"].includes(ref.name)) return ref.name;
}

function loaderMember(name: string, key: string | null) {
  if (name === "module" && (key === null || ["parent", "children", "constructor"].includes(key))) unresolved();
  // The main module and global loaders may resolve relative paths against a different entry point.
  if (name === "process") {
    if (key === "mainModule" || key === "getBuiltinModule" || key === null) unresolved();
    if (key === "default") return "process";
  }
  if (name === "global" || name === "globalThis") {
    if (key === "module" || key === "require" || key === null) unresolved();
    if (key === "process" || key === "global" || key === "globalThis") return key;
  }
  if (key === "require" && name === "module") return "require";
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
    if (key === null || loaderMember(name, key)) unresolved();
  }
}

/** Only a direct call can bind a loader to a literal dependency. Passing the loader on loses that edge. */
function checkLoader(ref: N, ctx: Ctx, add: (spec: N) => void, name: string) {
  const { cur, parent } = outerOf(ref, ctx);
  if (parent?.type === "UnaryExpression" && parent.operator === "typeof") return;
  if (name === "require") {
    if (parent?.type !== "CallExpression" || parent.callee !== cur) unresolved();
    return add(parent.arguments[0]);
  }
  if (parent?.type !== "MemberExpression" || parent.object !== cur) {
    return checkTransfer(name, parent);
  }
  const next = loaderMember(name, memberName(parent));
  if (next) checkLoader(parent, ctx, add, next);
}

/** Load only explicit runtime edges. Inline type specifiers can still cause a module to load. */
function importsOf(program: Program, file: { path: string; text: string }): string[] {
  const imports = new Set<string>();
  const ctx = indexProgram(program, file, new Map());
  const directActual = new Set<number>();
  const vitest = vitestBindings(program);
  const add = (node: N | undefined, staticImport = false) => {
    const spec = literalString(node) ?? unresolved();
    // A module loader can create another require rooted anywhere, even when extracted through an alias.
    if (spec === "node:module" || spec === "module") unresolved();
    if (!staticImport && ["vitest", "process", "node:process"].includes(spec)) unresolved();
    imports.add(spec);
  };
  new Visitor({
    Identifier(n) {
      const name = loaderName(n, ctx);
      if (name) checkLoader(n, ctx, add, name);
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
      if (name === "importActual" && call.type === "MemberExpression" && vitest.api(unwrap(call.object))) {
        directActual.add(call.start);
        add(n.arguments[0]);
      }
    },
    MemberExpression(n) {
      const object = unwrap(n.object);
      const name = memberName(n);
      // Automatic mocks can load __mocks__ files outside the requested module's import closure.
      if (vitest.api(object) && (name === null || AUTO_MOCKS.has(name) || (name === "importActual" && !directActual.has(n.start)))) unresolved();
      if (vitest.namespace(object) && name === null) unresolved();
      // import.meta.glob can select files that no literal names.
      if (n.object.type === "MetaProperty" && n.object.meta.name === "import" && !["url", "env", "dirname", "filename", "vitest", "hot"].includes(memberName(n) ?? "")) unresolved();
    },
  }).visit(program);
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
