import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import { digest } from "../../src/core/canonical.ts";
import { makeId } from "../../src/core/ids.ts";
import type { Digest } from "../../src/core/schema/common.ts";
import { CodeFact, type CodeSnapshot } from "../../src/core/schema/code.ts";
import { EnvConfig, type ProjectConfig } from "../../src/core/schema/config.ts";
import { RequirementInput } from "../../src/core/schema/inputs.ts";
import type { Model } from "../../src/core/schema/model.ts";
import type { Decision, Obligation, Requirement, SourceFact } from "../../src/core/schema/records.ts";
import { depsDigest } from "../../src/rules/heuristic-support.ts";
import { obligationFile, obligationKey, type ObligationKind } from "../../src/rules/templates.ts";

const read = (rel: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8"));
const seed = new Map((read("catalog/facts.seed.json") as SourceFact[]).map((f) => [f.id, f]));

const Fixture = z.object({
  requirements: z.array(RequirementInput).default([]),
  facts: z.array(CodeFact).default([]),
  unique_constraints: z.array(z.object({ table: z.string(), columns: z.array(z.string()) })).default([]),
  env: z.record(z.string(), z.unknown()).default({}),
});

/** A Model from fixtures/models/heuristic/<name>.json, laid over the schema fixtures. No decisions. */
export function heuristicModel(name: string): Model {
  const fx = Fixture.parse(read(`fixtures/models/heuristic/${name}.json`));
  const baseConfig = read("fixtures/schema/ProjectConfig.json") as ProjectConfig;
  const env = EnvConfig.parse({
    ...baseConfig.environments[0],
    bindings: [],
    queue_consumers: [],
    do: { exports: [], migrations: [] },
    unresolved: [],
    ...fx.env,
  });
  const config: ProjectConfig = { ...baseConfig, environments: [env], dynamic: [] };
  const code: CodeSnapshot = { ...(read("fixtures/schema/CodeSnapshot.json") as CodeSnapshot), config, facts: fx.facts, unique_constraints: fx.unique_constraints };
  code.scope.not_examined = [];
  const requirements: Requirement[] = fx.requirements.map((input) => ({ id: makeId("REQ", input.key), digest: digest(input), input, file: `.flareplan/inputs/requirements/${input.key}.yaml` }));
  return {
    settings: read("fixtures/schema/ProjectSettings.json"),
    config,
    code,
    account: null,
    requirements,
    decisions: [],
    facts: new Map(seed),
    catalog: { products: [], capabilities: [] },
    inheritance: read("fixtures/schema/InheritanceTable.json"),
    now: "2026-12-06T12:00:00.000Z",
  };
}

const sha = (n: number): Digest => `sha256:${n.toString(16).padStart(64, "0")}`;

export interface FakeProof {
  kind: ObligationKind;
  subject: string;
  status?: Obligation["status"];
  exit_code?: number;
  tests_counted?: number;
  negative_control?: "failed_as_expected" | "passed_unexpectedly" | "not_run";
  strength?: Obligation["strength"];
  /** The file digest the decision recorded; omitted means the real digest of the subject's file. */
  recorded?: Digest | null;
  /** The code digest the run recorded; omitted means the files the decision records as they are now, null a run that recorded none. */
  ranOn?: Digest | null;
  /** The limit the registered test declares; omitted means the run recorded none. */
  maxSeconds?: number | null;
  reviewedByHuman?: boolean;
  /** False describes a legacy run whose limit was read from a declaration. */
  boundChecked?: boolean;
}

/** A Decision that selects candidate "c1" and carries one obligation for the given proof. */
export function withProof(m: Model, p: FakeProof): Model {
  const base = read("fixtures/schema/Decision.json") as Decision;
  const file = p.subject.slice(p.subject.indexOf(":") + 1, p.subject.lastIndexOf("#"));
  const now = m.code.files.find((f) => f.path === file)?.digest;
  const status = p.status ?? "passed";
  const obligation: Obligation = {
    id: makeId("OBL", obligationKey(p.kind, p.subject), "fake"),
    candidate: "c1",
    statement: "a fake proof for a test",
    level: 1,
    test: { runner: "vitest", file: obligationFile(p.kind, p.subject), file_digest: sha(1), args: [] },
    negative_control: null,
    status,
    last_run:
      status === "open"
        ? null
        : { ...(p.maxSeconds === undefined ? {} : { max_seconds: p.maxSeconds, ...(p.boundChecked === false ? {} : { bound_checked: true as const, bound_check: "immutable_native_comparison" as const }) }), ...(p.ranOn === null ? {} : { code_digest: p.ranOn ?? sha(5) }), run: sha(2), at: "2026-12-06T05:40:00Z", exit_code: p.exit_code ?? (status === "failed" ? 1 : 0), tests_counted: p.tests_counted ?? 1, output_digest: sha(3), inputs_digest: sha(4), negative_control: p.negative_control ?? "failed_as_expected", local: true },
    strength: p.strength ?? "strong",
    reviewed_by_human: p.reviewedByHuman ?? p.kind === "propagation-measure",
  };
  const recorded = p.recorded === undefined ? now : p.recorded;
  const decision: Decision = {
    ...base,
    status: "accepted",
    selected: "c1",
    obligations: [obligation],
    deps: { ...base.deps, code: recorded ? { [file]: recorded } : {} },
  };
  // Synthetic models have no test reader. Give the source scan the registered file's current digest.
  const code = { ...m.code, files: [...m.code.files, { path: obligation.test.file, digest: obligation.test.file_digest }] };
  const current = { ...m, code, decisions: [decision] };
  // A run made on the code as it is now, unless the test says otherwise.
  const ran = depsDigest(current, decision);
  if (p.ranOn === undefined && ran && obligation.last_run) obligation.last_run.code_digest = ran;
  return current;
}
