import { describe, expect, it } from "vitest";
import { analyzeConfig } from "../../src/collect/code/config-literal.ts";
import { loadInheritanceTable } from "../../src/collect/config/inheritance.ts";
import { normalizeConfig } from "../../src/collect/config/normalize.ts";
import { digestText } from "../../src/core/canonical.ts";
import { actionsOf } from "../../src/core/actions.ts";
import { type CheckCache, runChecks } from "../../src/core/engine.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { AccountSnapshot, type OpCoverage } from "../../src/core/schema/account.ts";
import { ProjectConfig } from "../../src/core/schema/config.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { accountResourceExists } from "../../src/rules/account-resource-exists.ts";
import { snapshotCoverage } from "../../src/rules/snapshot-coverage.ts";
import { account, config, model, settings, withBindings, withEnv, withOp, withoutResources } from "./deterministic-model.ts";

const run = (over: Parameters<typeof model>[0]) => accountResourceExists.evaluate(model(over));
const withCoverage = (op: OpCoverage["op"], patch: Partial<OpCoverage>) => AccountSnapshot.parse({ ...account, operations: account.operations.map((o) => (o.op === op ? { ...o, ...patch } : o)) });
const find = (over: Parameters<typeof model>[0], subject: string) => run(over).find((r) => r.subject === subject);
const kv = (id: string) => ({ type: "kv" as const, name: "BOOKINGS", id, remote: false });

describe("account.resource-exists (spec §9.2, §8.2)", () => {
  it("passes every resource that a complete listing contains, citing the snapshot", () => {
    const results = run({});
    expect(results.map((r) => [r.subject, r.status])).toEqual([
      ["default.BOOKINGS", "pass"],
      ["default.DB", "pass"],
      ["default.FILES", "pass"],
      ["default.NOTIFY", "pass"],
      ["default.SLOTS", "pass"],
      ["default.worker", "pass"],
      ["staging.BOOKINGS", "pass"],
      ["production.BOOKINGS", "pass"],
      ["production.worker", "pass"],
    ]);
    expect(results[0]?.evidence).toContainEqual({ type: "observation", snapshot: "SNAP-account-7b1d", resource: "kv_namespace/00000000000000000000000000000001" });
  });

  it("fails a resource that is missing from a complete listing", () => {
    const r = find({ config: withBindings("staging", [kv("00000000000000000000000000000099")]) }, "staging.BOOKINGS");
    expect(r).toMatchObject({ status: "fail", severity: "high", freshness: "current", actions: [] });
    const gone = find({ account: withoutResources((x) => x.type === "d1_database") }, "default.DB");
    expect(gone?.status).toBe("fail");
  });

  it.each<[OpCoverage["status"], string | null, string]>([
    ["denied", "requires Workers KV Storage Metadata Read", "grant_permission"],
    ["partial", "timeout", "refresh_snapshot"],
    ["partial", "max_pages", "ask_user"],
    ["error", "exit_nonzero", "ask_user"],
    ["unsupported", "unparseable_stdout", "ask_user"],
    ["skipped", "identity_changed", "refresh_snapshot"],
  ])("is unknown, never fail, when the listing is %s (%s)", (status, reason, kind) => {
    const r = find({ account: withCoverage("kv.namespaces.list", { status, reason }), config: withBindings("staging", [kv("00000000000000000000000000000099")]) }, "staging.BOOKINGS");
    expect(r).toMatchObject({ status: "unknown", freshness: "unavailable" });
    expect(r?.actions).toHaveLength(1);
    // Only a transient failure is the agent's to retry; drift and limits repeat on every inspect.
    expect(r?.actions[0]).toMatchObject({ kind, actor: kind === "refresh_snapshot" ? "agent" : "user" });
  });

  it("gives the same Action as snapshot.coverage for the same listing, so check shows it once", () => {
    const m = { account: withCoverage("kv.namespaces.list", { status: "partial", reason: "max_pages" }) };
    const coverage = snapshotCoverage.evaluate(model(m)).find((r) => r.subject === "kv.namespaces.list");
    expect(find(m, "default.BOOKINGS")?.actions).toEqual(coverage?.actions);
  });

  it("does not take an inherited account_id for an environment whose own account the config does not state", () => {
    // An environment with a non-literal part over it may still show a hash (an account_id beside the spread), which
    // matches the snapshot although the environment's own account is not known for certain.
    const unmapped = ProjectSettings.parse({ ...settings, environments: { default: settings.environments!.default! } });
    const dynamicStaging = withEnv("staging", { account_id_hash: account.account.hash, unresolved: [{ key: "*", reason: "contains a value that is not a literal" }] });
    expect(find({ settings: unmapped, config: dynamicStaging }, "staging.account")).toMatchObject({ status: "unknown", actions: [{ kind: "confirm_account", why: { template: "account_unresolved" } }] });
    // A settings label still resolves it (spec §8.2: the mapping comes first).
    expect(find({ config: dynamicStaging }, "staging.account")).toBeUndefined();
  });

  it("does not compare an environment whose config states a literal accountId FlarePlan cannot compare, whatever its label", () => {
    // cf's accountId in cloudflare.config.ts: the config reader leaves it unhashed, in unknown_keys (and, where a named
    // environment inherits it, in that environment's unresolved). The snapshot may be another account's (spec §0, §14).
    const inherited = { key: "accountId", reason: "key is not in the inheritance table" };
    const cfConfig = ProjectConfig.parse({
      ...config,
      format: "cloudflare-config-ts",
      file: "cloudflare.config.ts",
      unknown_keys: [{ path: "accountId", line: 3 }],
      environments: config.environments.map((e) => ({ ...e, account_id_hash: null, unresolved: e.name === "default" ? [] : [inherited] })),
    });
    for (const s of [settings, ProjectSettings.parse({ project: "example-app" })]) {
      const results = run({ settings: s, config: cfConfig });
      expect(results.map((r) => [r.subject, r.status])).toEqual([
        ["default.account", "unknown"],
        ["staging.account", "unknown"],
        ["production.account", "unknown"],
      ]);
      for (const r of results) expect(r.actions).toMatchObject([{ kind: "confirm_account", actor: "user", why: { template: "config_account_unmapped" } }]);
      expect(results[0]?.message).toContain("(config account unmapped)");
    }
    // An accountId of one named environment leaves the others compared.
    const stagingOwn = ProjectConfig.parse({ ...withEnv("staging", { account_id_hash: null }), unknown_keys: [{ path: "env.staging.accountId", line: 7 }] });
    expect(find({ config: stagingOwn }, "staging.account")).toMatchObject({ status: "unknown", actions: [{ why: { template: "config_account_unmapped" } }] });
    expect(find({ config: stagingOwn }, "default.BOOKINGS")?.status).toBe("pass");
  });

  it("names the permission to grant for a denied listing, from the facts", () => {
    const r = find({ account: withOp("kv.namespaces.list", "denied") }, "default.BOOKINGS");
    expect(r?.actions[0]).toMatchObject({ kind: "grant_permission", actor: "user", why: { params: { permission: "Workers KV Storage Metadata Read", fact: "SF-api-kv-perms" } } });
  });

  it("is unknown when the snapshot has no entry for the listing", () => {
    const partial = AccountSnapshot.parse({ ...account, operations: account.operations.filter((o) => o.op !== "kv.namespaces.list") });
    expect(find({ account: partial }, "default.BOOKINGS")).toMatchObject({ status: "unknown", actions: [{ kind: "refresh_snapshot" }] });
  });

  it("asks to confirm the account when the environment maps to a different account", () => {
    const other = ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "other", deployed: false } } });
    const results = run({ settings: other });
    expect(results.filter((r) => r.subject.startsWith("staging"))).toMatchObject([{ subject: "staging.account", status: "unknown", actions: [{ kind: "confirm_account", why: { template: "account_mismatch" } }] }]);
    expect(results.some((r) => r.subject === "staging.BOOKINGS")).toBe(false);
  });

  it("asks to confirm the account when the config's account hash differs from the snapshot's", () => {
    const wrongHash = withEnv("default", { account_id_hash: "sha256:00000000000000000000000000000000000000000000000000000000000000ff" });
    expect(find({ config: wrongHash }, "default.account")).toMatchObject({ status: "unknown", actions: [{ kind: "confirm_account" }] });
  });

  it("asks to confirm the account when the environment's account cannot be resolved", () => {
    const bare = ProjectSettings.parse({ project: "example-app" });
    expect(find({ settings: bare }, "staging.account")).toMatchObject({ status: "unknown", actions: [{ why: { template: "account_unresolved" } }] });
  });

  // inspect --account alone never maps an environment to an account: an agent re-running it got the same result.
  it("says what resolves an environment whose account is not known, and following it resolves it", () => {
    const bare = ProjectSettings.parse({ project: "example-app" });
    const [a] = find({ settings: bare }, "staging.account")?.actions ?? [];
    expect(a).toMatchObject({ actor: "user", why: { template: "account_unresolved" }, do: { argv: ["flareplan", "check"] } });
    // The environment's name is a config string: the Action points at the result's subject (decision 16), whose
    // environment (staging) names the mapping to write.
    expect(a?.done_when).toContain("maps the environment in this result's subject to the snapshot's account label (environments.<name>.account: main");
    expect(a?.done_when).not.toContain("staging");
    expect(a?.why.params).toEqual({ env_index: 1, account: "main" });
    const mapped = ProjectSettings.parse({ project: "example-app", environments: { staging: { account: "main", deployed: false } } });
    expect(find({ settings: mapped }, "staging.account")).toBeUndefined();
    // A snapshot of an account no label names: a label with a cf_profile, and a person confirming it, come first.
    const unlabeled = AccountSnapshot.parse({ ...account, account: { ...account.account, label: "unlabeled" } });
    const [b] = find({ settings: bare, account: unlabeled }, "staging.account")?.actions ?? [];
    expect(b?.done_when).toContain("flareplan inspect --account --confirm-label");
    // inspect --account --confirm-label main records the label and saves a snapshot under it (the fixture's).
    const confirmed = ProjectSettings.parse({ ...mapped, accounts: { main: { cf_profile: "default" } } });
    expect(find({ settings: confirmed }, "staging.account")).toBeUndefined();
  });

  it("does not compare anything when the login identity changed during the snapshot", () => {
    const changed = AccountSnapshot.parse({ ...account, identity_consistent: false });
    const results = run({ account: changed });
    expect(results.every((r) => r.status === "unknown" && r.actions[0]?.kind === "confirm_account")).toBe(true);
  });

  it("reports, rather than drops, what it cannot look up", () => {
    const deployedStaging = ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed: true } } });
    const results = run({ settings: deployedStaging, config: withEnv("staging", { bindings: [{ type: "kv", name: "BOOKINGS", id: null, remote: false }] }) });
    const skipped = results.filter((r) => r.status === "not_applicable").map((r) => r.subject);
    expect(skipped).toEqual(["staging.BOOKINGS (kv)", "staging.worker (name inferred)"]);
    expect(results.find((r) => r.subject === "staging.worker (name inferred)")?.scope.not_examined).toHaveLength(2);
  });

  // A spread can empty a consumer entry (`{ queue: QUEUE_NAME }` in cloudflare.config.ts): its queue name is then "".
  it("does not look up a queue or Durable Object class the config does not name literally", () => {
    const config = withEnv("default", (e) => ({
      bindings: [...e.bindings.filter((b) => b.type !== "queue_producer" && b.type !== "durable_object"), { type: "queue_producer", name: "NOTIFY", queue: "" }, { type: "durable_object", name: "SLOTS", class_name: "", script_name: null }],
      queue_consumers: [{ queue: "", max_retries: null, dead_letter_queue: null }],
    }));
    const results = run({ config });
    expect(results.filter((r) => r.status === "fail")).toEqual([]);
    expect(results.filter((r) => r.status === "not_applicable").map((r) => r.subject)).toEqual(["default.NOTIFY (queue_producer)", "default.SLOTS (durable_object)", "default.queue-consumer (queue)"]);
  });

  // In cloudflare.config.ts, a spread in the entry may set the database_id or script_name that decides what to look up.
  it("does not look up a D1 database or Durable Object whose ID or script a spread may set", () => {
    const fromConfigTs = (text: string) => {
      const p = analyzeConfig({ path: "cloudflare.config.ts", text });
      return ProjectConfig.parse(normalizeConfig({ value: p.value, dynamic: p.dynamic, lineOf: () => null, errors: [] }, "cloudflare.config.ts", "cloudflare-config-ts", loadInheritanceTable(), digestText(text)));
    };
    const c = fromConfigTs(`const doBase = { script_name: "other-worker" };
const dbBase = { database_id: "00000000-0000-0000-0000-000000000001" };
export default {
  name: "example-worker",
  durable_objects: { bindings: [{ ...doBase, name: "SLOTS", class_name: "OtherClass" }] },
  d1_databases: [{ ...dbBase, binding: "DB", database_name: "local-name" }],
};`);
    const results = run({ config: c });
    expect(results.filter((r) => r.status === "fail")).toEqual([]);
    expect(results.filter((r) => r.status === "not_applicable").map((r) => r.subject)).toEqual(["default.DB (d1)", "default.SLOTS (durable_object)"]);
  });

  it("does not look an R2 bucket up in a listing of another jurisdiction", () => {
    const r2 = (jurisdiction: string | null) => ({ type: "r2" as const, name: "FILES", bucket_name: "example-bucket", jurisdiction, remote: false });
    const defaultOnly = withCoverage("r2.buckets.list", { target: "jurisdiction=default" });
    const at = (jurisdiction: string | null) => find({ account: defaultOnly, config: withBindings("default", [r2(jurisdiction)]) }, "default.FILES");
    expect(at("default")).toMatchObject({ status: "pass" });
    // An EU bucket of that name may exist although the default-jurisdiction listing lacks it: not checked, never fail.
    expect(at("eu")).toMatchObject({ status: "not_applicable", actions: [] });
    expect(find({ account: withCoverage("r2.buckets.list", { target: "jurisdiction=default" }), config: withBindings("default", [{ ...r2("eu"), bucket_name: "only-in-eu" }]) }, "default.FILES")?.status).toBe("not_applicable");
    // A spread may set the jurisdiction: which listing would cover it is not known.
    expect(find({ account: defaultOnly, config: withBindings("default", [r2(null)]) }, "default.FILES (r2)")).toMatchObject({ status: "not_applicable" });
  });

  it("does not check a Durable Object of an environment that is not known to be deployed", () => {
    const results = run({ config: withEnv("staging", { bindings: [{ type: "durable_object", name: "SLOTS", class_name: "Missing", script_name: null }] }) });
    expect(results.filter((r) => r.subject.startsWith("staging")).map((r) => r.status)).toEqual(["not_applicable"]);
  });

  it("fails a Durable Object class that a deployed environment's listing lacks", () => {
    const r = find({ account: withoutResources((x) => x.type === "do_namespace") }, "default.SLOTS");
    expect(r?.status).toBe("fail");
  });

  it("returns nothing without an account snapshot, because snapshot.coverage reports that", () => {
    expect(run({ account: null })).toEqual([]);
  });

  it("gives one grant action for a denied listing however many resources it covers", () => {
    const results = run({ account: withOp("kv.namespaces.list", "denied") });
    expect(actionsOf(results).filter((a) => a.kind === "grant_permission")).toHaveLength(1);
  });

  it("marks results stale when the snapshot is older than 7 days", () => {
    const results = run({ now: "2026-12-20T00:00:00.000Z" });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.freshness === "stale" || r.freshness === "unavailable")).toBe(true);
    expect(results.find((r) => r.subject === "default.BOOKINGS")?.message).toContain("older than 7 days");
    expect(run({}).every((r) => r.freshness === "current")).toBe(true);
  });

  // Decision 2 (docs/superpowers/specs/2026-12-10-decisions.md): a listing older than 7 days is no evidence of what the
  // account holds now, so neither presence nor absence is claimed from it; the message keeps what it showed.
  it("is unknown, never pass or a counted fail, on a complete listing older than 7 days", () => {
    const old = "2026-12-20T00:00:00.000Z";
    const refresh = { kind: "refresh_snapshot", actor: "agent", why: { template: "listing_stale" } };
    const present = run({ now: old }).find((r) => r.subject === "default.BOOKINGS");
    expect(present).toMatchObject({ status: "unknown", freshness: "stale", actions: [refresh] });
    expect(present?.message).toMatch(/was in the complete .* listing .*older than 7 days/);
    const lacking = run({ now: old, account: withoutResources((x) => x.type === "do_namespace") });
    const absent = lacking.find((r) => r.subject === "default.SLOTS");
    expect(absent).toMatchObject({ status: "unknown", freshness: "stale", actions: [refresh] });
    expect(absent?.message).toMatch(/was not in the complete .* listing .*older than 7 days/);
    expect(lacking.filter((r) => r.freshness === "stale").map((r) => r.status)).not.toContain("fail");
    expect(lacking.filter((r) => r.freshness === "stale").map((r) => r.status)).not.toContain("pass");
    // The same listings, taken again, decide as before.
    expect(run({ account: withoutResources((x) => x.type === "do_namespace") }).find((r) => r.subject === "default.SLOTS")).toMatchObject({ status: "fail", freshness: "current" });
  });

  // The engine reuses a result while its inputs digest is unchanged, so the 7-day line must be part of that digest.
  const memoryCache = (): CheckCache => {
    const kept = new Map<string, CheckResult[]>();
    return { get: async (rule, d) => kept.get(`${rule}|${d}`) ?? null, put: async (rule, d, r) => void kept.set(`${rule}|${d}`, r) };
  };
  const DAY_20 = "2026-12-26T12:00:00.000Z";

  it("does not reuse a current result once the same snapshot is older than 7 days", async () => {
    const cache = memoryCache();
    await runChecks(model({}), [accountResourceExists], cache);
    const later = await runChecks(model({ now: DAY_20 }), [accountResourceExists], cache);
    expect(later.find((r) => r.subject === "default.BOOKINGS")).toMatchObject({ status: "unknown", freshness: "stale", reused: false });
  });

  it("does not reuse a stale result for a new snapshot with the same listings", async () => {
    const cache = memoryCache();
    await runChecks(model({ now: DAY_20 }), [accountResourceExists], cache);
    const retaken = AccountSnapshot.parse({ ...account, taken_at: "2026-12-26T11:00:00.000Z" });
    const again = await runChecks(model({ now: DAY_20, account: retaken }), [accountResourceExists], cache);
    expect(again.find((r) => r.subject === "default.BOOKINGS")).toMatchObject({ status: "pass", freshness: "current" });
  });

  it("is unknown, with the config question, when no config could be read but a snapshot exists", () => {
    expect(run({ config: null })).toMatchObject([{ status: "unknown", actions: [{ why: { template: "config_unreadable" } }] }]);
    // Decision 5: flareplan.yaml names no config, so the question is which one to read.
    const { config: _named, ...rest } = settings;
    expect(run({ config: null, settings: ProjectSettings.parse(rest) })).toMatchObject([{ status: "unknown", actions: [{ why: { template: "config_not_chosen" } }] }]);
  });
});

it.each(["example-bucket", "missing-bucket"])("cannot verify %s from a complete R2 listing without a target", (bucket_name) => {
  const config = withBindings("default", [{ type: "r2", name: "FILES", bucket_name, jurisdiction: "default", remote: false }]);
  expect(find({ config, account: withCoverage("r2.buckets.list", { target: undefined }) }, "default.FILES")).toMatchObject({
    status: "unknown", actions: [{ kind: "refresh_snapshot" }],
  });
});
