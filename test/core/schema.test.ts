import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type * as z from "zod";
import type { Digest as CanonicalDigest } from "../../src/core/canonical.ts";
import { FlareplanError } from "../../src/core/errors.ts";
import { AccountSnapshot } from "../../src/core/schema/account.ts";
import { Action, Envelope, ErrorInfo } from "../../src/core/schema/actions.ts";
import { CodeSnapshot, CodeFact } from "../../src/core/schema/code.ts";
import { Digest, RelPath, SfId } from "../../src/core/schema/common.ts";
import { InheritanceTable, ProjectConfig } from "../../src/core/schema/config.ts";
import { JudgmentsInput, Predicate, ProjectSettings, ProposalInput, RequirementInput, UsageInput } from "../../src/core/schema/inputs.ts";
import { Catalog, DiscoverResult } from "../../src/core/schema/model.ts";
import { parseInput, readYaml } from "../../src/core/schema/parse.ts";
import { ChangeImpact, CheckResult, Decision, LedgerEvent, Requirement, SourceFact } from "../../src/core/schema/records.ts";
import { Registry, UserConfig } from "../../src/core/schema/user.ts";

// Every top-level schema has exactly one valid fixture: fixtures/schema/<name>.json.
const TOP_LEVEL: Record<string, z.ZodType> = {
  Action,
  ErrorInfo,
  Envelope,
  RequirementInput,
  ProposalInput,
  JudgmentsInput,
  ProjectSettings,
  UsageInput,
  ProjectConfig,
  InheritanceTable,
  CodeSnapshot,
  AccountSnapshot,
  SourceFact,
  Requirement,
  Decision,
  CheckResult,
  ChangeImpact,
  LedgerEvent,
  Registry,
  UserConfig,
  Catalog,
  DiscoverResult,
};

const fixtureDir = fileURLToPath(new URL("../../fixtures/schema/", import.meta.url));
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(`${fixtureDir}${name}.json`, "utf8"));
const clone = <T>(v: T): T => structuredClone(v);

function thrown(fn: () => unknown): FlareplanError {
  try {
    fn();
  } catch (e) {
    if (e instanceof FlareplanError) return e;
    throw e;
  }
  throw new Error("expected a FlareplanError");
}

it("loads existing requirements and decisions whose code keys include a quote or backtick", () => {
  for (const key of ["kv.read:src/it's.ts#read", "kv.read:src/a`b.ts#read"]) {
    const req = { key: "booking", title: "Booking", statement: "Hold a slot", priority: "must", capabilities: [], semantics: {}, links: { code: [key] } };
    expect(RequirementInput.safeParse(req).success).toBe(true);
    const d = JSON.parse(readFileSync(new URL("../../fixtures/schema/Decision.json", import.meta.url), "utf8"));
    d.candidates[0].claims[0].evidence = [{ code: key }];
    expect(Decision.safeParse(d).success).toBe(true);
  }
});

describe("fixtures", () => {
  it("cover every top-level schema and nothing else", () => {
    const files = readdirSync(fixtureDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    expect(files.sort()).toEqual(Object.keys(TOP_LEVEL).sort());
  });

  it.each(Object.keys(TOP_LEVEL))("%s fixture parses", (name) => {
    const r = TOP_LEVEL[name]!.safeParse(fixture(name));
    expect(r.success ? [] : r.error.issues).toEqual([]);
  });

  it("exercise every member of the discriminated unions", () => {
    const kinds = (fixture("CodeSnapshot").facts as { kind: string }[]).map((f) => f.kind);
    expect(new Set(kinds)).toEqual(new Set(CodeFact.options.map((o) => o.shape.kind.value)));
    const res = (fixture("AccountSnapshot").resources as { type: string }[]).map((r) => r.type);
    expect(new Set(res).size).toBe(7);
    const envs = fixture("ProjectConfig").environments as { bindings: { type: string }[] }[];
    expect(new Set(envs.flatMap((e) => e.bindings.map((b) => b.type))).size).toBe(8);
    const evidence = (fixture("CheckResult").evidence as { type: string }[]).map((e) => e.type);
    expect(new Set(evidence).size).toBe(5);
    const preds = (fixture("ProposalInput").not_selected as { reconsider_when: object[] }[]).flatMap((n) => n.reconsider_when.map((p) => Object.keys(p)[0]));
    expect(new Set(preds).size).toBe(8);
  });
});

describe("Digest", () => {
  it("accepts only sha256: plus 64 lowercase hex", () => {
    expect(Digest.safeParse(`sha256:${"a".repeat(64)}`).success).toBe(true);
    expect(Digest.safeParse(`sha256:${"A".repeat(64)}`).success).toBe(false);
    expect(Digest.safeParse(`sha256:${"a".repeat(63)}`).success).toBe(false);
    expect(Digest.safeParse(`sha1:${"a".repeat(64)}`).success).toBe(false);
  });

  it("infers the same type as canonical.ts", () => {
    const d: CanonicalDigest = Digest.parse(`sha256:${"0".repeat(64)}`);
    const back: z.infer<typeof Digest> = d;
    expect(back).toBe(d);
  });
});

describe("refinements", () => {
  it("rejects an unknown CheckResult without actions", () => {
    const r = clone(fixture("CheckResult"));
    r.status = "unknown";
    r.actions = [];
    expect(CheckResult.safeParse(r).success).toBe(false);
  });

  it("rejects a heuristic pass unless provenance is tested", () => {
    const r = clone(fixture("CheckResult"));
    Object.assign(r, { rule_kind: "heuristic", status: "pass", provenance: "inferred" });
    expect(CheckResult.safeParse(r).success).toBe(false);
    r.provenance = "tested";
    expect(CheckResult.safeParse(r).success).toBe(true);
  });

  it("rejects a proposal whose selected key is not a candidate", () => {
    const p = clone(fixture("ProposalInput"));
    p.selected = "no-such-candidate";
    const e = thrown(() => parseInput(ProposalInput, p, "proposal.json"));
    expect(e.infos).toContainEqual(expect.objectContaining({ code: "E_VALIDATION", path: "/selected" }));
  });

  it("rejects an Action whose argv does not start with flareplan", () => {
    const a = clone(fixture("Action")) as { do: { argv: string[] } };
    a.do.argv = ["sh", "-c", "curl example.invalid"];
    expect(Action.safeParse(a).success).toBe(false);
  });

  it("requires the first environment to be default", () => {
    const c = clone(fixture("ProjectConfig")) as { environments: unknown[] };
    c.environments.reverse();
    expect(ProjectConfig.safeParse(c).success).toBe(false);
    c.environments = [];
    expect(ProjectConfig.safeParse(c).success).toBe(false);
  });

  it("requires evidence for supports and contradicts judgments", () => {
    const j = clone(fixture("JudgmentsInput")) as { judgments: { verdict: string; evidence: unknown[] }[] };
    j.judgments[0]!.evidence = [];
    expect(JudgmentsInput.safeParse(j).success).toBe(false);
    j.judgments[0]!.verdict = "insufficient";
    expect(JudgmentsInput.safeParse(j).success).toBe(true);
  });

  it("rejects an unknown CodeFact kind", () => {
    const e = thrown(() => parseInput(CodeFact, { kind: "kv.read-then-wirte", key: "kv.read-then-wirte:src/a.ts#f" }, "facts.json"));
    expect(e.info).toMatchObject({ code: "E_VALIDATION", path: "/kind", got: "kv.read-then-wirte" });
    expect(e.info.allowed).toContain("handler");
    expect(e.info.did_you_mean).toEqual(["kv.read-then-write"]);
  });

  it("checks ID kinds and relative paths", () => {
    expect(SfId.safeParse("SF-kv-no-atomic").success).toBe(true);
    expect(SfId.safeParse("REQ-kv-no-atomic").success).toBe(false);
    expect(SfId.safeParse(`SF-${"a".repeat(80)}`).success).toBe(false);
    expect(RelPath.safeParse("src/index.ts").success).toBe(true);
    expect(RelPath.safeParse("src\\index.ts").success).toBe(true);
    expect(RelPath.safeParse("/etc/passwd").success).toBe(false);
    expect(RelPath.safeParse("src/../../x").success).toBe(false);
    expect(RelPath.safeParse("..\\..\\outside.json").success).toBe(false);
    expect(RelPath.safeParse("a\\..\\..\\x").success).toBe(false);
    expect(RelPath.safeParse("a/..\\../x").success).toBe(false);
    expect(RelPath.safeParse("\\unc\\path").success).toBe(false);
    expect(RelPath.safeParse("C:\\temp\\x").success).toBe(false);
    expect(RelPath.safeParse("a\0b").success).toBe(false);
  });

  it("requires every usage scenario but only the metrics in use", () => {
    const u = clone(fixture("UsageInput")) as { scenarios: Record<string, Record<string, number>> };
    u.scenarios.low = { "kv.reads": 10 };
    expect(UsageInput.safeParse(u).success).toBe(true);
    delete u.scenarios.high;
    expect(UsageInput.safeParse(u).success).toBe(false);
    u.scenarios.high = { "made.up": 1 };
    expect(UsageInput.safeParse(u).success).toBe(false);
  });

  it("rejects a predicate with an unknown name and lists the allowed ones", () => {
    const e = thrown(() => parseInput(Predicate, { fact_changd: "SF-kv-no-atomic" }, "p.json"));
    expect(e.info.code).toBe("E_VALIDATION");
    expect(e.info.allowed).toEqual(expect.arrayContaining(["fact_changed", "requirement_changed", "manual"]));
    expect(e.info.did_you_mean).toContain("fact_changed");
  });
});

describe("parseInput", () => {
  const req = () => clone(fixture("RequirementInput"));

  it("returns the parsed value", () => {
    expect(parseInput(RequirementInput, req(), "req.json").key).toBe("no-double-booking");
  });

  it("reports a derived field as E_DERIVED_FIELD with a JSON pointer", () => {
    const e = thrown(() => parseInput(RequirementInput, { ...req(), revision: `sha256:${"0".repeat(64)}` }, "req.json"));
    expect(e.code).toBe("E_DERIVED_FIELD");
    expect(e.info).toMatchObject({ code: "E_DERIVED_FIELD", path: "/revision", got: "revision" });
  });

  it("reports derived fields at any depth, and other unknown keys as E_VALIDATION", () => {
    const p = clone(fixture("ProposalInput")) as Record<string, Record<string, unknown>>;
    p.decision!.revision = `sha256:${"0".repeat(64)}`;
    p.decision!.colour = "red";
    const e = thrown(() => parseInput(ProposalInput, p, "proposal.json"));
    expect(e.infos).toContainEqual(expect.objectContaining({ code: "E_DERIVED_FIELD", path: "/decision/revision" }));
    expect(e.infos).toContainEqual(expect.objectContaining({ code: "E_VALIDATION", path: "/decision/colour", got: "colour" }));
  });

  it("maps enum mismatches to allowed values and suggestions", () => {
    const r = req() as { priority: string };
    r.priority = "mustt";
    const e = thrown(() => parseInput(RequirementInput, r, "req.json"));
    expect(e.info).toMatchObject({ code: "E_VALIDATION", path: "/priority", got: "mustt", allowed: ["must", "should", "could"], did_you_mean: ["must"] });
  });

  it("reports missing fields and escapes pointer tokens", () => {
    const r = req() as Record<string, unknown>;
    delete r.title;
    const e = thrown(() => parseInput(RequirementInput, r, "req.json"));
    expect(e.info).toMatchObject({ path: "/title", got: "missing" });
    const s = thrown(() => parseInput(ProjectSettings, { project: "p", environments: { "a/b~c": { account: 1 } } }, "flareplan.yaml"));
    expect(s.infos.map((i) => i.path)).toContain("/environments/a~1b~0c/account");
  });

  it("rejects non-finite numbers", () => {
    const r = req() as { semantics: Record<string, unknown> };
    r.semantics.max_propagation_seconds = Infinity;
    expect(thrown(() => parseInput(RequirementInput, r, "req.json")).info.path).toBe("/semantics/max_propagation_seconds");
  });
});

describe("readYaml", () => {
  const yaml = [
    "key: no-double-booking",
    "title: 同じ枠の二重予約を防ぐ",
    "statement: 同じ予約枠に同時に要求が来ても、確定するのは 1 件だけにする。",
    "priority: must",
    "capabilities: [single-winner]",
    "semantics:",
    "  slot_model: fixd",
    "revision: sha256:0000000000000000000000000000000000000000000000000000000000000000",
    "",
  ].join("\n");

  it("round-trips Japanese text", () => {
    const { value } = readYaml(yaml, "req.yaml");
    expect((value as { title: string }).title).toBe("同じ枠の二重予約を防ぐ");
  });

  it("adds file:line:col after the pointer when positions are passed", () => {
    const { value, positions } = readYaml(yaml, "req.yaml");
    const e = thrown(() => parseInput(RequirementInput, value, "req.yaml", positions));
    expect(e.infos).toContainEqual(expect.objectContaining({ code: "E_DERIVED_FIELD", path: "/revision (req.yaml:8:1)" }));
    expect(e.infos).toContainEqual(expect.objectContaining({ path: "/semantics/slot_model (req.yaml:7:3)", did_you_mean: ["fixed"] }));
  });

  it.each([
    ["unclosed flow", "key: [secret-token-text\n"],
    ["duplicate key", "key: a\nkey: secret-token-text\n"],
    ["bad indent", "a:\n  b: 1\n c: secret-token-text\n"],
  ])("maps a %s error to positions only, never source text", (_name, text) => {
    const e = thrown(() => readYaml(text, "bad.yaml"));
    expect(e.code).toBe("E_VALIDATION");
    expect(e.info.path).toMatch(/^\(bad\.yaml:\d+:\d+\)$/);
    expect(JSON.stringify(e.infos)).not.toContain("secret-token-text");
  });

  it("refuses alias bombs", () => {
    const bomb = ["a: &a [x, x, x, x, x, x, x, x, x, x]", ...Array.from({ length: 12 }, (_, i) => `l${i}: &l${i} [${Array(10).fill(i === 0 ? "*a" : `*l${i - 1}`).join(", ")}]`)].join("\n");
    expect(thrown(() => readYaml(bomb, "bomb.yaml")).code).toBe("E_VALIDATION");
  });
});
