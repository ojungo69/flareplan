// Parser-only child. It receives the registered test as text and never imports the test or its dependencies.
import { parseSync, type Node, type Statement } from "oxc-parser";

const named = (node: Node | null | undefined, name: string) => node?.type === "Identifier" && node.name === name;

function callOf(node: Node | undefined, name: string) {
  const expr = node?.type === "ExpressionStatement" ? node.expression : undefined;
  return expr?.type === "CallExpression" && !expr.optional && named(expr.callee, name) ? expr : undefined;
}

function callbackBody(node: Node | undefined): Statement[] | undefined {
  return node?.type === "ArrowFunctionExpression" && node.params.length === 0 && node.body.type === "BlockStatement" ? node.body.body : undefined;
}

function assertionOf(node: Statement | undefined): Node | undefined {
  if (node?.type !== "IfStatement") return node?.type === "ExpressionStatement" ? node.expression : undefined;
  const { test, consequent, alternate } = node;
  if (alternate || test.type !== "BinaryExpression" || test.operator !== "!==" || !named(test.left, "MAX_SECONDS") || test.right.type !== "Literal" || test.right.value !== null) return undefined;
  return consequent.type === "ExpressionStatement" ? consequent.expression : undefined;
}

/** Recognize the generated shape, with one named test and a terminal assertion reached on a passing run. */
function assertedBound(text: string, title: string): number | null {
  const { program, errors } = parseSync("obligation.ts", text);
  if (errors.length > 0) return null;
  const imported = new Set<string>();
  let limit: number | null = null;
  let registration: Statement | undefined;
  for (const node of program.body) {
    if (node.type === "ImportDeclaration") {
      if (node.source.value === "vitest") for (const spec of node.specifiers) {
        if (spec.type === "ImportSpecifier" && named(spec.imported, spec.local.name)) imported.add(spec.local.name);
      }
    } else if (node.type === "VariableDeclaration") {
      if (node.kind !== "const" || node.declarations.some((decl) => decl.id.type !== "Identifier")) return null;
      const bound = node.declarations.find((decl) => named(decl.id, "MAX_SECONDS"));
      if (bound) {
        const init = bound.init;
        if (init?.type !== "Literal" || typeof init.value !== "number" || !Number.isFinite(init.value) || init.value < 0) return null;
        limit = init.value;
      }
    } else if (node.type === "ExpressionStatement" && !registration) registration = node;
    else return null;
  }
  if (limit === null || !imported.has("it") || !imported.has("expect")) return null;
  const describe = callOf(registration, "describe");
  if (describe) {
    const suite = callbackBody(describe.arguments[1]);
    if (!imported.has("describe") || describe.arguments.length !== 2 || suite?.length !== 1) return null;
    [registration] = suite;
  }
  const test = callOf(registration, "it");
  const name = test?.arguments[0];
  const body = callbackBody(test?.arguments[1]);
  if (test?.arguments.length !== 2 || name?.type !== "Literal" || name.value !== title || !body) return null;
  // A return, branch, loop or try/catch could bypass the bound. Put polling in a helper or await it in a declaration.
  const simpleSetup = body.slice(0, -1).every((node) => node.type === "ExpressionStatement" || (node.type === "VariableDeclaration" && node.declarations.every((decl) => decl.id.type === "Identifier" && !["MAX_SECONDS", "expect"].includes(decl.id.name))));
  if (!simpleSetup) return null;
  const assertion = assertionOf(body.at(-1));
  if (assertion?.type !== "CallExpression" || assertion.optional || assertion.arguments.length !== 1 || !named(assertion.arguments[0], "MAX_SECONDS")) return null;
  const callee = assertion.callee;
  if (callee.type !== "MemberExpression" || callee.computed || callee.optional || !named(callee.property, "toBeLessThanOrEqual")) return null;
  const expect = callee.object;
  return expect.type === "CallExpression" && !expect.optional && named(expect.callee, "expect") && expect.arguments.length === 1 && named(expect.arguments[0], "seconds") ? limit : null;
}

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
try {
  const request = JSON.parse(input) as { text: string; title: string };
  process.stdout.write(JSON.stringify(assertedBound(request.text, request.title)));
} catch {
  process.stdout.write("null");
}
