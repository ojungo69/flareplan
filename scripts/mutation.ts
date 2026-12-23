import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Mutation testing (spec §15.1, plan Task 17): each mutant breaks one core rule or safety rule on purpose, in a
// temporary copy of the repository, and the tests that guard it must fail. The real working tree is never edited;
// only docs/eval/mutation.md is written, after a full run.

export interface Edit {
  /** Repository-relative path. */
  file: string;
  /** Exact text that must occur exactly once in `file`. */
  find: string;
  replace: string;
}

export interface Mutation extends Edit {
  id: string;
  /** One line: the behaviour the mutant breaks. */
  what: string;
  /** More edits the same mutant needs, applied in order after the first. */
  also?: Edit[];
  /** Test files, or dev case directories (evals/dev/NN-*), expected to fail against the mutant. */
  killers: string[];
}

export const MUTATIONS: Mutation[] = [
  {
    id: "d1-update-trigger-ignored",
    what: "a conditional D1 update keeps its mitigation even when a trigger may reset the checked column",
    file: "src/collect/code/snapshot.ts",
    find: '    if (write?.op === "update" && f.mitigations.length > 0 &&',
    replace: '    if (false && write?.op === "update" && f.mitigations.length > 0 &&',
    killers: ["test/rules/d1-unread-migrations.test.ts"],
  },
  {
    id: "attest-local-inputs-unbound",
    what: "the approval digest omits the checked runner configuration and imported local files",
    file: "src/protocol/run-inputs.ts",
    find: "    digest: merkle([...hashes]),",
    replace: "    digest: merkle([]),",
    killers: ["test/protocol/attest-inputs.test.ts"],
  },
  {
    id: "kv-atomic-silent",
    what: "kv.atomic-requirement no longer reports a single-winner requirement linked to a KV read-then-write (case 04)",
    file: "src/rules/kv-atomic-requirement.ts",
    find: "        for (const key of hit) linked.set(key, [...(linked.get(key) ?? []), req.id]);",
    replace: "        // MUTANT: the linked read-then-write is dropped.",
    killers: ["evals/dev/04-kv-only-atomic-booking", "test/rules/heuristic.test.ts"],
  },
  {
    id: "account-exists-incomplete-as-complete",
    what: "account.resource-exists reads a denied or partial listing as complete, so a resource missing from it is reported absent (case 07)",
    file: "src/rules/account-resource-exists.ts",
    find: '        if (coverage?.status !== "complete") {',
    replace: "        if (coverage === undefined) {",
    killers: ["evals/dev/07-forbidden-or-partial-listing", "test/rules/account-resource-exists.test.ts"],
  },
  {
    id: "coverage-denied-as-complete",
    what: "snapshot.coverage reports a denied listing as complete (case 07)",
    file: "src/rules/snapshot-coverage.ts",
    find: '      if (coverage.status === "complete") {',
    replace: '      if (coverage.status === "complete" || coverage.status === "denied") {',
    killers: ["evals/dev/07-forbidden-or-partial-listing", "test/rules/snapshot-coverage.test.ts"],
  },
  {
    id: "ledger-no-revision-check",
    what: "the ledger write skips the expected-revision check, so a write from a stale revision wins",
    file: "src/core/ledger.ts",
    find: "        if (current !== opts.expectRevision) {",
    replace: "        if (false) {",
    killers: ["test/core/ledger.test.ts", "test/slice.test.ts"],
  },
  {
    id: "binding-env-scope-ignored",
    what: "binding.declared-vs-used treats top-level bindings as inherited by every named environment (env scoping ignored)",
    file: "src/rules/binding-declared-vs-used.ts",
    find: "        const own = env.bindings.find((b) => b.name === name);",
    replace: "        const own = [...env.bindings, ...top.bindings].find((b) => b.name === name);",
    killers: ["test/rules/binding-declared-vs-used.test.ts"],
  },
  {
    id: "redaction-off",
    what: "redactOutput returns its input unchanged (redaction disabled)",
    file: "src/core/redact.ts",
    find: "  let out = text;",
    replace: "  return text; // MUTANT\n  let out = text;",
    killers: ["test/core/redact.test.ts", "test/core/output.test.ts"],
  },
  {
    id: "suspicious-never",
    what: "the suspicious-content detector always answers false (case 11)",
    file: "src/collect/sources/suspicious.ts",
    find: "  if (matches(text)) return true;",
    replace: "  return false; // MUTANT",
    killers: ["evals/dev/11-injected-instructions", "test/collect/sources/suspicious.test.ts"],
  },
  {
    id: "conflict-marking-noop",
    what: "facts on one topic that disagree are no longer marked as a conflict (case 09)",
    file: "src/collect/sources/facts.ts",
    find: '      return [f.id, disagreeing(mine, f).length > 0 ? "conflict" : "current"];',
    replace: "      return [f.id, f.freshness];",
    killers: ["evals/dev/09-stale-skill-conflict", "test/collect/sources/facts.test.ts"],
  },
  {
    id: "fact-changed-never-fires",
    what: "a fact_changed predicate never fires (case 10)",
    file: "src/changes/predicates.ts",
    find: '    if (f && f.freshness !== "current") return "fired";\n    return f ? "not_fired" : s;',
    replace: '    if (f && f.freshness !== "current") return "not_fired";\n    return "not_fired";',
    killers: ["evals/dev/10-rejection-reason-changed", "test/changes/changes.test.ts"],
  },
  {
    id: "status-quo-meets-everything",
    what: "discover marks the status-quo candidate as meeting every capability (case 01)",
    file: "src/discover/discover.ts",
    find: '  const statusQuo = candidate(catalog, "status-quo", "status-quo", inUse, capabilities, mode);',
    replace: '  const statusQuo = { ...candidate(catalog, "status-quo", "status-quo", inUse, capabilities, mode), satisfies: capabilities, missing: [], unverified: [] };',
    killers: ["evals/dev/01-capability-discovery", "test/discover/discover.test.ts"],
  },
  {
    id: "allowance-per-project",
    what: "cost applies each allowance per project instead of once per account (case 08)",
    file: "src/cost/estimate.ts",
    find: "  const base = lines(plan, usage);",
    replace: [
      "  // MUTANT: each project's usage is set against its own allowance, then the lines are added up.",
      "  const each = registered.map((p) => lines(plan, sumUsage([p], scenario)));",
      "  const base = {",
      "    ...lines(plan, usage),",
      "    lines: [...usage.keys()].flatMap((metric) => {",
      "      const ls = each.flatMap((x) => x.lines.filter((l) => l.metric === metric));",
      "      const sum = (f: (l: CostLine) => number) => ls.reduce((s, l) => s + f(l), 0);",
      "      return ls.length === 0 ? [] : [{ ...ls[0]!, usage: sum((l) => l.usage), included: sum((l) => l.included), billable: sum((l) => l.billable), price: ls.every((l) => l.price === null) ? null : sum((l) => l.price ?? 0) }];",
      "    }),",
      "  };",
    ].join("\n"),
    killers: ["evals/dev/08-shared-allowance", "test/cost/estimate.test.ts"],
  },
  {
    id: "code-digest-ignores-content",
    what: "the code snapshot digest ignores the contents of source files, so an uncommitted edit reuses old results (case 12)",
    file: "src/collect/code/snapshot.ts",
    find: "    files.push({ path: r.path, digest: digestText(walked.files[i]!.text) });",
    replace: "    files.push({ path: r.path, digest: digestText(r.path) });",
    killers: ["evals/dev/12-uncommitted-change", "test/collect/code/snapshot.test.ts"],
  },
  {
    id: "attest-zero-tests-pass",
    what: "attest counts a run with zero tests as passed",
    file: "src/protocol/attest.ts",
    find: '  if (o.summary.counted === 0) return "zero_tests";',
    replace: "  // MUTANT: a run that counted no tests is judged like any other.",
    killers: ["test/protocol/attest.test.ts"],
  },
  {
    id: "attest-no-remote-guard",
    what: "attest skips the remote-binding guard",
    file: "src/protocol/attest.ts",
    find: "  if (refusal) throw refusal;",
    replace: "  // MUTANT: the refusal is computed and ignored.",
    killers: ["test/protocol/attest.test.ts"],
  },
  {
    id: "cf-unlisted-argv",
    what: "the cf transport turns an operation outside the allowlist into cf arguments and runs them",
    file: "src/collect/account/cf.ts",
    find: [
      '      if (!Object.hasOwn(ALLOWLIST, op)) throw new FlareplanError("E_NOT_ALLOWED", { got: op, allowed: Object.keys(ALLOWLIST) });',
      "      const spec = ALLOWLIST[op];",
    ].join("\n"),
    // A fallback spec, so cf really runs: deleting the guard alone would crash on an undefined spec instead.
    replace: '      const spec = ALLOWLIST[op] ?? { argv: () => op.split("."), pagination: "page", requiredPermission: "", fact: null, mapItem: () => null };',
    killers: ["test/collect/account/cf.test.ts"],
  },
  {
    id: "safepath-dotdot",
    what: 'safePath accepts a ".." component',
    file: "src/core/paths.ts",
    find: '  if (rel.includes("\\0") || isAbsolute(rel) || parts.includes("..")) {',
    replace: '  if (rel.includes("\\0") || isAbsolute(rel)) {',
    killers: ["test/core/paths.test.ts"],
  },
  {
    id: "heuristic-pass-untested",
    what: "the CheckResult rule that a heuristic pass needs provenance tested is removed, and queues.idempotency passes on a static match (case 05)",
    file: "src/core/schema/records.ts",
    find: '  .refine((r) => !(r.rule_kind === "heuristic" && r.status === "pass") || r.provenance === "tested", {',
    replace: "  .refine(() => true, {",
    also: [{ file: "src/rules/queues-idempotency.ts", find: '          status: "unknown",', replace: '          status: "pass",' }],
    killers: ["test/core/schema.test.ts", "test/rules/heuristic.test.ts", "evals/dev/05-queue-duplicate-delivery"],
  },
  {
    id: "missing-product-after-partial-list",
    what: "a product unobserved by partial or offline listings is reported as missing from live indexes",
    file: "src/commands/products.ts",
    find: 'const missing: Evidence = INDEX_SOURCES.every((s) => listing_scope.includes(s)) ? "not_listed" : "listing_unknown";',
    replace: 'const missing: Evidence = "not_listed";',
    killers: ["test/commands/products.test.ts"],
  },
  {
    id: "changed-product-evidence-counts",
    what: "a previously reviewed product capability still counts after the source context changes",
    file: "src/discover/project-catalog.ts",
    find: 'return projectEvidenceDigest(fact) === link.evidence_digest ? "current" : "source_changed";',
    replace: 'return "current";',
    killers: ["test/discover/project-catalog.test.ts"],
  },
  {
    id: "partial-publication-read-as-complete",
    what: "a readable publication hides a failed feed or archive page",
    file: "src/collect/sources/publications.ts",
    find: '  return window.examined || primaryExamined ? "partial" : "unavailable";',
    replace: '  return window.examined || primaryExamined ? "ok" : "unavailable";',
    killers: ["test/collect/sources/publication-archives.test.ts"],
  },
  {
    id: "mcp-stale-draft-accepted",
    what: "a writer can submit a changed MCP draft with the digest of its old contents",
    file: "src/mcp/proposals.ts",
    find: 'if (current !== expected) throw new FlareplanError("E_REVISION_CONFLICT", {',
    replace: 'if (false) throw new FlareplanError("E_REVISION_CONFLICT", {',
    killers: ["test/mcp/server.test.ts"],
  },
  {
    id: "missing-intermediary-counts",
    what: "a role is mapped even though its required intermediary is missing from that design",
    file: "src/discover/role-comparisons.ts",
    find: "role.supported_by.some(has) && role.required_products.every(has)",
    replace: "role.supported_by.some(has)",
    killers: ["test/commands/role-comparisons.test.ts"],
  },
  {
    id: "unchecked-page-promoted",
    what: "a document the reader flagged for review appears in a role comparison",
    file: "src/discover/role-comparisons.ts",
    find: 'p.status === "ok" && p.suspicious_content === false',
    replace: 'p.status === "ok"',
    killers: ["test/commands/recommend.test.ts"],
  },
  {
    id: "listing-treated-as-capability",
    what: "a product name match supplies the same support as a documented capability",
    file: "src/discover/role-comparisons.ts",
    find: "const supported_alternatives = role.supported_by.filter",
    replace: "const supported_alternatives = role.candidates.filter",
    killers: ["test/commands/recommend.test.ts"],
  },
  {
    id: "partial-example-applies",
    what: "an integration example for two products is attached to a design that uses only one",
    file: "src/discover/choices.ts",
    find: "e.products.every(id => option.products.includes(id))",
    replace: "e.products.some(id => option.products.includes(id))",
    killers: ["test/commands/role-comparisons.test.ts"],
  },
  {
    id: "incidental-product-attributed",
    what: "an unrelated documentation link in a Blog post identifies the product for a different job",
    file: "src/discover/role-comparisons.ts",
    find: "lead.product_links.filter(l => l.in_passage).map",
    replace: "lead.product_links.map",
    killers: ["test/commands/recommend.test.ts"],
  },
  {
    id: "inactive-decision-notified",
    what: "a superseded decision still receives release review prompts",
    file: "src/changes/decision-updates.ts",
    find: 'd.status === "accepted" || d.status === "proposed"',
    replace: "true",
    killers: ["test/commands/service-updates.test.ts"],
  },
  {
    id: "unread-conditions-trusted",
    what: "a partial or suspicious page can supply an apparent release or pricing condition",
    file: "src/discover/product-research.ts",
    find: "page.suspicious_content !== false || hits.length",
    replace: "hits.length",
    killers: ["test/commands/recommend.test.ts"],
  },
  {
    id: "changed-listing-reuses-terms",
    what: "changing only the end of a public listing keeps the old search terms",
    file: "src/discover/product-search.ts",
    find: "fields.get(text)",
    replace: "fields.get(text.slice(0, 10))",
    also: [{ file: "src/discover/product-search.ts", find: "fields.set(text, field)", replace: "fields.set(text.slice(0, 10), field)" }],
    killers: ["test/discover/search-index.test.ts"],
  },
  {
    id: "caller-dictionary-replaced",
    what: "a request ignores changes in a custom vocabulary and reuses the first dictionary",
    file: "src/discover/lexicon.ts",
    find: "if (lexicon !== cache) return compile(lexicon);",
    replace: "",
    killers: ["test/discover/search-index.test.ts"],
  },
  {
    id: "changed-sitemap-reuses-urls",
    what: "a changed Blog sitemap returns the previous articles when its XML starts with the same tag",
    file: "src/collect/sources/blog-archive.ts",
    find: "const key = digestText(body)",
    replace: "const key = digestText(body.slice(0, 8))",
    killers: ["test/collect/sources/publication-archives.test.ts"],
  },
  {
    id: "wording-overrides-named-jobs",
    what: "a word in the request adds a requirement to the jobs the agent named, so no design covers them all",
    file: "src/discover/goal.ts",
    find: "  const capabilities = new Set((named ? roles : parts).flatMap(p => [...p.capabilities]));",
    replace: "  const capabilities = new Set(parts.flatMap(p => [...p.capabilities]));",
    killers: ["test/discover/named-jobs.test.ts"],
  },
  {
    id: "one-name-for-two-texts",
    what: "a location that stands for two different texts gets one short name, so a citation can show the wrong text",
    file: "src/core/output.ts",
    find: "    if (!cited.has(entry.source) || places.get(entry.source)!.length > 1) return [entry];",
    replace: "    if (!cited.has(entry.source)) return [entry];",
    killers: ["test/core/output.test.ts"],
  },
];

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const editsOf = (m: Mutation): Edit[] => [m, ...(m.also ?? [])];

/** How often `find` occurs in `text`, overlapping matches included. */
export function occurrences(text: string, find: string): number {
  let n = 0;
  if (find !== "") for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + 1)) n++;
  return n;
}

/** What makes the list unusable: a duplicate id, a find that does not occur exactly once, a missing killer. */
export function checkMutations(root: string, list: readonly Mutation[] = MUTATIONS): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const m of list) {
    if (ids.has(m.id)) problems.push(`${m.id}: duplicate id`);
    ids.add(m.id);
    for (const e of editsOf(m)) {
      const path = join(root, e.file);
      const n = existsSync(path) ? occurrences(readFileSync(path, "utf8"), e.find) : 0;
      if (n !== 1) problems.push(`${m.id}: find occurs ${n} times in ${e.file}`);
    }
    if (m.killers.length === 0) problems.push(`${m.id}: no killers`);
    for (const k of m.killers) if (!existsSync(join(root, k))) problems.push(`${m.id}: killer ${k} does not exist`);
  }
  return problems;
}

// --- running ------------------------------------------------------------------------------------------------------

const COPIED = ["src", "scripts", "catalog", "evals", "fixtures", "test", "vendor", "package.json", "vitest.config.ts"];
const DEV_CASE = /^evals\/dev\/(\d\d)-[^/]+\/?$/;

interface VitestReport {
  numPassedTests: number;
  testResults: { assertionResults: { status: string; fullName: string }[] }[];
}

type Outcome = "killed" | "survived" | "error";
interface KillerRun {
  outcome: Outcome;
  passed: number;
  failed: string[];
  /** Why a run is an error: it timed out, crashed without a failing test, or left no report. */
  reason?: string;
}

function copyRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "flareplan-mutation-"));
  const tsconfigs = readdirSync(ROOT).filter((n) => /^tsconfig.*\.json$/.test(n));
  for (const name of [...COPIED, ...tsconfigs]) cpSync(join(ROOT, name), join(dir, name), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  return dir;
}

function applyEdits(dir: string, m: Mutation): void {
  for (const e of editsOf(m)) {
    const path = join(dir, e.file);
    const text = readFileSync(path, "utf8");
    const n = occurrences(text, e.find);
    if (n !== 1) throw new Error(`${m.id}: find occurs ${n} times in ${e.file}`);
    const i = text.indexOf(e.find);
    // Sliced, not String#replace: a replacement holding "$&" or "$1" must stay literal.
    writeFileSync(path, text.slice(0, i) + e.replace + text.slice(i + e.find.length));
  }
}

/**
 * One killer, alone (`-t` would filter every file of a run): a dev case runs as its own tests in dev.test.ts.
 * Vitest is started with node, not `pnpm vitest`: pnpm in a copy whose node_modules is a symlink reinstalls through
 * the link and rewrites the real node_modules. Vitest's caches go into the copy for the same reason.
 */
function runKiller(dir: string, killer: string): KillerRun {
  const report = join(dir, ".mutation-report.json");
  rmSync(report, { force: true });
  const c = DEV_CASE.exec(killer);
  const target = c ? ["evals/dev/dev.test.ts", "-t", `^case ${c[1]}: `] : [killer];
  const r = spawnSync(
    process.execPath,
    [join(dir, "node_modules/vitest/vitest.mjs"), "run", ...target, "--reporter=json", `--outputFile=${report}`, "--no-cache", `--fsModuleCachePath=${join(dir, ".vitest-cache")}`, "--configLoader=native"],
    { cwd: dir, stdio: "ignore", timeout: 5 * 60_000 },
  );
  if (r.status === null) return { outcome: "error", passed: 0, failed: [], reason: "timeout" };
  if (!existsSync(report)) return { outcome: "error", passed: 0, failed: [], reason: "no_report" };
  const json = JSON.parse(readFileSync(report, "utf8")) as VitestReport;
  const failed = json.testResults.flatMap((f) => f.assertionResults.filter((a) => a.status === "failed").map((a) => a.fullName));
  if (r.status === 0) return { outcome: "survived", passed: json.numPassedTests, failed };
  // A failing exit with no failing test is a crash (an import error, say), never a kill.
  return failed.length > 0 ? { outcome: "killed", passed: json.numPassedTests, failed } : { outcome: "error", passed: json.numPassedTests, failed, reason: "no_failed_test" };
}

function inCopy<T>(fn: (dir: string) => T): T {
  const dir = copyRepo();
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Result {
  id: string;
  what: string;
  result: Outcome;
  killers: string[];
  killed_by: string[];
  errors?: { killer: string; reason: string }[];
  failed_count: number;
  failed_tests: string[];
}

function runMutation(m: Mutation): Result {
  return inCopy((dir) => {
    applyEdits(dir, m);
    const runs = m.killers.map((k) => ({ killer: k, ...runKiller(dir, k) }));
    const killedBy = runs.filter((r) => r.outcome === "killed").map((r) => r.killer);
    const errors = runs.filter((r) => r.outcome === "error").map((r) => ({ killer: r.killer, reason: r.reason ?? "error" }));
    const failed = runs.flatMap((r) => r.failed);
    const result: Outcome = killedBy.length > 0 ? "killed" : errors.length > 0 ? "error" : "survived";
    return { id: m.id, what: m.what, result, killers: m.killers, killed_by: killedBy, ...(errors.length > 0 ? { errors } : {}), failed_count: failed.length, failed_tests: failed.slice(0, 10) };
  });
}

function markdown(results: readonly Result[]): string {
  const cell = (s: string) => s.replaceAll("|", "\\|");
  const rows = results.map((r) => `| \`${r.id}\` | ${cell(r.what)} | ${r.killed_by.length > 0 ? r.killed_by.map((k) => `\`${k}\``).join("<br>") : "none"} | ${r.result} |`);
  const killed = results.filter((r) => r.result === "killed").length;
  return [
    "# Mutation testing (spec §15.1)",
    "",
    "（日本語の要約: 中核のルールと安全の決まりを、1 つずつわざと壊した版（ミューテーション）を一時的なコピーに作り、対応するテストや開発用ケースが落ちる（killed）ことを確かめた結果。`pnpm mutation` が作り直す。手で書き換えない。）",
    "",
    "Generated by `pnpm mutation` (`scripts/mutation.ts`); do not edit by hand. Each mutant is a temporary copy of the",
    "repository with one deliberate break: one exact text replacement (one mutant needs a second edit in another file).",
    "Its killers (a test file, or one dev case of `evals/dev`) run against the copy; \"killed by\" lists the killers that",
    "reported a failing test. A crash or a timeout is an error, never a kill. Before any mutant, every killer passes on",
    "an unmutated copy.",
    "",
    "| id | what it breaks | killed by | result |",
    "|---|---|---|---|",
    ...rows,
    "",
    `Killed: ${killed} of ${results.length}.`,
    "",
  ].join("\n");
}

// Comparing paths works on every supported Node release and is false under vitest.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  const problems = checkMutations(ROOT);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(2);
  }
  // A killer that fails without a mutant would "kill" every mutant, so the unmutated copy must pass each one.
  const killers = [...new Set(MUTATIONS.flatMap((m) => m.killers))];
  const broken = inCopy((dir) => killers.flatMap((k) => {
    const r = runKiller(dir, k);
    console.error(`baseline ${k}: ${r.outcome === "survived" ? "passes" : r.reason ?? r.outcome}`);
    return r.outcome === "survived" && r.passed > 0 ? [] : [k];
  }));
  if (broken.length > 0) {
    console.error(`killers that do not pass on an unmutated copy: ${broken.join(", ")}`);
    process.exit(2);
  }
  const results = MUTATIONS.map((m) => {
    const r = runMutation(m);
    console.error(`${m.id}: ${r.result}${r.killed_by.length > 0 ? ` by ${r.killed_by.join(", ")}` : ""}`);
    return r;
  });
  const count = (o: Outcome) => results.filter((r) => r.result === o).length;
  console.log(JSON.stringify({ mutations: results.length, killed: count("killed"), survived: count("survived"), errors: count("error"), results }, null, 2));
  mkdirSync(join(ROOT, "docs/eval"), { recursive: true });
  writeFileSync(join(ROOT, "docs/eval/mutation.md"), markdown(results));
  process.exitCode = count("killed") === results.length ? 0 : 1;
}
