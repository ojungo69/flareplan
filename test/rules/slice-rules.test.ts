import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AccountSnapshot, OpCoverage } from "../../src/core/schema/account.ts";
import type { CodeSnapshot } from "../../src/core/schema/code.ts";
import type { Binding, ProjectConfig } from "../../src/core/schema/config.ts";
import type { Model } from "../../src/core/schema/model.ts";
import type { Decision, SourceFact } from "../../src/core/schema/records.ts";
import { bindingDeclaredVsUsed } from "../../src/rules/binding-declared-vs-used.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { ALL_RULES } from "../../src/rules/index.ts";
import { snapshotCoverage } from "../../src/rules/snapshot-coverage.ts";
import { result } from "../../src/rules/types.ts";

const read = (rel: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8"));
const fx = (name: string) => read(`fixtures/schema/${name}.json`);
const seed = new Map((read("catalog/facts.seed.json") as SourceFact[]).map((f) => [f.id, f]));

function configWith(bindings: Binding[]): ProjectConfig {
  const base = fx("ProjectConfig") as ProjectConfig;
  return { ...base, environments: [{ ...base.environments[0]!, bindings, queue_consumers: [] }] };
}

function codeUsing(names: string[]): CodeSnapshot {
  const facts = names.map((b, i) => ({ kind: "env.use" as const, key: `env.use:src/index.ts#${b}`, binding: b, fn: "fetch", loc: { file: "src/index.ts", line: i + 1, column: 4 } }));
  return { ...(fx("CodeSnapshot") as CodeSnapshot), facts };
}

function model(over: Partial<Model> = {}): Model {
  return {
    settings: fx("ProjectSettings"),
    config: configWith([]),
    code: codeUsing([]),
    account: null,
    requirements: [],
    decisions: [],
    facts: new Map(seed),
    catalog: { products: [], capabilities: [] },
    inheritance: fx("InheritanceTable"),
    now: "2026-12-06T12:00:00.000Z",
    ...over,
  };
}

const kv: Binding = { type: "kv", name: "BOOKINGS", id: "0000000000000000000000000000000a", remote: false };

describe("every rule", () => {
  it("cites only facts that exist in catalog/facts.seed.json", () => {
    for (const rule of ALL_RULES) for (const id of rule.sources) expect(seed.has(id), `${rule.id} cites ${id}`).toBe(true);
  });

  it("cannot build an unknown result without an action", () => {
    const r = { subject: "x", status: "unknown" as const, freshness: "current" as const, provenance: "observed" as const, severity: "low" as const, message: "", evidence: [], scope: { examined: [], not_examined: [] }, actions: [] };
    expect(() => result(bindingDeclaredVsUsed, r)).toThrow();
  });
});

describe("binding.declared-vs-used (slice)", () => {
  it("passes a used and declared binding with code and config evidence", () => {
    const [r] = bindingDeclaredVsUsed.evaluate(model({ config: configWith([kv]), code: codeUsing(["BOOKINGS"]) }));
    expect(r).toMatchObject({ subject: "default.BOOKINGS", status: "pass", provenance: "observed" });
    expect(r?.evidence).toEqual([
      { type: "code", key: "env.use:src/index.ts#BOOKINGS" },
      { type: "config", file: "wrangler.jsonc", path: "kv_namespaces" },
    ]);
  });

  it("calls a used but undeclared binding unknown and asks the user, never fail", () => {
    const [r] = bindingDeclaredVsUsed.evaluate(model({ code: codeUsing(["SESSION_SECRET"]) }));
    expect(r).toMatchObject({ subject: "default.SESSION_SECRET", status: "unknown", severity: "high" });
    // The Action names the binding by the code fact that uses it, never by name (decision 16); the subject names it.
    expect(r?.actions).toMatchObject([{ kind: "ask_user", actor: "user", why: { params: { env_index: 0, fact_index: 0 } } }]);
    expect(JSON.stringify(r?.actions)).not.toContain("SESSION_SECRET");
  });

  it("notes a declared but unused binding as info", () => {
    expect(bindingDeclaredVsUsed.evaluate(model({ config: configWith([kv]) }))).toMatchObject([{ subject: "default.BOOKINGS", status: "pass", severity: "info" }]);
  });

  it("is unknown when the code uses bindings but no config could be read", () => {
    expect(bindingDeclaredVsUsed.evaluate(model({ config: null, code: codeUsing(["BOOKINGS"]) }))).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user" }] }]);
  });
});

describe("snapshot.coverage (slice)", () => {
  const account = (status: OpCoverage["status"]): AccountSnapshot => {
    const a = fx("AccountSnapshot") as AccountSnapshot;
    return { ...a, operations: a.operations.map((o) => (o.op === "kv.namespaces.list" ? { ...o, status } : o)) };
  };
  const kvResult = (m: Model) => snapshotCoverage.evaluate(m).find((r) => r.subject === "kv.namespaces.list");

  it("is unknown with a refresh action when there is no account snapshot", () => {
    expect(kvResult(model({ config: configWith([kv]) }))).toMatchObject({ status: "unknown", freshness: "unavailable", actions: [{ kind: "refresh_snapshot", do: { argv: ["flareplan", "inspect", "--account"] } }] });
  });

  it("passes a complete listing", () => {
    expect(kvResult(model({ config: configWith([kv]), account: account("complete") }))).toMatchObject({ status: "pass", freshness: "current" });
  });

  it("turns a denied listing into unknown plus the permission to grant, never pass", () => {
    expect(kvResult(model({ config: configWith([kv]), account: account("denied") }))).toMatchObject({
      status: "unknown",
      actions: [{ kind: "grant_permission", actor: "user", why: { params: { permission: "Workers KV Storage Metadata Read", fact: "SF-api-kv-perms" } } }],
    });
  });

  it("treats a partial listing as unknown", () => {
    expect(kvResult(model({ config: configWith([kv]), account: account("partial") }))).toMatchObject({ status: "unknown", actions: [{ kind: "refresh_snapshot" }] });
  });
});

describe("evidence.integrity (slice)", () => {
  const decision = (evidence: Decision["candidates"][number]["claims"][number]["evidence"]): Decision => {
    const d = fx("Decision") as Decision;
    const claim = { ...d.candidates[0]!.claims[0]!, evidence };
    return { ...d, candidates: [{ ...d.candidates[0]!, claims: [claim] }], judgments: [] };
  };
  const code = codeUsing(["BOOKINGS"]);

  it("passes when every cited fact and code key resolves", () => {
    const m = model({ code, decisions: [decision([{ fact: "SF-kv-no-atomic" }, { code: "env.use:src/index.ts#BOOKINGS" }])] });
    expect(evidenceIntegrity.evaluate(m)).toMatchObject([{ status: "pass", freshness: "current" }]);
  });

  it("fails when a cited fact or code key does not exist", () => {
    const m = model({ code, decisions: [decision([{ fact: "SF-kv-made-up" }, { code: "kv.op:src/x.ts#nowhere" }])] });
    const [r] = evidenceIntegrity.evaluate(m);
    expect(r).toMatchObject({ status: "fail", severity: "high" });
    expect(r?.message).toContain("SF-kv-made-up");
  });

  it("is unknown with fetch_source when a cited fact is not current", () => {
    const facts = new Map(seed);
    facts.set("SF-kv-no-atomic", { ...seed.get("SF-kv-no-atomic")!, freshness: "stale" });
    const [r] = evidenceIntegrity.evaluate(model({ code, facts, decisions: [decision([{ fact: "SF-kv-no-atomic" }])] }));
    expect(r).toMatchObject({ status: "unknown", freshness: "stale", actions: [{ kind: "fetch_source", why: { params: { fact: "SF-kv-no-atomic" } } }] });
  });

  it("checks an observation against the current account snapshot only", () => {
    const observation = { observation: "SNAP-account-7b1d:kv_namespace/00000000000000000000000000000001" };
    expect(evidenceIntegrity.evaluate(model({ decisions: [decision([observation])] }))).toMatchObject([{ status: "unknown", actions: [{ kind: "refresh_snapshot" }] }]);
    const account = fx("AccountSnapshot") as AccountSnapshot;
    expect(evidenceIntegrity.evaluate(model({ account, decisions: [decision([observation])] }))).toMatchObject([{ status: "pass" }]);
  });
});
