import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AccountSnapshot, type OpCoverage } from "../../src/core/schema/account.ts";
import { CodeSnapshot } from "../../src/core/schema/code.ts";
import { type Binding, EnvConfig, InheritanceTable, ProjectConfig } from "../../src/core/schema/config.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { SourceFact } from "../../src/core/schema/records.ts";

const read = (rel: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8"));
const det = (name: string) => read(`fixtures/models/deterministic/${name}.json`);

// Every Model input goes through its zod schema, so a fixture that drifts from the contract fails here.
export const seed = new Map(z.array(SourceFact).parse(read("catalog/facts.seed.json")).map((f) => [f.id, f]));
export const settings = ProjectSettings.parse(det("settings"));
export const settingsUnmapped = ProjectSettings.parse(det("settings-unmapped"));
export const config = ProjectConfig.parse(det("config"));
const rawAccount = AccountSnapshot.parse(det("account"));
export const account = AccountSnapshot.parse({ ...rawAccount, operations: rawAccount.operations.map((o) => o.op === "r2.buckets.list" ? { ...o, target: "jurisdiction=default" } : o) });
const inheritance = InheritanceTable.parse(read("fixtures/schema/InheritanceTable.json"));

export function codeUsing(names: string[]): CodeSnapshot {
  const facts = names.map((b, i) => ({ kind: "env.use" as const, key: `env.use:src/index.ts#${b}`, binding: b, fn: "fetch", loc: { file: "src/index.ts", line: i + 1, column: 4 } }));
  return CodeSnapshot.parse({ ...read("fixtures/schema/CodeSnapshot.json"), facts });
}

export function model(over: Partial<Model> = {}): Model {
  return {
    settings,
    config,
    code: codeUsing([]),
    account,
    requirements: [],
    decisions: [],
    facts: new Map(seed),
    catalog: { products: [], capabilities: [] },
    inheritance,
    now: "2026-12-06T12:00:00.000Z",
    ...over,
  };
}

/** The config with one environment replaced. */
export function withEnv(name: string, patch: Partial<EnvConfig> | ((e: EnvConfig) => Partial<EnvConfig>)): ProjectConfig {
  return ProjectConfig.parse({ ...config, environments: config.environments.map((e) => (e.name === name ? { ...e, ...(typeof patch === "function" ? patch(e) : patch) } : e)) });
}

export const withBindings = (name: string, bindings: Binding[]) => withEnv(name, { bindings });

/** The account snapshot with one listing's status changed. */
export function withOp(op: OpCoverage["op"], status: OpCoverage["status"]): AccountSnapshot {
  return AccountSnapshot.parse({ ...account, operations: account.operations.map((o) => (o.op === op ? { ...o, status } : o)) });
}

export function withoutResources(pred: (r: AccountSnapshot["resources"][number]) => boolean): AccountSnapshot {
  return AccountSnapshot.parse({ ...account, resources: account.resources.filter((r) => !pred(r)) });
}
