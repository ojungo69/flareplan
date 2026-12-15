import { link, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as snapshotMod from "../../src/collect/code/snapshot.ts";
import { loadModel } from "../../src/core/engine.ts";
import type { ExecFn } from "../../src/core/io.ts";
import { makeId } from "../../src/core/ids.ts";
import { openLedger } from "../../src/core/ledger.ts";
import * as pathsMod from "../../src/core/paths.ts";
import type { EnvConfig } from "../../src/core/schema/config.ts";
import type { Model } from "../../src/core/schema/model.ts";
import type { CheckResult, Decision } from "../../src/core/schema/records.ts";
import { attest, readSummary, remoteRefusal } from "../../src/protocol/attest.ts";
import { kvFlagPropagation } from "../../src/rules/kv-flag-propagation.ts";
import { obligationFile, obligationKey, obligationTemplate } from "../../src/rules/templates.ts";
import { heuristicModel, withProof } from "../rules/heuristic-model.ts";
import { type ExecCall, fakeRunner, NOW, readDecision, run, runnerOutput, type Sandbox, sandbox, seedDecision, writeUserConfig, writeVitestReport } from "./helpers-15b.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

/** The --allow-remote token a refusal's Action passes, never the names from the config (decision 20). */
const TOKEN = expect.stringMatching(/^sha256:[0-9a-f]{64}$/);

it.each([undefined, "native_comparison"] as const)("does not use an older attestation (%s) to verify a numeric propagation requirement", (boundCheck) => {
  const m = heuristicModel("clean-flag");
  const code = { ...m.code, files: [...m.code.files, { path: "src/flags.ts", digest: `sha256:${"7".repeat(64)}` as const }] };
  const legacy = withProof({ ...m, code }, { kind: "propagation-measure", subject: "kv.flag-read:src/flags.ts#isKilled", maxSeconds: 120, boundChecked: false });
  legacy.decisions[0]!.obligations[0]!.last_run!.bound_checked = true;
  legacy.decisions[0]!.obligations[0]!.last_run!.bound_check = boundCheck;
  expect(kvFlagPropagation.evaluate(legacy)).toMatchObject([{ status: "unknown", actions: [{ kind: "run_obligation" }] }]);
});

describe("what attest records is what the heuristic rules read as a proof", () => {
  // A D1 check-then-act linked to a single-winner requirement: d1.check-then-act fails until a strong, current proof.
  const SUBJECT = "d1.check-then-act:src/booking.ts#claimSlot";
  const CODE = [
    "export async function claimSlot(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
    '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
    "  if (row && row.booked_by !== null) return false;",
    '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
    "  return true;",
    "}",
    "",
  ].join("\n");
  const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";

  /** The decision comes from `flareplan review`, never a hand-built record, so the test sees the deps review writes. */
  async function reviewThenAttest(s: Sandbox) {
    await writeFile(join(s.repo, "src/booking.ts"), CODE);
    const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
    await writeFile(req, (await readFile(req, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", SUBJECT));
    await writeUserConfig(s);
    // The file and key the rule looks for (rules/templates.ts), so findProof sees this obligation.
    const file = obligationFile("concurrent-claims", SUBJECT);
    await mkdir(join(s.repo, dirname(file)), { recursive: true });
    await writeFile(join(s.repo, file), 'import { it } from "vitest";\nit("one winner", () => {});\n');
    await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
    await writeFile(
      join(s.repo, PROPOSAL),
      JSON.stringify({
        proposal_version: 1,
        decision: { key: "booking-write-path", existing: null },
        title: "Booking write path",
        requirements: ["REQ-no-double-booking"],
        context: "Slots are claimed with a D1 SELECT, then an UPDATE.",
        drivers: ["no double booking"],
        candidates: [
          {
            key: "status-quo",
            kind: "status-quo",
            title: "Keep the SELECT then UPDATE, proven by a concurrency test",
            products: ["d1"],
            claims: [{ about: "REQ-no-double-booking", verdict: "supports", text: "The concurrency test shows one winner.", evidence: [{ code: SUBJECT }] }],
            obligations: [
              {
                key: obligationKey("concurrent-claims", SUBJECT),
                level: 1,
                statement: "20 concurrent claims for one slot: exactly one wins",
                test: { runner: "vitest", file },
                negative_control: { env: { BOOKING_IMPL: "unconditional" }, expect: "fail" },
              },
            ],
          },
        ],
        selected: "status-quo",
        not_selected: [],
      }),
    );
    const reviewed = await run(s, ["review", PROPOSAL]);
    expect([0, 1, 4]).toContain(reviewed.exit);
    const root = await s.root();
    const [decision] = (await loadModel(root, { now: NOW })).decisions;
    const obligation = decision!.obligations[0]!;
    const attested = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    return { decision: decision!, obligation, attested };
  }

  const byRule = async (s: Sandbox) => ((await run(s, ["check"])).env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act");

  it("review registers the obligation and cites the code; attest records a strong run on it", async () => {
    const s = await sandbox("booking-d1");
    try {
      const { decision, attested } = await reviewThenAttest(s);
      // The shape review writes today: the cited code fact under its key, the test under its path.
      expect(decision.deps.code).toHaveProperty([SUBJECT]);
      expect(attested.exit).toBe(0);
      expect(attested.env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "strong", last_run: { negative_control: "failed_as_expected", tests_counted: 2, code_digest: expect.stringMatching(/^sha256:/) } } });
      // The ADR review wrote is rewritten from the attested revision: it no longer shows the obligation open.
      const out = attested.env.results[0] as { adr: string; decision: { revision: string } };
      const adr = await readFile(join((await s.root()).root, out.adr), "utf8");
      expect(adr).toContain(`revision: ${out.decision.revision}`);
      expect(adr).toMatch(/: passed, strong, `/);
    } finally {
      await s.cleanup();
    }
  });

  // review records a cited code fact under its code key; findProof accepts that key, the file path, or another key in
  // the same file (rules/heuristic-support.ts recordedFileDigest).
  it("a strong run on a reviewed decision turns the finding into pass with provenance tested", async () => {
    const s = await sandbox("booking-d1");
    try {
      await reviewThenAttest(s);
      expect(await byRule(s)).toMatchObject({ status: "pass", provenance: "tested", freshness: "current" });
    } finally {
      await s.cleanup();
    }
  });
});

describe("readSummary (recorded vitest 5 and node 26 outputs)", () => {
  const read = async (name: string, file = "test/x.test.ts") => readSummary(await runnerOutput(name), file, name.startsWith("node") ? "node" : "vitest");

  it("counts the tests vitest ran, never skipped or todo ones", async () => {
    expect(await read("vitest-pass")).toEqual({ counted: 2, failed: 0, files: 1 });
    expect(await read("vitest-fail")).toEqual({ counted: 2, failed: 1, files: 1 });
    expect(await read("vitest-empty")).toEqual({ counted: 0, failed: 0, files: 1 });
    expect(await read("vitest-throw")).toEqual({ counted: 0, failed: 0, files: 1 });
    expect(await read("vitest-skip")).toEqual({ counted: 0, failed: 0, files: 1 });
  });

  it("reads the last summary, so a test that prints a fake one earlier is not believed", async () => {
    const out = await runnerOutput("vitest-log");
    expect(out).toContain("Tests  99 passed (99)");
    expect(readSummary(out, "test/log.test.ts", "vitest")).toEqual({ counted: 1, failed: 0, files: 1 });
  });

  it("reads only the configured runner's format, so a node test printing a vitest summary is not believed", async () => {
    const out = await runnerOutput("node-fake-vitest");
    expect(out).toContain("Tests  5 passed (5)");
    expect(readSummary(out, "test/fake.test.mjs", "node")).toEqual({ counted: 0, failed: 0, files: null });
  });

  it("reads only vitest's format for vitest, so a node block a test's child prints after vitest's summary is not believed", async () => {
    const late = `${await runnerOutput("vitest-pass")}\nℹ tests 3\nℹ suites 0\nℹ pass 3\nℹ fail 0\nℹ cancelled 0\n`;
    expect(readSummary(late, "test/x.test.ts", "vitest")).toEqual({ counted: 2, failed: 0, files: 1 });
  });

  it("does not count the test node makes up for a file that registers none", async () => {
    expect(await read("node-pass", "test/pass.test.mjs")).toEqual({ counted: 2, failed: 0, files: null });
    expect(await read("node-fail", "test/fail.test.mjs")).toEqual({ counted: 2, failed: 1, files: null });
    // An empty file is reported as one passing test, a file that throws on import as one failing test.
    expect(await read("node-empty", "test/empty.test.mjs")).toEqual({ counted: 0, failed: 0, files: null });
    expect(await read("node-throw", "test/throw.test.mjs")).toEqual({ counted: 0, failed: 0, files: null });
    expect(await read("node-skip", "test/skip.test.mjs")).toEqual({ counted: 0, failed: 0, files: null });
  });

  it("fails closed on output it does not recognize", () => {
    for (const format of ["vitest", "node"] as const) {
      expect(readSummary("", "t.ts", format)).toBeNull();
      expect(readSummary("all good, 3 tests passed\n", "t.ts", format)).toBeNull();
      // A Tests line without the Test Files line above it is not vitest's summary.
      expect(readSummary("      Tests  3 passed (3)\n", "t.ts", format)).toBeNull();
      expect(readSummary("ℹ tests 3\nℹ pass 3\n", "t.ts", format)).toBeNull();
    }
  });

  it("ignores colour codes", () => {
    const colored = "\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m1 passed\u001b[39m\u001b[22m (1)\n\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m2 passed\u001b[39m\u001b[22m (2)\n";
    expect(readSummary(colored, "t.ts", "vitest")).toEqual({ counted: 2, failed: 0, files: 1 });
  });
});

describe("remoteRefusal without a config", () => {
  it("asks which config to read, listing the candidate files, when flareplan.yaml names none", () => {
    const candidates = ["apps/a/wrangler.jsonc", "dist/wrangler.json"];
    const m = {
      config: null,
      settings: { project: "example" },
      code: { scope: { examined: [], not_examined: candidates.map((item) => ({ item, reason: "not_configured" })) } },
    } as unknown as Model;
    const refusal = remoteRefusal(m, [], new Set(), "OBL-single-winner-0001");
    expect(refusal?.infos[0]?.fix).toMatchObject({ kind: "ask_user", why: { template: "config_not_chosen" }, options: candidates });
  });
});

describe("remoteRefusal with a computed part in the config", () => {
  const OBL = "OBL-single-winner-0001";
  const env = (name: string, unresolved: string[]): EnvConfig => ({ name, bindings: [], unresolved: unresolved.map((key) => ({ key, reason: "r" })) }) as unknown as EnvConfig;
  // `dynamic` holds the paths of the computed parts, as the config reader reports them.
  const refusal = (dynamic: string[], ...environments: EnvConfig[]) =>
    remoteRefusal({ config: { file: "cloudflare.config.ts", environments, dynamic: dynamic.map((path) => ({ path, line: 1 })), unknown_keys: [] } } as unknown as Model, [], new Set(), OBL);

  it("runs when no computed part can hide a binding", () => {
    expect(refusal(["vars.RETRIES", "compatibility_flags[0]"], env("default", ["vars", "compatibility_flags", "main"]))).toBeNull();
    // A binding key is listed for an entry without a name too (`assets` without `binding`): nothing computed there.
    expect(refusal(["vars.RETRIES"], env("default", ["vars", "assets"]))).toBeNull();
  });

  it("refuses for a computed binding key, a computed env map (named environments vanish) or a computed whole", () => {
    const cases = [
      ["env.staging.services[0].service", env("staging", ["services"]), "cloudflare.config.ts#env.staging.services", "services"],
      ["kv_namespaces[0].id", env("default", ["kv_namespaces"]), "cloudflare.config.ts#kv_namespaces", "kv_namespaces"],
      ["env", env("default", ["env"]), "cloudflare.config.ts#env", "env"],
      ["", env("default", ["*"]), "cloudflare.config.ts#*", "*"],
    ] as const;
    for (const [dynamic, e, path, key] of cases) {
      // The top level is the first environment (attest decides it by position, as load.ts does): a "default" case is it.
      const environments = e.name === "default" ? [e] : [env("default", []), e];
      expect(refusal([dynamic], ...environments)?.infos).toEqual([
        expect.objectContaining({ code: "E_REMOTE_BINDING", path, got: "config_unresolved", fix: expect.objectContaining({ why: { template: "attest_config_dynamic", params: { keys: key } } }) }),
      ]);
    }
  });
});

describe("flareplan attest", () => {
  const vitestOutput = (header: string, lines: string, failed = false) => ({
    stdout: `\n${header}\n\n${lines}\n\n Test Files  1 ${failed ? "failed" : "passed"} (1)\n      Tests  1 ${failed ? "failed" : "passed"} (1)\n`,
    stderr: "",
    code: failed ? 1 : 0,
    signal: null,
  });

  let s: Sandbox;
  let calls: ExecCall[];
  beforeEach(async () => {
    s = await sandbox();
    calls = [];
  });
  afterEach(() => s.cleanup());

  it("runs the registered test and its negative control, and records a strong pass", async () => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s, { args: ["--reporter=default"] });
    const saved = process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_API_TOKEN = "fake-token-for-the-test";
    let res;
    try {
      res = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls));
    } finally {
      if (saved === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
      else process.env.CLOUDFLARE_API_TOKEN = saved;
    }
    const { exit, env, raw } = res;
    expect(exit).toBe(0);
    expect(env.state).toBe("complete");
    // argv = runner argv + test file + args, without a shell; 300 s timeout; run at the repository root.
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ file: "pnpm", args: ["exec", "vitest", "run", obligation.test.file, "--reporter=default", "--reporter=json", expect.stringMatching(/^--outputFile\.json=/)], timeoutMs: 300_000, cwd: (await s.root()).repo });
    for (const c of calls) {
      expect(c.env).toBeDefined();
      expect(Object.keys(c.env!).some((k) => /TOKEN|SECRET|CLOUDFLARE/.test(k))).toBe(false);
      expect(JSON.stringify(c.env)).not.toContain("fake-token-for-the-test");
    }
    expect(calls[0]!.env!.FLAREPLAN_NEGATIVE_CONTROL).toBeUndefined();
    expect(calls[1]!.env).toMatchObject({ FLAREPLAN_NEGATIVE_CONTROL: "1", BOOKING_IMPL: "kv" });

    const [r] = env.results as { obligation: { status: string; strength: string; last_run: { tests_counted: number; negative_control: string; exit_code: number; run: string } }; test_label: string; reason: null }[];
    expect(r!.obligation).toMatchObject({ status: "passed", strength: "strong", last_run: { tests_counted: 2, negative_control: "failed_as_expected", exit_code: 0 } });
    expect(r!.reason).toBeNull();
    expect(r!.test_label).toBe("agent-authored, unreviewed");
    expect(env.summary).toContain("agent-authored, unreviewed");

    // Recorded on the decision through the ledger, with the revision it was based on.
    const stored = await readDecision(s, decision.id);
    expect(stored.parent_revision).toBe(decision.revision);
    expect(stored.updated_by).toBe("flareplan");
    expect(stored.obligations[0]).toMatchObject({ status: "passed", strength: "strong" });
    // ...and under this machine's private state.
    const root = await s.root();
    const local = await readdir(join(root.privateDir, "attest"));
    expect(local).toEqual([`${r!.obligation.last_run.run.slice("sha256:".length)}.json`]);

    // Only counts and hashes: no runner output anywhere.
    const written = [await readFile(join(root.ledger, "decisions", `${decision.id}.json`), "utf8"), await readFile(join(root.privateDir, "attest", local[0]!), "utf8"), raw];
    for (const text of written) expect(text).not.toContain("RUN  v5.1.2");
  });

  it("leaves a Vitest run open when it has only a human-readable report", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const exec: ExecFn = async () => vitestOutput(` RUN  v5.1.2 ${s.repo}`, ` ✓ ${obligation.test.file} (1 test) 1ms`);
    const { env } = await run(s, ["attest", obligation.id], exec);
    expect(env.results[0]).toMatchObject({ reason: "test_file_unidentified", obligation: { status: "open", strength: "none" } });
    expect(env.actions[0]).toMatchObject({ kind: "ask_user" });
  });

  it.each(["main", "control"])("refuses attestation when a scanned dependency changes and is restored during the %s run", async (during) => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s);
    const source = join(s.repo, "src/booking.ts");
    const original = await readFile(source, "utf8");
    const runner = fakeRunner({ main: "vitest-pass", control: "vitest-fail" });
    const exec: ExecFn = async (file, args, opts) => {
      if ((opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1") === (during === "control")) {
        await writeFile(source, `${original}\n// changed during run\n`);
        await writeFile(source, original);
      }
      return runner(file, args, opts);
    };
    const { env } = await run(s, ["attest", obligation.id], exec);
    expect(env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", fix: { kind: "run_obligation" } });
    expect((await readDecision(s, decision.id)).revision).toBe(decision.revision);
  });

  it.each(["unused", "comment", "template string", "unreachable"])("does not record a propagation bound from a %s declaration or assertion", async (state) => {
    await writeUserConfig(s);
    const { file, content } = obligationTemplate("propagation-measure", { subject: "kv.flag-read:src/flags.ts#read", maxSeconds: 30 });
    const line = "const MAX_SECONDS: number | null = 30;";
    const bound = content.split("\n").find((line) => line.includes("if (MAX_SECONDS !== null"))!.trim();
    const differentLimit = bound.replace("seconds <= MAX_SECONDS", "seconds <= 60");
    const invalid: Record<string, string> = {
      unused: content.replace(bound, differentLimit),
      comment: content.replace(line, `/*\n${line}\n*/`).replace(bound, differentLimit),
      "template string": content.replace(line, `const note = \`\n${line}\n\`;`).replace(bound, differentLimit),
      unreachable: content.replace(bound, `if (seconds < 60) return;\n    ${bound}`),
    };
    const { obligation } = await seedDecision(s, { file, testText: invalid[state]!.replace("const seconds: number = notFilledIn();", "const seconds = 20;") });
    const { env } = await run(s, ["attest", obligation.id], propagationReport);
    const result = env.results[0] as { obligation: { last_run: unknown } };
    expect(result.obligation.last_run).not.toHaveProperty("max_seconds");
  });

  const propagationTitle = "measures how long a flag change takes to be seen from another location";
  const propagationReport: ExecFn = async (_file, args, opts) => {
    const control = opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1";
    const file = args.find((a) => a.endsWith(".test.ts"))!;
    await writeVitestReport(args, [{ name: join(opts.cwd!, file), statuses: [control ? "failed" : "passed"], title: propagationTitle }]);
    return vitestOutput("", "", control);
  };

  it("records the bound enforced by the passing propagation template", async () => {
    await writeUserConfig(s);
    const { file, content } = obligationTemplate("propagation-measure", { subject: "kv.flag-read:src/flags.ts#read", maxSeconds: 30 });
    const { obligation } = await seedDecision(s, { file, testText: content.replace("const seconds: number = notFilledIn();", "const seconds = NEGATIVE_CONTROL ? 60 : 20;") });
    const { env } = await run(s, ["attest", obligation.id], propagationReport);
    expect(env.results[0]).toMatchObject({ obligation: { strength: "strong", last_run: { max_seconds: 30, bound_check: "immutable_native_comparison" } } });
  });

  it("recognizes a top-level polling helper in the passing propagation template", async () => {
    await writeUserConfig(s);
    const { file, content } = obligationTemplate("propagation-measure", { subject: "kv.flag-read:src/flags.ts#read", maxSeconds: 30 });
    const testText = content
      .replace('describe("obligation:', 'async function poll() { return NEGATIVE_CONTROL ? 60 : 20; }\ndescribe("obligation:')
      .replace("const seconds: number = notFilledIn();", "const seconds = await poll();");
    const { obligation } = await seedDecision(s, { file, testText });
    const { env } = await run(s, ["attest", obligation.id], propagationReport);
    expect(env.results[0]).toMatchObject({ obligation: { last_run: { max_seconds: 30, bound_checked: true } } });
  });

  it("does not derive a propagation bound from an extensible matcher", async () => {
    await writeUserConfig(s);
    const { file } = obligationTemplate("propagation-measure", { subject: "kv.flag-read:src/flags.ts#read", maxSeconds: 30 });
    const testText = [
      'import { expect, it } from "vitest";',
      "const MAX_SECONDS = 30;",
      `it(${JSON.stringify(propagationTitle)}, () => {`,
      "  const seconds = 20;",
      "  expect.extend({});",
      "  expect(seconds).toBeLessThanOrEqual(MAX_SECONDS);",
      "});",
    ].join("\n");
    const { obligation } = await seedDecision(s, { file, testText });
    const { env } = await run(s, ["attest", obligation.id], propagationReport);
    expect((env.results[0] as { obligation: { last_run: unknown } }).obligation.last_run).not.toHaveProperty("bound_checked");
  });

  it.each(["seconds = 0;", "const reset = () => { seconds = 0; }; reset();"])("R3-24 does not record a propagation bound from a rewritten measurement: %s", async (setup) => {
    await writeUserConfig(s);
    const { file, content } = obligationTemplate("propagation-measure", { subject: "kv.flag-read:src/flags.ts#read", maxSeconds: 30 });
    const testText = content.replace("const seconds: number = notFilledIn();", `let seconds: number = notFilledIn();\n    ${setup}`);
    const { obligation } = await seedDecision(s, { file, testText });
    const { env } = await run(s, ["attest", obligation.id], propagationReport);
    expect(env.results[0]).toMatchObject({ obligation: { status: "passed", last_run: expect.not.objectContaining({ bound_checked: true }) } });
  });

  it("does not use a passing title from another suite to credit a skipped propagation test", async () => {
    await writeUserConfig(s);
    const { file, content } = obligationTemplate("propagation-measure", { subject: "kv.flag-read:src/flags.ts#read", maxSeconds: 30 });
    const testText = content.replace("  it(", "  it.skip(") + `\ndescribe("other suite", () => it(${JSON.stringify(propagationTitle)}, () => expect(true).toBe(true)));\n`;
    const { obligation } = await seedDecision(s, { file, testText });
    const exec: ExecFn = async (_file, args, opts) => {
      const control = opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1";
      await writeVitestReport(args, [{ name: join(opts.cwd!, file), statuses: ["skipped", control ? "failed" : "passed"], title: propagationTitle }]);
      return vitestOutput("", "", control);
    };
    const { env } = await run(s, ["attest", obligation.id], exec);
    expect((env.results[0] as { obligation: { last_run: unknown } }).obligation.last_run).not.toHaveProperty("bound_checked");
  });

  it.each([false, true])("R3-23 offers a Vitest registration action when Node passes without a required propagation bound (custom registration: %s)", async (custom) => {
    const subject = "kv.flag-read:src/flags.ts#read";
    const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
    const original = await readFile(req, "utf8");
    await writeFile(req, original.replace("max_propagation_seconds: null", "max_propagation_seconds: 80")
      .replace(/  code: .*\n/, `  code: ["${subject}"]\n`));
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s, {
      subject,
      runner: "node-test", file: "test/pass.test.mjs",
      obligation: { id: makeId("OBL", custom ? "my-flag-measurement" : obligationKey("propagation-measure", subject), "seed") },
    });
    const { env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "node-pass", control: "node-fail" }));
    expect(env.errors).toEqual([]);
    expect(env.results[0]).toMatchObject({ obligation: { status: "passed", last_run: expect.not.objectContaining({ bound_checked: true }) } });
    expect(env.actions).toContainEqual(expect.objectContaining({
      why: expect.objectContaining({ template: "attest_propagation_bound_unverified" }),
      do: { argv: ["flareplan", "review", "<proposal.json>"] },
      done_when: expect.stringContaining("Vitest"),
    }));
  });

  it("does not ask for a propagation bound when attesting another kind of obligation on a decision with a flag claim", async () => {
    const flagSubject = "kv.flag-read:src/flags.ts#read";
    const bookingSubject = "kv.read-then-write:src/booking.ts#claimSlot";
    const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
    const original = await readFile(req, "utf8");
    await writeFile(req, original.replace("max_propagation_seconds: null", "max_propagation_seconds: 80")
      .replace(/  code: .*\n/, `  code: ["${flagSubject}", "${bookingSubject}"]\n`));
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s, {
      subject: flagSubject,
      runner: "node-test", file: obligationFile("concurrent-claims", bookingSubject),
      obligation: { id: makeId("OBL", obligationKey("concurrent-claims", bookingSubject), "seed") },
    });
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "node-pass", control: "node-fail" }));
    expect(exit).toBe(0);
    expect(env.errors).toEqual([]);
    expect(env.actions).toEqual([]);
  });

  it("does not ask for a propagation bound on a custom obligation when the decision already has a recognized propagation obligation", async () => {
    const flagSubject = "kv.flag-read:src/flags.ts#read";
    const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
    const original = await readFile(req, "utf8");
    await writeFile(req, original.replace("max_propagation_seconds: null", "max_propagation_seconds: 80")
      .replace(/  code: .*\n/, `  code: ["${flagSubject}"]\n`));
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s, {
      subject: flagSubject,
      runner: "node-test", file: "test/pass.test.mjs",
      obligation: { id: makeId("OBL", "other-check", "seed") },
    });
    const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = decision;
    const propObligation = {
      ...obligation,
      id: makeId("OBL", obligationKey("propagation-measure", flagSubject), "seed"),
      test: { ...obligation.test, file: obligationFile("propagation-measure", flagSubject) },
    };
    await (await openLedger(await s.root())).write(
      "Decision",
      { ...content, obligations: [obligation, propObligation] },
      { expectRevision: revision, actor: "agent", now: NOW },
    );
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "node-pass", control: "node-fail" }));
    expect(exit).toBe(0);
    expect(env.errors).toEqual([]);
    expect(env.actions).toEqual([]);
  });

  it.each([[], ["--"]])("passes Node reporter options before the file and option terminator (%j)", async (...tail: string[]) => {
    await writeUserConfig(s, { "node-test": ["node", "--test", ...tail] });
    const { obligation } = await seedDecision(s, { runner: "node-test", file: "test/pass.test.mjs", args: ["--test-reporter=tap"] });
    const { exit } = await run(s, ["attest", obligation.id], fakeRunner({ main: "node-pass", control: "node-fail" }, calls));
    expect(exit).toBe(0);
    expect(calls.map((call) => call.args)).toEqual(Array.from({ length: 2 }, () => ["--test", "--test-reporter=tap", ...tail, obligation.test.file]));
  });

  it("a negative control that also passes gives weak", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-pass" }));
    expect(exit).toBe(0);
    expect(env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "weak", last_run: { negative_control: "passed_unexpectedly" } }, control_reason: "passed" });
  });

  it("without a negative control the pass is weak and nothing else runs", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s, { negativeControl: null });
    const { env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(calls).toHaveLength(1);
    expect(env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "weak", last_run: { negative_control: "not_run" } }, control_reason: "no_negative_control" });
  });

  it("a control that crashes or counts no test proves nothing", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const { env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-throw" }));
    expect(env.results[0]).toMatchObject({ obligation: { strength: "weak", last_run: { negative_control: "not_run" } }, control_reason: "zero_tests" });
  });

  it("zero tests is a failed run (vitest)", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-empty" }, calls));
    expect(exit).toBe(1);
    expect(calls).toHaveLength(1);
    expect(env.results[0]).toMatchObject({ obligation: { status: "failed", strength: "none", last_run: { tests_counted: 0 } }, reason: "zero_tests" });
  });

  it("zero tests is a failed run even when node reports the empty file as one passing test", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s, { runner: "node-test", file: "test/empty.test.mjs", testText: "// no tests\n" });
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "node-empty" }, calls));
    expect(calls[0]).toMatchObject({ file: "node", args: ["--test", "test/empty.test.mjs"] });
    expect(exit).toBe(1);
    expect(env.results[0]).toMatchObject({ obligation: { status: "failed", last_run: { exit_code: 0, tests_counted: 0 } }, reason: "zero_tests" });
  });

  it("failing tests fail the obligation and skip the control", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-fail" }, calls));
    expect(exit).toBe(1);
    expect(calls).toHaveLength(1);
    expect(env.results[0]).toMatchObject({ obligation: { status: "failed", strength: "none", last_run: { exit_code: 1, tests_counted: 2, negative_control: "not_run" } }, reason: "tests_failed", control_reason: "main_run_failed" });
  });

  it("a run killed at the timeout is failed, and the agent is asked to run it again", async () => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", killed: true }));
    expect(env.results[0]).toMatchObject({ obligation: { status: "failed", last_run: { exit_code: -1, tests_counted: 0 } }, reason: "killed" });
    // A pending Action turns exit 1 into 4.
    expect(exit).toBe(4);
    expect(env.actions).toEqual([expect.objectContaining({ kind: "run_obligation", actor: "agent", blocking: [decision.id], do: { argv: ["flareplan", "attest", obligation.id] } })]);
  });

  it("a run whose summary FlarePlan cannot read asks the user for a runner it can read", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const unreadable: ExecFn = async () => ({ stdout: "all good, 3 tests passed\n", stderr: "", code: 0, signal: null });
    const { exit, env } = await run(s, ["attest", obligation.id], unreadable);
    expect(env.results[0]).toMatchObject({ obligation: { status: "failed" }, reason: "summary_unreadable" });
    expect(exit).toBe(4);
    expect(env.state).toBe("blocked_on_human");
    expect(env.actions).toEqual([expect.objectContaining({ kind: "ask_user", actor: "user", blocking: [obligation.id], why: { template: "attest_summary_unreadable", params: { runner: "vitest" } } })]);
  });

  it("a run of more than the registered file asks for a path that matches one file", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const twoFiles: ExecFn = async (_file, args) => {
      await writeVitestReport(args, [
        { name: join(s.repo, obligation.test.file), statuses: ["passed", "passed"] },
        { name: join(s.repo, "test/other.test.ts"), statuses: ["passed"] },
      ]);
      return { stdout: "", stderr: "", code: 0, signal: null };
    };
    const { exit, env } = await run(s, ["attest", obligation.id], twoFiles);
    const [r] = env.results as { obligation: { status: string }; reason: string; decision: { id: string; revision: string } }[];
    expect(r).toMatchObject({ obligation: { status: "failed" }, reason: "test_files_mismatch" });
    expect(exit).toBe(4);
    // An update of the decision names the revision attest just wrote.
    expect(env.actions).toEqual([
      expect.objectContaining({ kind: "resolve_conflict", actor: "agent", why: { template: "attest_test_files_mismatch", params: { existing: r!.decision.id, expect_revision: r!.decision.revision } }, do: { argv: ["flareplan", "review", "<proposal.json>"] } }),
    ]);
  });

  it("a vitest run whose one file is not the registered one is a mismatch: vitest matches its argument as a substring", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const f = obligation.test.file;
    // A copy under test/ contains the registered path, so vitest runs it alone and reports "Test Files  1 passed (1)".
    const copy = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail", ran: `test/${f}` }, calls));
    expect(copy.env.results[0]).toMatchObject({ obligation: { status: "failed", strength: "none" }, reason: "test_files_mismatch" });
    expect(calls).toHaveLength(1);
    const out: ExecFn = async (_file, args) => {
      await writeVitestReport(args, [{ name: join(s.repo, f), statuses: ["passed", "passed"] }]);
      return vitestOutput(` RUN  v5.1.2 ${s.repo}`, ` ✓ ${f} > one winner 1ms\n ✓ ${f}:3 > two 0ms`);
    };
    expect((await run(s, ["attest", obligation.id], out)).env.results[0])
      .toMatchObject({ obligation: { status: "passed" }, reason: null });
  });

  it.each(["test.root", "--root"])("resolves a relative file reported under a different Vitest root (%s)", async (setting) => {
    await writeUserConfig(s, setting === "--root" ? { vitest: ["pnpm", "exec", "vitest", "run", "--root", "test"] } : undefined);
    const file = "flareplan-tests/x.test.ts";
    const { obligation: registered } = await seedDecision(s, { file, testText: 'import { expect, it } from "vitest";\nit("registered", () => expect(1).toBe(2));\n' });
    const { obligation: nested } = await seedDecision(s, { key: "nested", file: `test/${file}` });
    // Vitest 5.1.2 with CI=1 and NO_COLOR=1 prints the same path under either root setting.
    const copy = vitestOutput(` RUN  v5.1.2 ${s.repo}/test`, " ✓ flareplan-tests/x.test.ts (1 test) 1ms");
    const exec: ExecFn = async (_file, args) => {
      await writeVitestReport(args, [{ name: join(s.repo, "test", file), statuses: ["passed"] }]);
      return copy;
    };
    const rejected = await run(s, ["attest", registered.id], exec);
    expect(rejected.env.results[0]).toMatchObject({
      reason: "test_files_mismatch",
      obligation: { status: "failed", strength: "none", last_run: { tests_counted: 0, negative_control: "not_run" } },
    });
    const accepted = await run(s, ["attest", nested.id], exec);
    expect(accepted.env.results[0]).toMatchObject({
      reason: null,
      obligation: { status: "passed", last_run: { tests_counted: 1 } },
    });
  });

  it.each([
    { file: "flareplan-tests/x.test.ts", line: " ✓ |api| flareplan-tests/x.test.ts (1 test) 2ms" },
    { file: "packages/api/flareplan-tests/x.test.ts", line: " ✓ |api| flareplan-tests/x.test.ts (1 test) 2ms" },
    { file: "packages/api/flareplan-tests/x.test.ts", line: " ✓ |api| flareplan-tests/x.test.ts:1 > example 1ms" },
    { file: "flareplan-tests/x.test.ts", line: " ✓ |team|api| flareplan-tests/x.test.ts (1 test) 2ms" },
  ])("leaves $file open when Vitest prints a project-relative path ($line)", async ({ file, line }) => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s, { file });
    // Vitest 5.1.2, test.projects: ["packages/*"] (or an inline project for the custom name).
    // The banner is identical whether the registered file is at the repo root or inside packages/api.
    const exec: ExecFn = async () => vitestOutput(` RUN  v5.1.2 ${s.repo}`, line);
    const { exit, env, raw } = await run(s, ["attest", obligation.id], exec);
    expect(exit).toBe(4);
    expect(env.state).toBe("blocked_on_human");
    expect(env.summary).toContain("the file Vitest ran could not be identified");
    expect(env.results[0]).toMatchObject({ reason: "vitest_project_root_unknown", control_reason: "main_run_inconclusive" });
    expect((await readDecision(s, decision.id)).obligations[0]).toMatchObject({
      status: "open", strength: "none", last_run: { exit_code: 0, tests_counted: 0, negative_control: "not_run" },
    });
    expect(env.actions).toEqual([expect.objectContaining({
      actor: "user", kind: "ask_user", blocking: [obligation.id],
      why: { template: "attest_vitest_project_root_unknown", params: {} },
      do: { argv: ["flareplan", "attest", obligation.id] },
      done_when: expect.stringContaining("built-in JSON reporter"),
    })]);
    expect(raw).not.toContain(s.repo);
    expect(raw).not.toContain(line.match(/\|.*\|/)![0]);
  });

  it.each(["missing banner", "relative root", "missing file line", "banner after file"])("leaves the run open with %s", async (missing) => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const header = ` RUN  v5.1.2 ${s.repo}`;
    const line = ` ✓ ${obligation.test.file} (1 test) 1ms`;
    const fixtures: Record<string, [string, string]> = {
      "missing banner": ["", line],
      "relative root": [" RUN  v5.1.2 .", line],
      "missing file line": [header, ""],
      "banner after file": ["", `${line}\n${header}`],
    };
    const exec: ExecFn = async () => vitestOutput(...fixtures[missing]!);
    const { exit, env } = await run(s, ["attest", obligation.id], exec);
    expect(exit).toBe(4);
    expect(env.results[0]).toMatchObject({
      reason: "test_file_unidentified",
      obligation: { status: "open", strength: "none", last_run: { tests_counted: 0 } },
    });
    expect(env.actions).toEqual([expect.objectContaining({
      actor: "user",
      why: { template: "attest_test_file_unidentified", params: {} },
      done_when: expect.stringContaining("built-in JSON reporter"),
    })]);
  });

  it("cannot use a different file under the negative control's Vitest root", async () => {
    await writeUserConfig(s);
    const file = "flareplan-tests/x.test.ts";
    const { obligation } = await seedDecision(s, { file });
    const exec: ExecFn = async (_file, args, opts) => {
      const control = opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1";
      const root = control ? join(s.repo, "test") : s.repo;
      await writeVitestReport(args, [{ name: join(root, file), statuses: [control ? "failed" : "passed"] }]);
      return vitestOutput(` RUN  v5.1.2 ${root}`, "", control);
    };
    const { env } = await run(s, ["attest", obligation.id], exec);
    expect(env.results[0]).toMatchObject({
      reason: null, control_reason: "test_files_mismatch",
      obligation: { status: "passed", strength: "weak", last_run: { tests_counted: 1, negative_control: "not_run" } },
    });
  });

  it("offers the runner fix when only the negative control's file is unidentified", async () => {
    await writeUserConfig(s);
    const file = "flareplan-tests/x.test.ts";
    const { obligation } = await seedDecision(s, { file });
    const exec: ExecFn = async (_file, args, opts) => {
      if (opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1") {
        return vitestOutput(` RUN  v5.1.2 ${s.repo}`, " ❯ |api| flareplan-tests/x.test.ts (1 test | 1 failed) 2ms", true);
      }
      await writeVitestReport(args, [{ name: join(s.repo, file), statuses: ["passed"] }]);
      return vitestOutput(` RUN  v5.1.2 ${s.repo}`, " ✓ flareplan-tests/x.test.ts (1 test) 1ms");
    };
    const { exit, env } = await run(s, ["attest", obligation.id], exec);
    expect(env.results[0]).toMatchObject({
      reason: null, control_reason: "vitest_project_root_unknown",
      obligation: { status: "passed", strength: "weak", last_run: { tests_counted: 1, negative_control: "not_run" } },
    });
    expect(exit).toBe(4);
    expect(env.actions).toEqual([expect.objectContaining({
      actor: "user",
      why: { template: "attest_vitest_project_root_unknown", params: {} },
    })]);
  });

  it("reads the summary of the runner configured, never a block of the other format printed after it", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const runner = fakeRunner({ main: "vitest-pass", control: "vitest-fail" });
    // A vitest test's detached child can print node's summary format after vitest's own.
    const late: ExecFn = async (file, args, opts) => {
      const r = await runner(file, args, opts);
      return { ...r, stdout: `${r.stdout}\nℹ tests 3\nℹ suites 0\nℹ pass 3\nℹ fail 0\nℹ cancelled 0\n` };
    };
    const { env } = await run(s, ["attest", obligation.id], late);
    expect(env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "strong", last_run: { tests_counted: 2, negative_control: "failed_as_expected" } } });
  });

  it("rejects echo-style args, eval flags and pipes, and runs nothing", async () => {
    await writeUserConfig(s);
    const cases = [["-e", "console.log('ok')"], ["--eval=process.exit(0)"], ["|", "echo", "ok"], ["x.test.ts|echo ok"]];
    for (const [i, args] of cases.entries()) {
      const { obligation } = await seedDecision(s, { args, key: `echo-${i}` });
      const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED" });
    }
    // A runner configured as a shell is refused as well.
    await writeUserConfig(s, { vitest: ["sh", "-c"] });
    const { obligation } = await seedDecision(s, { key: "shell-runner" });
    expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls))).env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", got: "-c" });
    expect(calls).toHaveLength(0);
  });

  it("only runners from config.json run; without it, the user is asked", async () => {
    const { obligation } = await seedDecision(s, { runner: "sh" });
    const none = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(none.exit).toBe(2);
    expect(none.env.state).toBe("blocked_on_human");
    expect(none.env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", got: "sh", fix: { kind: "ask_user", actor: "user", do: { argv: ["flareplan", "attest", obligation.id] } } });

    await writeUserConfig(s);
    const listed = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(listed.env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", allowed: ["vitest", "node-test"] });
    expect(calls).toHaveLength(0);
  });

  it("refuses a remote binding unless --allow-remote names it, and lists the resource as untrusted text", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace('"id": "0000000000000000000000000000000a" }', '"id": "0000000000000000000000000000000a", "remote": true }'));
    const { obligation } = await seedDecision(s);
    const refused = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(refused.exit).toBe(2);
    expect(refused.env.errors).toHaveLength(1);
    expect(refused.env.errors[0]).toMatchObject({
      code: "E_REMOTE_BINDING",
      got: "BOOKINGS",
      path: "wrangler.jsonc#kv_namespaces",
      fix: { actor: "user", do: { argv: ["flareplan", "attest", obligation.id, "--allow-remote", TOKEN] } },
    });
    expect(refused.env.untrusted).toEqual([{ source: "config wrangler.jsonc", provenance: "observed", text: "kv BOOKINGS (default): 0000000000000000000000000000000a" }]);
    expect(calls).toHaveLength(0);

    const allowed = await run(s, ["attest", obligation.id, "--allow-remote", "BOOKINGS"], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls));
    expect(allowed.exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("a level-2 or level-3 obligation runs only when --allow-remote names it, and the run records what was allowed", async () => {
    await writeUserConfig(s);
    // No binding is remote here: an integration test can still reach Cloudflare through cf, wrangler or fetch.
    for (const level of [2, 3] as const) {
      const { obligation } = await seedDecision(s, { key: `level-${level}`, obligation: { level } });
      const refused = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(refused.exit).toBe(2);
      expect(refused.env.errors).toEqual([
        expect.objectContaining({ code: "E_REMOTE_BINDING", got: obligation.id, fix: expect.objectContaining({ actor: "user", do: { argv: ["flareplan", "attest", obligation.id, "--allow-remote", TOKEN] } }) }),
      ]);
      // FlarePlan wrote that text itself: nothing from the repository to mark as untrusted.
      expect(refused.env.untrusted).toEqual([]);
      expect(calls).toHaveLength(0);
      const allowed = await run(s, ["attest", obligation.id, "--allow-remote", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
      expect(allowed.exit).toBe(0);
      expect(allowed.env.results[0]).toMatchObject({ obligation: { last_run: { remote_allowed: [obligation.id] } } });
      expect(allowed.env.summary).toContain(`allowed by --allow-remote (reached: ${obligation.id})`);
    }
    // Level 1 needs no permission, and its run says none was given.
    const { obligation } = await seedDecision(s, { key: "level-1" });
    const ran = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    expect(ran.exit).toBe(0);
    expect(ran.env.results[0]).toMatchObject({ obligation: { last_run: { remote_allowed: [] } } });
  });

  it("a level-2 obligation with a remote binding gets one Action covering both", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace('"id": "0000000000000000000000000000000a" }', '"id": "0000000000000000000000000000000a", "remote": true }'));
    const { obligation } = await seedDecision(s, { obligation: { level: 2 } });
    const refused = await run(s, ["attest", obligation.id, "--allow-remote", "BOOKINGS"], fakeRunner({ main: "vitest-pass" }, calls));
    expect(refused.exit).toBe(2);
    expect(refused.env.errors).toEqual([expect.objectContaining({ got: obligation.id, fix: expect.objectContaining({ do: { argv: ["flareplan", "attest", obligation.id, "--allow-remote", TOKEN] } }) })]);
    expect(calls).toHaveLength(0);
    const allowed = await run(s, ["attest", obligation.id, "--allow-remote", `BOOKINGS,${obligation.id}`], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    expect(allowed.exit).toBe(0);
    expect(allowed.env.results[0]).toMatchObject({ obligation: { last_run: { remote_allowed: ["BOOKINGS", obligation.id] } } });
  });

  it("a service binding may be remote: refused unless --allow-remote names it", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    const original = await readFile(config, "utf8");
    const kinds = [
      { entry: (r: string) => `"services": [{ "binding": "AUTH", "service": "example-auth"${r} }],`, name: "AUTH", path: "wrangler.jsonc#services", text: "service AUTH (default): example-auth" },
    ];
    for (const [i, k] of kinds.entries()) {
      // The normalized config does not keep `remote` for a service binding, so a config that says remote: true and one
      // that says nothing read the same: neither is "not remote".
      for (const [j, remote] of ["", ', "remote": true'].entries()) {
        await writeFile(config, original.replace('"vars": {', `${k.entry(remote)}\n  "vars": {`));
        const { obligation } = await seedDecision(s, { key: `remote-${i}-${j}` });
        const refused = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
        expect(refused.exit).toBe(2);
        expect(refused.env.errors).toEqual([
          expect.objectContaining({ code: "E_REMOTE_BINDING", got: k.name, path: k.path, fix: expect.objectContaining({ actor: "user", do: { argv: ["flareplan", "attest", obligation.id, "--allow-remote", TOKEN] } }) }),
        ]);
        expect(refused.env.untrusted).toEqual([{ source: "config wrangler.jsonc", provenance: "observed", text: k.text }]);
        expect(calls).toHaveLength(0);
        const allowed = await run(s, ["attest", obligation.id, "--allow-remote", k.name], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
        expect(allowed.exit).toBe(0);
      }
    }
  });

  it("a queue producer stays local even with remote: true, so it alone does not block attest", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    const original = await readFile(config, "utf8");
    for (const [j, remote] of ["", ', "remote": true'].entries()) {
      const entry = `"queues": { "producers": [{ "binding": "JOBS", "queue": "example-jobs"${remote} }] },`;
      await writeFile(config, original.replace('"vars": {', `${entry}\n  "vars": {`));
      const { obligation } = await seedDecision(s, { key: `producer-${j}` });
      const ran = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
      expect(ran.env.errors.filter((e: { code: string }) => e.code === "E_REMOTE_BINDING")).toEqual([]);
    }
  });

  it("Workers AI, Media Transformations and K2 reach Cloudflare when `remote` is left out: refused unless --allow-remote names them", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    const original = await readFile(config, "utf8");
    // Cloudflare's local-development docs: AI and Media connect remotely by default. The vendored schema: K2 always
    // uses the real stream. The normalized config reads `remote: false` for all three.
    const kinds = [
      { entry: '"ai": { "binding": "AI" },', name: "AI", path: "wrangler.jsonc#ai" },
      { entry: '"media": { "binding": "MEDIA" },', name: "MEDIA", path: "wrangler.jsonc#media" },
      { entry: '"k2": [{ "binding": "EVENTS", "stream": "example-events" }],', name: "EVENTS", path: "wrangler.jsonc#k2" },
    ];
    for (const [i, k] of kinds.entries()) {
      await writeFile(config, original.replace('"vars": {', `${k.entry}\n  "vars": {`));
      const { obligation } = await seedDecision(s, { key: `remote-default-${i}` });
      const refused = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(refused.exit).toBe(2);
      expect(refused.env.errors).toEqual([
        expect.objectContaining({ code: "E_REMOTE_BINDING", got: k.name, path: k.path, fix: expect.objectContaining({ actor: "user", do: { argv: ["flareplan", "attest", obligation.id, "--allow-remote", TOKEN] } }) }),
        // The model keeps no resource of an `other` kind, so the line never shows the whole target (decision 20).
        expect.objectContaining({ code: "E_REMOTE_BINDING", got: "not_shown_in_full", path: k.path }),
      ]);
      expect(calls).toHaveLength(0);
      expect((await run(s, ["attest", obligation.id, "--allow-remote", k.name], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }))).exit).toBe(0);
    }
  });

  it("a binding that is remote only in a named environment is refused too", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    const production = '"env": { "production": { "kv_namespaces": [{ "binding": "BOOKINGS", "id": "0000000000000000000000000000000b", "remote": true }] } },';
    await writeFile(config, (await readFile(config, "utf8")).replace('"vars": {', `${production}\n  "vars": {`));
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(exit).toBe(2);
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_REMOTE_BINDING", got: "BOOKINGS", path: "wrangler.jsonc#env.production.kv_namespaces" })]);
    expect(env.untrusted).toEqual([{ source: "config wrangler.jsonc", provenance: "observed", text: "kv BOOKINGS (production): 0000000000000000000000000000000b" }]);
    expect(calls).toHaveLength(0);
  });

  it("a key the vendored Wrangler schema does not know may declare a remote binding: refused unless --allow-remote names the key", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    const original = await readFile(config, "utf8");
    // A newer Wrangler's binding kind, set remote; FlarePlan keeps only the key's name.
    const future = '"example_future_bindings": [{ "binding": "FUTURE", "remote": true }],';
    for (const [i, [entry, path]] of [
      [future, "example_future_bindings"],
      [`"env": { "staging": { ${future} } },`, "env.staging.example_future_bindings"],
    ].entries()) {
      await writeFile(config, original.replace('"vars": {', `${entry}\n  "vars": {`));
      const { obligation } = await seedDecision(s, { key: `unknown-key-${i}` });
      const refused = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(refused.exit).toBe(2);
      expect(refused.env.errors).toEqual([
        expect.objectContaining({
          code: "E_REMOTE_BINDING",
          got: i === 0 ? "example_future_bindings" : "<binding>",
          path: `wrangler.jsonc#${path}`,
          fix: expect.objectContaining({ actor: "user", do: { argv: ["flareplan", "attest", obligation.id, "--allow-remote", TOKEN] } }),
        }),
        // The model keeps only the key's path, never what it declares (decision 20).
        expect.objectContaining({ code: "E_REMOTE_BINDING", got: "not_shown_in_full", path: `wrangler.jsonc#${path}` }),
      ]);
      expect(calls).toHaveLength(0);
      expect((await run(s, ["attest", obligation.id, "--allow-remote", path!], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }))).exit).toBe(0);
    }
  });

  it("the Action's token covers every binding the run needs, so following it never drops one allowed before", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    const original = await readFile(config, "utf8");
    await writeFile(config, original.replace('"id": "0000000000000000000000000000000a" }', '"id": "0000000000000000000000000000000a", "remote": true }').replace('"vars": {', '"ai": { "binding": "AI" },\n  "vars": {'));
    const { obligation } = await seedDecision(s);
    const partly = await run(s, ["attest", obligation.id, "--allow-remote", "BOOKINGS"], fakeRunner({ main: "vitest-pass" }, calls));
    expect(partly.env.errors).toEqual([
      expect.objectContaining({ code: "E_REMOTE_BINDING", got: "AI" }),
      expect.objectContaining({ code: "E_REMOTE_BINDING", got: "not_shown_in_full", path: "wrangler.jsonc#ai" }),
    ]);
    const argv = partly.env.errors[0]!.fix!.do.argv;
    expect(argv).toEqual(["flareplan", "attest", obligation.id, "--allow-remote", TOKEN]);
    expect((await run(s, argv.slice(1), fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls))).exit).toBe(0);
  });

  it("a Durable Object binding cannot be remote in Wrangler's schema, so it needs no --allow-remote", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace('"vars": {', '"durable_objects": { "bindings": [{ "name": "COORD", "class_name": "Coordinator" }] },\n  "vars": {'));
    const { obligation } = await seedDecision(s);
    expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls))).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("only options may follow the test file, so no unregistered test file adds to the count", async () => {
    await writeUserConfig(s);
    // node --test runs every word after the file as another test file (`node --test a.test.mjs b.test.mjs` counts
    // both); vitest reads each as another filter. Option values must come after `=`, since a separate value cannot be
    // told apart from a file.
    const cases = [
      { runner: "node-test", file: "test/a.test.mjs", args: ["test/b.test.mjs"] },
      { runner: "node-test", file: "test/a.test.mjs", args: ["--test-reporter=spec", "b.test.mjs"] },
      { runner: "vitest", args: ["--reporter", "dot"] },
      { runner: "vitest", args: ["--", "x.test.ts"] },
      { runner: "vitest", args: ["-"] },
    ];
    for (const [i, c] of cases.entries()) {
      const { obligation } = await seedDecision(s, { ...c, key: `args-${i}` });
      const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", path: "test.args" });
    }
    expect(calls).toHaveLength(0);
    const { obligation } = await seedDecision(s, { args: ["--reporter=tree", "--no-file-parallelism"], key: "args-ok" });
    expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls))).exit).toBe(0);
    expect(calls[0]!.args.slice(-4, -2)).toEqual(["--reporter=tree", "--no-file-parallelism"]);
  });

  it("only options that leave the registered run as it is may follow the file", async () => {
    await writeUserConfig(s);
    const refused = [
      // Another root, directory, config or project runs other files under the same "Test Files 1".
      "--root=other",
      "-r",
      "--dir=other",
      "--config=other.config.ts",
      "--project=other",
      // Rewrites snapshot files in the repository.
      "-u",
      "--update",
      // Loads a module that can print the summary FlarePlan reads.
      "--reporter=./fake-summary.mjs",
      "--reporter=example-reporter",
      "--test-reporter=./fake-summary.mjs",
      "--setupFiles=./setup.ts",
      "--import=./setup.mjs",
      // A built-in reporter whose output carries no summary FlarePlan reads, or that writes files.
      "--reporter=json",
      "--reporter=blob",
      // Prints no file path, so whether the registered file ran cannot be read.
      "--reporter=dot",
      // Retries or filters change what a pass means.
      "--retry=3",
      "--testNamePattern=winner",
      "--remote=true",
    ];
    for (const [i, a] of refused.entries()) {
      const { obligation } = await seedDecision(s, { args: [a], key: `arg-${i}` });
      const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(exit, a).toBe(2);
      expect(env.errors[0], a).toMatchObject({ code: "E_NOT_ALLOWED", path: "test.args" });
    }
    expect(calls).toHaveLength(0);
    for (const [i, args] of [["--reporter=verbose"], ["--reporter=tree"]].entries()) {
      const { obligation } = await seedDecision(s, { args, key: `arg-ok-${i}` });
      expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls))).exit).toBe(0);
    }
    const { obligation } = await seedDecision(s, { runner: "node-test", file: "test/pass.test.mjs", testText: "// two passing tests\n", args: ["--test-reporter=spec"], key: "arg-ok-node" });
    expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "node-pass", control: "node-fail" }, calls))).exit).toBe(0);
  });

  it("--remote in the args reaches every binding, so each must be allowed", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s, { args: ["--remote"] });
    const { env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(env.errors.map((e) => [e.code, e.got])).toEqual([["E_REMOTE_BINDING", "BOOKINGS"]]);
    expect(calls).toHaveLength(0);
  });

  it("a config FlarePlan cannot pick is not 'no remote bindings'", async () => {
    await writeUserConfig(s);
    // Two configs and no `config:` in flareplan.yaml: none is read.
    await writeFile(join(s.repo, "wrangler.toml"), 'name = "example-other"\n');
    const settings = join(s.repo, ".flareplan/flareplan.yaml");
    await writeFile(settings, (await readFile(settings, "utf8")).replace("config: wrangler.jsonc\n", ""));
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_REMOTE_BINDING", got: "config_unresolved", fix: { kind: "ask_user", actor: "user" } });
    expect(calls).toHaveLength(0);
  });

  it("a computed part refuses only when it can hide a binding, and the Action names the keys to make literal", async () => {
    await writeUserConfig(s);
    const ts = (id: string, retries: string) =>
      `const ID = "0000000000000000000000000000000a";\nexport default {\n  name: "booking-api",\n  main: "src/index.ts",\n  compatibility_date: "2026-11-01",\n  kv_namespaces: [{ binding: "BOOKINGS", id: ${id} }],\n  vars: { RETRIES: ${retries} },\n};\n`;
    await writeFile(join(s.repo, "cloudflare.config.ts"), ts('"0000000000000000000000000000000a"', "String(3)"));
    const settings = join(s.repo, ".flareplan/flareplan.yaml");
    await writeFile(settings, (await readFile(settings, "utf8")).replace("config: wrangler.jsonc", "config: cloudflare.config.ts"));
    const { obligation } = await seedDecision(s);
    // A computed var holds no binding that reaches a real resource: every binding is still known.
    expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls))).exit).toBe(0);
    expect(calls).toHaveLength(2);

    await writeFile(join(s.repo, "cloudflare.config.ts"), ts("ID", "3"));
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({
      code: "E_REMOTE_BINDING",
      path: "cloudflare.config.ts#kv_namespaces",
      got: "config_unresolved",
      fix: { kind: "ask_user", actor: "user", why: { template: "attest_config_dynamic", params: { keys: "kv_namespaces" } }, do: { argv: ["flareplan", "attest", obligation.id] } },
    });
    expect(calls).toHaveLength(2);
  });

  it("an entry with no binding name hides nothing: assets with only a directory never refuses", async () => {
    await writeUserConfig(s);
    // `assets.binding` is optional in Wrangler's schema; the normalizer lists such an entry as unresolved.
    const config = join(s.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace('"vars": {', '"assets": { "directory": "./public" },\n  "vars": {'));
    const { obligation } = await seedDecision(s);
    expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls))).exit).toBe(0);
    // ...also next to a computed part that hides no binding.
    await writeFile(
      join(s.repo, "cloudflare.config.ts"),
      'export default {\n  name: "booking-api",\n  main: "src/index.ts",\n  kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],\n  assets: { directory: "./public" },\n  vars: { RETRIES: String(3) },\n};\n',
    );
    const settings = join(s.repo, ".flareplan/flareplan.yaml");
    await writeFile(settings, (await readFile(settings, "utf8")).replace("config: wrangler.jsonc", "config: cloudflare.config.ts"));
    expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls))).exit).toBe(0);
    expect(calls).toHaveLength(4);
  });

  it("a test file changed since it was registered must be registered again", async () => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s);
    await writeFile(join(s.repo, obligation.test.file), 'import { it } from "vitest";\nit("always passes", () => {});\n');
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(exit).toBe(3);
    expect(env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", path: obligation.test.file, expected: obligation.test.file_digest, fix: { kind: "resolve_conflict", why: { params: { existing: decision.id, expect_revision: decision.revision } }, do: { argv: ["flareplan", "review", "<proposal.json>"] } } });
    expect(calls).toHaveLength(0);
  });

  it("names why the registered test cannot be read: a second name is refused as a hard link", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    await link(join(s.repo, obligation.test.file), join(s.repo, "second-name.ts"));
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", path: obligation.test.file, got: "hard_link" });
    expect(calls).toHaveLength(0);
  });

  it("a test file rewritten while it ran (an inline snapshot, an edit) records nothing for the registered digest", async () => {
    await writeUserConfig(s);
    const root = await s.root();
    for (const during of ["main", "control"] as const) {
      const { decision, obligation } = await seedDecision(s, { key: `rewritten-${during}` });
      const runner = fakeRunner({ main: "vitest-pass", control: "vitest-fail" });
      // vitest outside CI fills an empty toMatchInlineSnapshot() into the test file itself.
      const rewriting: ExecFn = async (file, args, opts) => {
        if ((opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1") === (during === "control")) await writeFile(join(s.repo, obligation.test.file), 'it("x", () => expect(1).toMatchInlineSnapshot(`1`));\n');
        return runner(file, args, opts);
      };
      const { env } = await run(s, ["attest", obligation.id], rewriting);
      expect(env.errors[0], during).toMatchObject({ code: "E_REVISION_CONFLICT", path: obligation.test.file, expected: obligation.test.file_digest });
      expect((await readDecision(s, decision.id)).obligations[0], during).toMatchObject({ status: "open", last_run: null });
    }
    await expect(readdir(join(root.privateDir, "attest"))).rejects.toThrow();
  });

  // Whether vitest writes snapshots, as each version's dist decides it from the env the run gets (isCI: std-env's, CI
  // set and not empty). Before 4.1 every UPDATE_SNAPSHOT value, "none" included, means "all"; 4.1 reads "none" as none.
  const SNAPSHOT_RULES = {
    "3.2.4": (u: string | undefined, ci: boolean) => (ci && !u ? "none" : u ? "all" : "new"),
    "5.1.2": (u: string | undefined, ci: boolean) => (u === "all" || u === "new" || u === "none" ? u : ci && !u ? "none" : u ? "all" : "new"),
  };

  it("the runner may not write snapshots, whatever its vitest version, so a run never passes on a value it wrote itself", async () => {
    await writeUserConfig(s);
    const pass = fakeRunner({ main: "vitest-pass" });
    const fail = fakeRunner({ main: "vitest-fail" });
    for (const [version, rule] of Object.entries(SNAPSHOT_RULES)) {
      for (const [i, committed] of [true, false].entries()) {
        const { decision, obligation } = await seedDecision(s, { key: `snapshot-${version.replaceAll(".", "-")}-${i}`, file: `flareplan-tests/snap-${version}-${i}.test.ts` });
        const snap = join(s.repo, "flareplan-tests/__snapshots__", `snap-${version}-${i}.test.ts.snap`);
        await mkdir(dirname(snap), { recursive: true });
        if (committed) await writeFile(snap, 'exports[`one winner 1`] = `"right"`;\n');
        const was = committed ? await readFile(snap, "utf8") : null;
        // The control's implementation gives another value than the committed snapshot; a missing one fails every run.
        const vitest: ExecFn = async (file, args, opts) => {
          const mode = rule(opts.env?.UPDATE_SNAPSHOT, Boolean(opts.env?.CI));
          const mismatch = committed ? opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1" : true;
          if (!mismatch) return pass(file, args, opts);
          if (mode === "none" || (committed && mode === "new")) return fail(file, args, opts);
          await writeFile(snap, 'exports[`one winner 1`] = `"what this run got"`;\n');
          return pass(file, args, opts);
        };
        const { env } = await run(s, ["attest", obligation.id], vitest);
        const label = `vitest ${version}, ${committed ? "committed" : "missing"} snapshot`;
        const stored = (await readDecision(s, decision.id)).obligations[0];
        if (committed) expect(stored, label).toMatchObject({ status: "passed", strength: "strong", last_run: { negative_control: "failed_as_expected" } });
        else expect(env.results[0], label).toMatchObject({ obligation: { status: "failed" }, reason: "tests_failed" });
        expect(await readFile(snap, "utf8").catch(() => null), label).toBe(was);
      }
    }
  });

  it("a negative control may not set credentials or runner settings", async () => {
    await writeUserConfig(s);
    const envs: Record<string, string>[] = [{ CLOUDFLARE_API_TOKEN: "x" }, { PATH: "/tmp/fake-bin" }, { NODE_OPTIONS: "--require ./fail.js" }, { UPDATE_SNAPSHOT: "new" }, { CI: "" }];
    for (const [i, env] of envs.entries()) {
      const { obligation } = await seedDecision(s, { negativeControl: { env, expect: "fail" }, key: `control-${i}` });
      const res = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(res.env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", path: "negative_control.env" });
    }
    expect(calls).toHaveLength(0);
  });

  it("says, when a record lists the negative-control variable, that attest sets it itself", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s, { negativeControl: { env: { FLAREPLAN_NEGATIVE_CONTROL: "1" }, expect: "fail" }, key: "control-own-var" });
    const res = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(res.env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", path: "negative_control.env", got: "FLAREPLAN_NEGATIVE_CONTROL" });
    expect(res.env.errors[0]!.expected).toContain("attest sets FLAREPLAN_NEGATIVE_CONTROL=1 itself on the negative-control run");
    expect(calls).toHaveLength(0);
  });

  it("never reads or runs a secrets file a record names as its test", async () => {
    await writeUserConfig(s);
    // macOS opens `.DEV.VARS` and `.dev.varſ` (long s) as `.dev.vars`, and safePath opens `.dev.vars/.` as `.dev.vars`.
    for (const [i, file] of [".dev.vars", "config/.env.test.ts", ".DEV.VARS", "config/.ENV.test.ts", ".dev.vars/.", ".dev.varſ"].entries()) {
      const { obligation } = await seedDecision(s, { file, testText: "API_TOKEN=FLAREPLAN_CANARY_TOKEN_0001\n", key: `secrets-${i}` });
      const { exit, env, raw } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", path: "test.file", got: "secrets_file" });
      // Refused before the file is opened, so not even its digest is printed.
      expect(raw).not.toContain("sha256:");
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses a recorded test path with glob characters: node --test reads it as a glob and runs another file", async () => {
    await writeUserConfig(s);
    // `node --test 'flareplan-tests/x[1].test.mjs'` runs flareplan-tests/x1.test.mjs beside it, never the registered file.
    await mkdir(join(s.repo, "flareplan-tests"), { recursive: true });
    await writeFile(join(s.repo, "flareplan-tests/x1.test.mjs"), 'import { test } from "node:test";\ntest("another test", () => {});\n');
    const failing = 'import { test } from "node:test";\nimport assert from "node:assert";\ntest("registered", () => assert.strictEqual(1, 2));\n';
    for (const [i, file] of ["flareplan-tests/x[1].test.mjs", "flareplan-tests/x?.test.mjs", "flareplan-tests/x*.test.mjs", "flareplan-tests/x{1,2}.test.mjs", "flareplan-tests/@(x1).test.mjs", "flareplan-tests/x\\1.test.mjs"].entries()) {
      const { obligation } = await seedDecision(s, { runner: "node-test", file, testText: failing, key: `glob-${i}` });
      const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "node-pass", control: "node-fail" }, calls));
      expect(exit, file).toBe(2);
      expect(env.errors[0], file).toMatchObject({ code: "E_NOT_ALLOWED", path: "test.file" });
    }
    expect(calls).toHaveLength(0);
  });

  it("leaves a person's waiver alone", async () => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s, { obligation: { status: "waived" } });
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(exit).toBe(2);
    // Only the user can change a person's call; explain shows the waiver and its reason.
    expect(env.errors[0]).toMatchObject({
      code: "E_NOT_ALLOWED",
      got: "waived",
      fix: { kind: "ask_user", actor: "user", blocking: [obligation.id], why: { template: "attest_obligation_waived" }, do: { argv: ["flareplan", "explain", decision.id] } },
    });
    expect(calls).toHaveLength(0);
    expect((await readDecision(s, decision.id)).revision).toBe(decision.revision);
  });

  it("a decision rewritten while the test ran is a revision conflict, and this machine still records the run", async () => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s);
    const root = await s.root();
    let rewritten: Decision | undefined;
    const pass = fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls);
    const racing: ExecFn = async (file, args, opts) => {
      // Another agent records a new revision of the decision while the test runs.
      if (!rewritten) {
        const ledger = await openLedger(root);
        const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = (await ledger.read("Decision", decision.id))!;
        rewritten = await ledger.write("Decision", { ...content, context: "Rewritten while the test ran." }, { expectRevision: revision, actor: "agent", now: NOW });
      }
      return pass(file, args, opts);
    };
    const { exit, env } = await run(s, ["attest", obligation.id], racing);
    expect(exit).toBe(3);
    expect(env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", expected: decision.revision, got: rewritten!.revision });
    expect(calls).toHaveLength(2);
    // The other write stands, untouched...
    expect(await readDecision(s, decision.id)).toMatchObject({ revision: rewritten!.revision, obligations: [{ status: "open", last_run: null }] });
    // ...and the fact that the test ran here is not lost.
    const local = await readdir(join(root.privateDir, "attest"));
    expect(local).toHaveLength(1);
    expect(JSON.parse(await readFile(join(root.privateDir, "attest", local[0]!), "utf8"))).toMatchObject({ obligation: obligation.id, decision: decision.id, status: "passed", strength: "strong" });
  });

  it("an unknown obligation is not found, with near IDs", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const wrong = obligation.id.replace(/.$/, (c) => (c === "0" ? "1" : "0"));
    const { exit, env } = await run(s, ["attest", wrong]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_FOUND", did_you_mean: [obligation.id] });
  });

  it("calls buildCodeSnapshot once on an untampered obligation with a negative control", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const root = await s.root();
    const spy = vi.spyOn(snapshotMod, "buildCodeSnapshot");
    try {
      const outcome = await attest(root, obligation.id, {
        now: NOW,
        allowRemote: [],
        exec: fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls),
      });
      expect(outcome.obligation).toMatchObject({ status: "passed", strength: "strong" });
      expect(calls).toHaveLength(2);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["before-main", "during-main", "before-control", "during-control"] as const)(
    "refuses attestation on concurrent Wrangler config edit (%s) with remote token in fix.argv and writes no record",
    async (phase) => {
      await writeUserConfig(s);
      const cfgPath = join(s.repo, "wrangler.jsonc");
      const original = await readFile(cfgPath, "utf8");
      const withRemote = original.replace(
        '"id": "0000000000000000000000000000000a"',
        '"id": "0000000000000000000000000000000a", "remote": true',
      );
      await writeFile(cfgPath, withRemote);
      const { decision, obligation } = await seedDecision(s);
      // Obtain the current remote token from a refusal first.
      const refused = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
      expect(refused.exit).toBe(2);
      const allowArgv = refused.env.errors[0]?.fix?.do.argv as string[];
      const token = allowArgv[allowArgv.indexOf("--allow-remote") + 1]!;
      expect(token).toMatch(/^sha256:[0-9a-f]{64}$/);

      const edited = `${withRemote}\n// concurrent config edit\n`;
      const runner = fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls);
      const origSafePath = pathsMod.safePath;
      let reportDirs = 0;
      const safePathSpy = vi.spyOn(pathsMod, "safePath").mockImplementation(async (base, rel) => {
        if (rel === ".attest-report-") {
          reportDirs++;
          if ((phase === "before-main" && reportDirs === 1) || (phase === "before-control" && reportDirs === 2)) {
            await writeFile(cfgPath, edited);
          }
        }
        return origSafePath(base, rel);
      });
      const exec: ExecFn = async (file, args, opts) => {
        const isControl = opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1";
        if ((phase === "during-main" && !isControl) || (phase === "during-control" && isControl)) {
          await writeFile(cfgPath, edited);
        }
        return runner(file, args, opts);
      };
      try {
        const { exit, env } = await run(s, ["attest", obligation.id, "--allow-remote", token], exec);
        expect(exit).toBe(3);
        expect(env.errors[0]).toMatchObject({
          code: "E_REVISION_CONFLICT",
          path: "code",
          got: "changed_or_unreadable",
          fix: {
            kind: "run_obligation",
            why: { template: "attest_code_changed" },
            do: { argv: ["flareplan", "attest", obligation.id, "--allow-remote", token] },
          },
        });
        expect((await readDecision(s, decision.id)).revision).toBe(decision.revision);
        expect((await readDecision(s, decision.id)).obligations[0]).toMatchObject({ status: "open", last_run: null });
        if (phase === "before-main") expect(calls).toHaveLength(0);
        else if (phase === "during-main" || phase === "before-control") expect(calls).toHaveLength(1);
        else expect(calls).toHaveLength(2);
      } finally {
        safePathSpy.mockRestore();
      }
    },
  );

  it.each([
    { name: "new D1 migration .sql file", worker: "booking-d1", rel: "migrations/0001_init.sql", content: "CREATE TABLE slots (id TEXT PRIMARY KEY, booked_by TEXT UNIQUE);\n" },
    { name: "new config file", worker: "booking-kv", rel: "wrangler.toml", content: 'name = "second-worker"\nmain = "src/index.ts"\n' },
    { name: "new .dev.vars.example file", worker: "booking-kv", rel: ".dev.vars.example", content: "NEW_SECRET=placeholder\n" },
  ])("falls back to buildCodeSnapshot and fails when a $name is created in a probed directory during the run", async ({ worker, rel, content }) => {
    const ws = await sandbox(worker);
    try {
      await writeUserConfig(ws);
      const { decision, obligation } = await seedDecision(ws);
      const spy = vi.spyOn(snapshotMod, "buildCodeSnapshot");
      const runner = fakeRunner({ main: "vitest-pass", control: "vitest-fail" });
      const exec: ExecFn = async (file, args, opts) => {
        if (opts.env?.FLAREPLAN_NEGATIVE_CONTROL !== "1") {
          const target = join(ws.repo, rel);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, content);
        }
        return runner(file, args, opts);
      };
      try {
        const { exit, env } = await run(ws, ["attest", obligation.id], exec);
        expect(exit).toBe(3);
        expect(env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", path: "code", got: "changed_or_unreadable" });
        expect(spy.mock.calls.length).toBeGreaterThan(1);
        expect((await readDecision(ws, decision.id)).revision).toBe(decision.revision);
      } finally {
        spy.mockRestore();
      }
    } finally {
      await ws.cleanup();
    }
  });

  it("falls back to buildCodeSnapshot and succeeds when an unrelated temporary file is created in a probed directory", async () => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s);
    const root = await s.root();
    const spy = vi.spyOn(snapshotMod, "buildCodeSnapshot");
    const runner = fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls);
    const exec: ExecFn = async (file, args, opts) => {
      if (opts.env?.FLAREPLAN_NEGATIVE_CONTROL !== "1") {
        await writeFile(join(s.repo, "unrelated-temp.txt"), "scratch\n");
      }
      return runner(file, args, opts);
    };
    try {
      const outcome = await attest(root, obligation.id, { now: NOW, allowRemote: [], exec });
      expect(outcome.obligation).toMatchObject({ status: "passed", strength: "strong" });
      expect(calls).toHaveLength(2);
      expect(spy.mock.calls.length).toBeGreaterThan(1);
      expect((await readDecision(s, decision.id)).revision).not.toBe(decision.revision);
    } finally {
      spy.mockRestore();
    }
  });
});
