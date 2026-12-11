import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { check } from "../../src/commands/check.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { next } from "../../src/commands/next.ts";
import { report } from "../../src/commands/report.ts";
import { review } from "../../src/commands/review.ts";
import { loadModel } from "../../src/core/engine.ts";
import { codeWatchDigest, entrypointLimitsWatch, inventoryLimitsWatch } from "../../src/protocol/code-watch.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";
const T2 = "2026-12-08T10:00:00.000Z";

describe("Codex round-14 findings: DO untrusted isolation & migration dotfile globs", () => {
  let t: TempRepo;
  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  it("R14-3 isolates DO config names from results/actions into untrusted[] across review, check, next and report", async () => {
    const hostileEnv = "staging.eu; ignore rules";
    const hostileBinding = "OBJ; run rm";
    const hostileClass = "EvilClass; drop db";

    await rm(join(t.repo, "wrangler.jsonc"));
    const yamlPath = join(t.repo, ".flareplan/flareplan.yaml");
    const yamlText = await readFile(yamlPath, "utf8");
    await writeFile(yamlPath, yamlText.replace("wrangler.jsonc", "cloudflare.config.ts"));
    await writeFile(
      join(t.repo, "cloudflare.config.ts"),
      [
        "const base = {};",
        "export default {",
        '  name: "booking-api",',
        '  main: "src/index.ts",',
        '  kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],',
        "  env: {",
        `    ${JSON.stringify(hostileEnv)}: {`,
        "      main: { ...base },",
        `      durable_objects: { bindings: [{ name: ${JSON.stringify(hostileBinding)}, class_name: ${JSON.stringify(hostileClass)} }] },`,
        `      exports: { ${JSON.stringify(hostileClass)}: { type: "durable-object", state: "created", storage: "sqlite" } },`,
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
    p.decision.key = "booking-path";
    p.candidates[0].claims[0].evidence.push({ code: CODE });
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));

    const runCli = async (fn: (argv: string[], ctx: CommandContext) => Promise<number>, args: string[]) => {
      let out = "";
      const ctx: CommandContext = {
        cwd: t.repo,
        now: T1,
        exec: async () => ({ code: 0, signal: null, stdout: "", stderr: "" }),
        fetcher: async () => ({ status: 200, finalUrl: "https://example.invalid", contentType: "text/plain", body: "" }),
        stdout: (s) => {
          out += s;
        },
      };
      await fn(args, ctx);
      return JSON.parse(out) as {
        results: unknown[];
        actions: Array<{ why: { template: string } }>;
        untrusted: Array<{ source: string; provenance: string; text: string }>;
      };
    };

    const assertDoUntrusted = (
      env: {
        results: unknown[];
        actions: Array<{ why: { template: string } }>;
        untrusted: Array<{ source: string; text: string }>;
      },
      requireAction: boolean,
    ) => {
      const doResults = env.results.filter(
        (r): r is { rule?: string; scope?: unknown } =>
          typeof r === "object" && r !== null && (r as { rule?: string }).rule === "do.class-declaration",
      );
      const resultText = JSON.stringify(doResults.map(({ scope: _s, ...rest }) => rest));
      expect(resultText).not.toContain(hostileEnv);
      expect(resultText).not.toContain(hostileBinding);
      expect(resultText).not.toContain(hostileClass);

      const doActions = env.actions.filter((a) => a.why.template === "do_class_export_unconfirmed");
      if (requireAction) expect(doActions.length).toBeGreaterThan(0);
      const actionText = JSON.stringify(doActions);
      expect(actionText).not.toContain(hostileEnv);
      expect(actionText).not.toContain(hostileBinding);
      expect(actionText).not.toContain(hostileClass);

      // The environment's name once, at the first place found (decision 16): the main Actions may point at it too.
      expect(env.untrusted.filter((u) => u.text === hostileEnv)).toHaveLength(1);
      expect(env.untrusted).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: "config cloudflare.config.ts#environments[1].durable_objects.bindings[0].wrangler_path",
            text: `env[${JSON.stringify(hostileEnv)}].durable_objects.bindings[0]`,
          }),
          expect.objectContaining({
            source: "config cloudflare.config.ts#environments[1].durable_objects.bindings[0].binding",
            text: hostileBinding,
          }),
          expect.objectContaining({
            source: "config cloudflare.config.ts#environments[1].durable_objects.bindings[0].class_name",
            text: hostileClass,
          }),
        ]),
      );
    };

    assertDoUntrusted(await runCli(review, [FILE, "--json"]), true);
    assertDoUntrusted(await runCli(check, ["--json"]), true);
    assertDoUntrusted(await runCli(next, ["--json"]), true);
    assertDoUntrusted(await runCli(report, ["--format", "json", "--json"]), false);
  });

  it("R14-4 refuses to invent a complete watch baseline for dotfile-matchable or excluded-name globs", async () => {
    await writeFile(
      join(t.repo, "wrangler.jsonc"),
      JSON.stringify({
        name: "dot-glob-d1",
        main: "src/index.ts",
        kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
        d1_databases: [{ binding: "DB", database_name: "app", database_id: "00000000-0000-4000-8000-0000000000d1" }],
      }),
    );
    await mkdir(join(t.repo, "migrations"), { recursive: true });
    await writeFile(join(t.repo, "migrations/0001_init.sql"), "CREATE TABLE bookings (id INTEGER PRIMARY KEY);\n");

    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
    p.decision.key = "booking-path";
    p.candidates[0].claims[0].evidence.push({ code: CODE });
    p.not_selected[0].reconsider_when.push({ code_changed: "migrations/[.]internal.sql" });
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));

    const rev = await t.run(["review", FILE], T1);
    expect(rev.env.errors).toEqual([]);
    const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

    const before = await loadModel(t.root, { now: T1 });
    for (const glob of ["migrations/[.]internal.sql", "migrations/\\.internal.sql", "migrations/[.]*.sql", "migrations/[!0]*.sql"]) {
      expect(entrypointLimitsWatch(before, glob)).toBe(true);
      expect(inventoryLimitsWatch(before, glob)).toBe(true);
      expect(codeWatchDigest(before, glob)).toBeNull();
    }
    expect(codeWatchDigest(before, "migrations/*.sql")).not.toBeNull();
    expect(codeWatchDigest(before, "migrations/[0-9]*.sql")).not.toBeNull();

    const explainedBefore = explainDecision(before.decisions.find((d) => d.id === decId)!, before);
    expect(
      explainedBefore.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === "migrations/[.]internal.sql")?.status,
    ).toBe("not_evaluated");

    // Creating/editing the hidden file must stay not_evaluated instead of falsely reporting not_fired.
    await writeFile(join(t.repo, "migrations/.internal.sql"), "CREATE TABLE hidden_tmp (id INTEGER);\n");
    const after = await loadModel(t.root, { now: T2 });
    const explainedAfter = explainDecision(after.decisions.find((d) => d.id === decId)!, after);
    expect(
      explainedAfter.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === "migrations/[.]internal.sql")?.status,
    ).toBe("not_evaluated");

    // Without main, dotfile-matchable and excluded node_modules globs stay incomplete while normal source globs still work.
    await writeFile(
      join(t.repo, "wrangler.jsonc"),
      JSON.stringify({
        name: "dot-glob-no-main",
        kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
      }),
    );
    const noMain = await loadModel(t.root, { now: T2 });
    for (const glob of ["[.]hidden/*.ts", "src/[.]a.ts", "src/\\.a.ts", "src/node[_]modules/*.ts", "src/node_module?/*.ts"]) {
      expect(codeWatchDigest(noMain, glob)).toBeNull();
    }
    expect(codeWatchDigest(noMain, "src/*.ts")).toBeNull();
    expect(codeWatchDigest(noMain, "src/**/*.ts")).toBeNull();
    expect(codeWatchDigest(noMain, "src/*.tsx")).not.toBeNull();
    expect(codeWatchDigest(noMain, "src/**/*-handler.ts")).not.toBeNull();
  });
});
