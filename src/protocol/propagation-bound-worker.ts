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

const literal = (node: Node, value: number | string | null) => node.type === "Literal" && node.value === value;

/** Match the template's native comparison and throw. No matcher or coercion determines the verdict. */
function hasBoundGuard(node: Statement | undefined): boolean {
  if (node?.type !== "IfStatement" || node.alternate || node.consequent.type !== "ThrowStatement") return false;
  const condition = node.test;
  if (condition.type !== "LogicalExpression" || condition.operator !== "&&") return false;
  const { left: enabled, right: rejected } = condition;
  if (enabled.type !== "BinaryExpression" || enabled.operator !== "!==" || !named(enabled.left, "MAX_SECONDS") || !literal(enabled.right, null)) return false;
  if (rejected.type !== "UnaryExpression" || rejected.operator !== "!") return false;
  const range = rejected.argument;
  if (range.type !== "LogicalExpression" || range.operator !== "&&") return false;
  const { left: minimum, right: maximum } = range;
  if (maximum.type !== "BinaryExpression" || maximum.operator !== "<=" || !named(maximum.left, "seconds") || !named(maximum.right, "MAX_SECONDS")) return false;
  if (minimum.type !== "LogicalExpression" || minimum.operator !== "&&") return false;
  const { left: type, right: nonnegative } = minimum;
  return nonnegative.type === "BinaryExpression" && nonnegative.operator === ">=" && named(nonnegative.left, "seconds") && literal(nonnegative.right, 0)
    && type.type === "BinaryExpression" && type.operator === "===" && type.left.type === "UnaryExpression"
    && type.left.operator === "typeof" && named(type.left.argument, "seconds") && literal(type.right, "number");
}

/** Recognize the generated shape, with one named test and a terminal assertion reached on a passing run. */
function assertedBound(text: string, title: string): number | null {
  const { program, errors } = parseSync("obligation.ts", text, { preserveParens: false });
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
    } else if (node.type === "FunctionDeclaration") continue;
    else if (node.type === "ExpressionStatement" && !registration) registration = node;
    else return null;
  }
  if (limit === null || !imported.has("it")) return null;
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
  const simpleSetup = body.slice(0, -1).every((node) => node.type === "ExpressionStatement" || (node.type === "VariableDeclaration" && node.declarations.every((decl) => decl.id.type === "Identifier" && !named(decl.id, "MAX_SECONDS"))));
  return simpleSetup && hasBoundGuard(body.at(-1)) ? limit : null;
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
