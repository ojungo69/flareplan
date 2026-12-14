import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CodeSnapshot } from "../../src/core/schema/code.ts";
import { type Binding, ProjectConfig } from "../../src/core/schema/config.ts";
import { DiscoverResult, type Model } from "../../src/core/schema/model.ts";
import { Requirement, type SourceFact } from "../../src/core/schema/records.ts";
import { tiedFacts } from "../../src/protocol/packet.ts";
import { loadInheritanceTable } from "../../src/collect/config/inheritance.ts";
import { HOME_PATH_REASON, normalizeConfig } from "../../src/collect/config/normalize.ts";
import type { RawConfigRead } from "../../src/collect/config/read.ts";
import { digestText } from "../../src/core/canonical.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { discover, productsInUse } from "../../src/discover/discover.ts";

const read = (rel: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8"));
const fx = (name: string) => read(`fixtures/schema/${name}.json`);
const seed = new Map((read("catalog/facts.seed.json") as SourceFact[]).map((f) => [f.id, f]));

const kv: Binding = { type: "kv", name: "BOOKINGS", id: "0000000000000000000000000000000a", remote: false };
const d1: Binding = { type: "d1", name: "DB", database_id: "00000000-0000-4000-8000-0000000000d1", database_name: "bookings", migrations_dir: null, remote: false };

function configWith(bindings: Binding[], over: Partial<ProjectConfig> = {}): ProjectConfig {
  const base = ProjectConfig.parse(fx("ProjectConfig"));
  return ProjectConfig.parse({ ...base, environments: [{ ...base.environments[0]!, bindings, queue_consumers: [], unresolved: [] }], ...over });
}

function model(over: Partial<Model> = {}): Model {
  const config = over.config === undefined ? configWith([]) : over.config;
  return {
    settings: fx("ProjectSettings"),
    config,
    code: { ...(fx("CodeSnapshot") as CodeSnapshot), facts: [], scope: { examined: [], not_examined: [] } },
    account: null,
    requirements: [],
    decisions: [],
    facts: new Map(seed),
    catalog: loadCatalog(),
    inheritance: fx("InheritanceTable"),
    now: "2026-12-06T12:00:00.000Z",
    ...over,
  };
}

function req(input: Record<string, unknown> = {}): Requirement {
  const base = Requirement.parse(fx("Requirement"));
  return Requirement.parse({ ...base, input: { ...base.input, ...input } });
}

const by = (r: DiscoverResult, key: string) => r.candidates.find((c) => c.key === key)!;

describe("discover", () => {
  it("leaves a declared but explicitly refused feature open on a shared service", () => {
    const denied = "browser-automation";
    const capabilities = [denied, "browser-page-export"];
    const input = req({ title: "Capture", statement: "No browser automation. Take a screenshot.", capabilities });
    const result = discover(input, model());
    expect(result.capabilities).toEqual(capabilities);
    expect(by(result, "minimal-change")).toMatchObject({
      products: ["browser-run"], satisfies: ["browser-page-export"], unverified: [denied],
    });
    const only = discover(req({ ...input.input, capabilities: [denied] }), model());
    expect(by(only, "minimal-change")).toMatchObject({ products: [], satisfies: [], unverified: [denied] });
  });

  it.each(["Review integrations.", "Do not search the public web."])(
    "keeps a required web search route conditional in %s", statement => {
      const result = discover(req({ title: "", statement, capabilities: ["web-search-routing"] }), model());
      const plan = by(result, "minimal-change");
      expect(result.capabilities).toEqual(["web-search-routing"]);
      expect(plan.unverified).toContain("web-search-routing");
      expect(plan.satisfies).not.toContain("web-search-routing");
      if (statement.startsWith("Do not")) expect(plan.products).toEqual([]);
      else expect(plan.products).toEqual(expect.arrayContaining(["web-search", "ai-gateway"]));
    });

  it.each([
    ["Create a custom TCP proxy with a Worker origin.", "custom-tcp-proxy"],
    ["Use a TCP reverse proxy for SSH on port 22.", "custom-tcp-proxy"],
    ["Publish a local web service. We cannot operate a connector.", "public-http-tunnel"],
    ["No browser automation. Create a screenshot.", "browser-automation"],
  ])("keeps guesses within scope for %s", (statement, excluded) => {
    const result = discover(req({ title: "", statement, capabilities: [] }), model());
    expect(result.capabilities).not.toContain(excluded);
    expect(result.candidates.flatMap(c => c.satisfies)).not.toContain(excluded);
  });

  it("keeps a request unresolved rather than adding an explicitly refused dependency", () => {
    const statement = "Search the public web. We cannot use AI Gateway.";
    for (const capabilities of [[], ["public-web-search"]]) {
      const result = discover(req({ title: "", statement, capabilities }), model());
      expect(result.capabilities).toEqual(["public-web-search"]);
      expect(by(result, "minimal-change").unverified).toContain("public-web-search");
      expect(result.candidates.flatMap(c => c.products)).not.toContain("ai-gateway");
    }
  });

  it("requires a delivery target before attributing object events to an existing bucket", () => {
    const r2: Binding = { type: "r2", name: "MEDIA", bucket_name: "sample-media", jurisdiction: "default", remote: false };
    const result = discover(req({ capabilities: ["object-event-notifications"] }), model({ config: configWith([r2]) }));
    expect(by(result, "status-quo")).toMatchObject({ products: ["r2"], satisfies: [], unverified: ["object-event-notifications"] });
    expect(by(result, "minimal-change")).toMatchObject({ products: ["r2", "queues"], satisfies: ["object-event-notifications"] });
  });
  it.each([
    ["public-web-search", ["web-search", "ai-gateway"], "SF-search-through-gateway", true],
    ["object-event-notifications", ["r2", "queues"], "SF-row-queues", false],
    ["iceberg-analytics", ["basin-sql", "basin-catalog", "r2"], "", false],
  ] as const)("includes required intermediaries for %s and verifies their evidence", (ability, products, specific, beta) => {
    const m = model();
    const input = req({ capabilities: [ability] });
    const result = discover(input, m);
    const minimal = result.candidates.find(c => c.kind === "minimal-change")!;
    expect(result.capabilities).toEqual([ability]);
    expect(minimal.products).toEqual(expect.arrayContaining([...products]));
    const id = specific || m.catalog.products.find(p => p.id === "r2")!.capabilities.find(c => c.capability === "object-storage")!.fact_ids[0]!;
    expect(minimal.facts.find(f => f.capability === ability)?.fact_ids).toContain(id);
    if (beta) expect(minimal.unverified).toContain(ability);
    const facts = new Map(m.facts);
    facts.delete(id);
    const missing = discover(input, model({ facts })).candidates.find(c => c.kind === "minimal-change")!;
    expect(missing.satisfies).not.toContain(ability);
    expect(missing.unverified).toContain(ability);
  });

  it.each([
    ["AI が書いたコードを隔離して実行する", "sandbox", "isolated-code-execution"],
    ["Run untrusted code in an isolated environment", "dynamic-workers", "isolated-code-execution"],
    ["既存のコンテナイメージを使いたい", "containers", "container-image-runtime"],
    ["Generate a PDF from a web page", "browser-run", "browser-page-export"],
    ["画像をリサイズして小さくしたい", "images", "image-transformation"],
    ["Deliver on-demand video", "stream", "video-streaming"],
    ["フォームを bot から守りたい", "turnstile", "form-bot-check"],

    ["受信メールを処理する", "email-service", "inbound-email"],
  ])("finds a documented lead and a condition for %s", (statement, product, capability) => {
    const r = discover(req({ title: "", statement, capabilities: [] }), model());
    expect(r.capabilities).toContain(capability);
    const option = r.candidates.find(c => c.products.includes(product) && c.satisfies.includes(capability));
    expect(option?.facts).toContainEqual({ capability, fact_ids: expect.arrayContaining([expect.stringMatching(/^SF-/)]) });
    expect(option?.conditions).toContainEqual(expect.objectContaining({ capability, product, condition: expect.any(String) }));
  });

  it("keeps a beta feature separate from the rest of the same service", () => {
    const r = discover(req({ title: "", statement: "Send an order confirmation email, then process incoming email", capabilities: [] }), model());
    const option = by(r, "minimal-change");
    expect(option.products).toEqual(["email-service"]);
    expect(option.satisfies).toEqual(["inbound-email"]);
    expect(option.unverified).toEqual(["transactional-email"]);
    expect(option.facts).toContainEqual({ capability: "transactional-email", fact_ids: ["SF-email-service-outbound"] });
  });

  it("retains a send_email binding without treating it as an inbound email route", () => {
    const read: RawConfigRead = { value: { name: "worker", send_email: [{ name: "MAIL" }] }, lineOf: () => 1, errors: [], dynamic: [] };
    const config = ProjectConfig.parse(normalizeConfig(read, "wrangler.jsonc", "wrangler-jsonc", loadInheritanceTable(), digestText("mail")));
    const m = model({ config });
    const capabilities = ["inbound-email", "transactional-email"];
    const need = req({ capabilities, semantics: { source_of_truth: "external" } });
    expect(productsInUse(m)).toEqual(["email-service"]);
    const result = discover(need, m);
    for (const key of ["status-quo", "keep-external"]) {
      const current = by(result, key);
      expect(current).toMatchObject({ satisfies: [], unverified: capabilities, missing: [] });
      expect(current.conditions).toContainEqual(expect.objectContaining({ capability: "inbound-email", condition: expect.stringContaining("send_email") }));
    }
    const minimal = by(result, "minimal-change");
    expect(minimal).toMatchObject({ products: ["email-service"], satisfies: ["inbound-email"], unverified: ["transactional-email"] });
    expect(minimal.conditions).toContainEqual(expect.objectContaining({
      capability: "inbound-email", condition: expect.stringMatching(/Email Routing.*top-level.*addresses.*email\(\)/),
    }));
    expect(minimal.conditions?.some(c => c.condition.includes("binding is missing"))).toBe(false);
    expect(minimal.facts).toContainEqual({ capability: "inbound-email", fact_ids: ["SF-email-service-inbound"] });
    m.facts.set("SF-email-service-inbound", { ...m.facts.get("SF-email-service-inbound")!, freshness: "stale" });
    expect(discover(need, m).candidates.every(c => c.satisfies.length === 0)).toBe(true);
  });

  it("does not use send_email as proof of an unrelated project capability on the same service", () => {
    const capability = "project-mail-archive";
    const m = model({ config: configWith([{ type: "other", name: "MAIL", config_key: "send_email[0]", remote: false }]) });
    m.catalog = { ...m.catalog, products: m.catalog.products.map(p => p.id !== "email-service" ? p : {
      ...p, capabilities: [...p.capabilities, { product: p.id, capability, condition: "Enable archiving.", fact_ids: ["SF-email-service-inbound"] }],
    }) };
    const result = discover(req({ capabilities: [capability], semantics: { external_writers: ["archive"] } }), m);
    for (const key of ["status-quo", "keep-external"]) {
      expect(by(result, key)).toMatchObject({ satisfies: [], unverified: [capability] });
    }
    expect(by(result, "minimal-change").satisfies).toEqual([capability]);
  });

  it.each(["Separate repositories that standard Git clients can clone", "Git 互換のリポジトリをプロジェクトごとに用意したい"])("finds a verified service from the need without naming a product: %s", (statement) => {
    const r = discover(req({ title: "", statement, capabilities: [] }), model());
    expect(r.capabilities).toContain("git-compatible-repositories");
    const minimal = by(r, "minimal-change");
    expect(minimal.products).toContain("artifacts");
    expect(minimal.satisfies).toContain("git-compatible-repositories");
    expect(minimal.facts).toContainEqual({ capability: "git-compatible-repositories", fact_ids: ["SF-artifacts-git-client"] });
    expect(r).toMatchObject({ product_availability: [{ product: "artifacts", recorded_stage: "generally-available", facts: [{ id: "SF-status-artifacts", freshness: "current", active: true }] }] });
  });

  it.each(["SF-artifacts-git-client", "SF-status-artifacts"])("recognizes an existing Artifacts binding and withholds the capability when %s goes stale", (id) => {
    const need = req({ capabilities: ["git-compatible-repositories"] });
    const m = model({ config: configWith([{ type: "other", name: "REPOS", config_key: "artifacts", remote: false }]) });
    expect(by(discover(need, m), "status-quo").satisfies).toContain("git-compatible-repositories");
    expect([...tiedFacts(m, ["artifacts"], "git-compatible-repositories")]).toEqual(["SF-artifacts-git-client"]);
    m.facts.set(id, { ...m.facts.get(id)!, freshness: "stale" });
    const changed = discover(need, m);
    const sq = by(changed, "status-quo");
    expect(sq.unverified).toContain("git-compatible-repositories");
    expect(sq.satisfies).not.toContain("git-compatible-repositories");
    const stageFreshness = id === "SF-status-artifacts" ? "stale" : "current";
    expect(changed).toMatchObject({ product_availability: [{ product: "artifacts", facts: [{ id: "SF-status-artifacts", freshness: stageFreshness }] }] });
  });
  it("always returns status-quo and minimal-change, even with no capability", () => {
    const r = discover(req({ capabilities: [], title: "x", statement: "y" }), model());
    expect(r.capabilities).toEqual([]);
    expect(r.candidates.map((c) => c.kind)).toEqual(["status-quo", "minimal-change"]);
  });

  it("marks a KV-only design as missing single-winner, citing the KV facts", () => {
    const r = discover(req(), model({ config: configWith([kv]) }));
    const sq = by(r, "status-quo");
    expect(sq.products).toEqual(["kv"]);
    expect(sq.missing).toEqual(["single-winner", "atomic-conditional-write"]);
    expect(sq.satisfies).toEqual([]);
    expect(sq.facts.find((f) => f.capability === "single-winner")?.fact_ids).toEqual(["SF-kv-no-atomic", "SF-kv-last-write-wins"]);
  });

  it("offers D1, Durable Objects and R2 as alternatives for a KV-only design, each with its conditions", () => {
    const r = discover(req(), model({ config: configWith([kv]) }));
    expect(by(r, "minimal-change").products).toEqual(["kv", "d1"]);
    expect(r.candidates.filter((c) => c.kind === "new-service").map((c) => c.key)).toEqual(["add-r2", "add-durable-objects"]);
    for (const c of r.candidates.filter((c) => c.kind !== "status-quo")) {
      expect(c.satisfies).toEqual(["single-winner", "atomic-conditional-write"]);
      expect(c.missing).toEqual([]);
      expect(c.facts.every((f) => f.fact_ids.length > 0)).toBe(true);
      // The caveat travels with the claim: no candidate presents a conditional claim as unconditional.
      expect(c.conditions?.map((x) => x.capability)).toEqual(expect.arrayContaining(["single-winner"]));
    }
    const doCond = by(r, "add-durable-objects").conditions!.find((c) => c.capability === "single-winner")!;
    expect(doCond.condition).toContain("await");
    expect(by(r, "add-r2").conditions!.find((c) => c.capability === "single-winner")!.condition).toContain("If-None-Match");
  });

  it("marks status-quo missing:[] when the current products already meet the requirement (case 03)", () => {
    const r = discover(req(), model({ config: configWith([d1]) }));
    const sq = by(r, "status-quo");
    expect(sq).toMatchObject({ products: ["d1"], satisfies: ["single-winner", "atomic-conditional-write"], missing: [], unverified: [] });
    expect(sq.facts.find((f) => f.capability === "single-winner")?.fact_ids).toContain("SF-d1-conditional-update");
    expect(sq.conditions?.find((c) => c.capability === "single-winner")?.condition).toContain("one conditional UPDATE");
    // Nothing is missing, so no new product is proposed.
    expect(r.candidates.map((c) => c.kind)).toEqual(["status-quo", "minimal-change"]);
    expect(by(r, "minimal-change").products).toEqual(["d1"]);
  });

  it("does not count set-aside evidence even if its recorded freshness is current", () => {
    const facts = new Map(seed);
    for (const id of ["SF-d1-conditional-update", "SF-kv-no-atomic"]) {
      facts.set(id, { ...facts.get(id)!, freshness: "current", set_aside: {
        at: "2026-12-06T12:00:00.000Z", kept: "SF-kv-last-write-wins", reason: "superseded",
      } });
    }
    const found = (binding: Binding) => by(discover(req(), model({ config: configWith([binding]), facts })), "status-quo");
    expect(found(d1).unverified).toContain("single-winner");
    expect(found(kv).unverified).toContain("single-winner");
  });

  it("confirms no product in use while an environment is not read: it may bind other products (PR #19, C8)", () => {
    const base = configWith([kv]);
    const config = ProjectConfig.parse({ ...base, environments: [{ ...base.environments[0]!, unresolved: [{ key: "env", reason: HOME_PATH_REASON }] }] });
    const sq = by(discover(req({ capabilities: ["key-value"] }), model({ config })), "status-quo");
    expect(sq.satisfies).not.toContain("key-value");
    expect(sq.unverified).toContain("key-value");
    // With every environment read, the product in use is confirmed.
    expect(by(discover(req({ capabilities: ["key-value"] }), model({ config: base })), "status-quo").satisfies).toContain("key-value");
  });

  it("confirms no product in use while a spread at the top level may set env (delta review of PR #19, C4)", () => {
    const read: RawConfigRead = { value: { name: "w", kv_namespaces: [{ binding: "KV", id: "0000000000000000000000000000000a" }] }, lineOf: () => 1, errors: [], dynamic: [{ path: "", line: 1, kept: ["kv_namespaces"] }] };
    const config = normalizeConfig(read, "cloudflare.config.ts", "cloudflare-config-ts", loadInheritanceTable(), digestText("x"));
    const sq = by(discover(req({ capabilities: ["key-value"] }), model({ config })), "status-quo");
    expect(sq.satisfies).not.toContain("key-value");
    expect(sq.unverified).toContain("key-value");
  });

  it("does not call a capability missing when the configuration could not be read", () => {
    const r = discover(req(), model({ config: null }));
    const sq = by(r, "status-quo");
    expect(sq.missing).toEqual([]);
    expect(sq.unverified).toEqual(["single-winner", "atomic-conditional-write"]);
    const dynamic = discover(req(), model({ config: configWith([kv], { dynamic: [{ path: "kv_namespaces", line: 3 }] }) }));
    expect(by(dynamic, "status-quo").missing).toEqual([]);
    expect(by(dynamic, "status-quo").unverified).toHaveLength(2);
  });

  it("uses the declared capabilities, and the lexicon only when none are declared", () => {
    const text = { title: "Booking", statement: "When two customers book at the same moment, exactly one wins." };
    expect(discover(req({ ...text, capabilities: ["ai-inference"] }), model()).capabilities).toEqual(["ai-inference"]);
    expect(discover(req({ ...text, capabilities: [] }), model()).capabilities).toEqual(["single-winner"]);
  });

  it("keeps a capability nobody claims or denies unverified, not missing", () => {
    // Every capability has a claimant in the shipped catalog, so this one silences the Workers cron claim.
    const catalog = loadCatalog();
    const silent = { ...catalog, products: catalog.products.map((p) => ({ ...p, capabilities: p.capabilities.filter((c) => c.capability !== "scheduled-execution") })) };
    const r = discover(req({ capabilities: ["scheduled-execution"] }), model({ config: configWith([d1]), catalog: silent }));
    expect(by(r, "status-quo").missing).toEqual([]);
    expect(by(r, "status-quo").unverified).toEqual(["scheduled-execution"]);
    expect(by(r, "status-quo").facts).toEqual([{ capability: "scheduled-execution", fact_ids: [] }]);
    expect(by(r, "minimal-change").unverified).toEqual(["scheduled-execution"]);
    expect(r.candidates.map((c) => c.kind)).toEqual(["status-quo", "minimal-change"]);
  });

  it("keeps the Agent Memory claim unverified while the product is in private beta, citing the status fact", () => {
    const r = discover(req({ capabilities: ["agent-memory"] }), model({ config: configWith([kv]) }));
    const c = by(r, "minimal-change");
    expect(c.products).toContain("agent-memory");
    expect([c.satisfies, c.unverified, c.missing]).toEqual([[], ["agent-memory"], []]);
    expect(c.facts).toEqual([{ capability: "agent-memory", fact_ids: ["SF-agent-memory-durable", "SF-status-agent-memory"] }]);
  });

  it("reports declared capabilities as declared and lexicon guesses as guessed", () => {
    const text = { title: "Booking", statement: "When two customers book at the same moment, exactly one wins." };
    expect(discover(req({ ...text, capabilities: ["single-winner"] }), model()).capabilities_source).toBe("declared");
    expect(discover(req({ ...text, capabilities: [] }), model()).capabilities_source).toBe("guessed");
  });

  it("rejects declared capability ids outside the vocabulary instead of dropping or guessing", () => {
    const text = { title: "Booking", statement: "exactly one wins at the same moment" };
    expect(() => discover(req({ ...text, capabilities: ["single-winer"] }), model())).toThrow(/E_VALIDATION|capabilit/i);
    try {
      discover(req({ ...text, capabilities: ["single-winer", "ai-inference"] }), model());
      expect.unreachable();
    } catch (e) {
      expect((e as { info: unknown }).info).toMatchObject({ did_you_mean: ["single-winner"] });
    }
  });

  it.each([
    ["English", { title: "No double booking", statement: "When two customers book at the same moment, exactly one wins." }],
    ["Japanese", { title: "二重予約の防止", statement: "同時に予約が来ても、1件だけ成功する。" }],
  ])("goes from a text-only %s requirement to D1 and Durable Objects candidates on a KV design", (_n, text) => {
    const r = discover(req({ ...text, capabilities: [] }), model({ config: configWith([kv]) }));
    expect(r.capabilities).toEqual(["single-winner"]);
    expect(by(r, "status-quo").missing).toEqual(["single-winner"]);
    const products = r.candidates.flatMap((c) => c.products);
    expect(products).toEqual(expect.arrayContaining(["d1", "durable-objects"]));
  });

  it("does not call anything missing when part of the repo was not examined", () => {
    const code = { ...(fx("CodeSnapshot") as CodeSnapshot), facts: [], scope: { examined: [], not_examined: [{ item: "src/generated", reason: "too_large" as const }] } };
    const sq = by(discover(req(), model({ config: configWith([kv]), code })), "status-quo");
    expect(sq.missing).toEqual([]);
    expect(sq.unverified).toEqual(["single-winner", "atomic-conditional-write"]);
  });

  it("does not treat a product bound in only one environment as status quo", () => {
    const base = configWith([kv]);
    const config = ProjectConfig.parse({ ...base, environments: [base.environments[0]!, { ...base.environments[0]!, name: "staging", bindings: [kv, d1] }] });
    const sq = by(discover(req(), model({ config })), "status-quo");
    expect(sq.products).toEqual(["kv"]);
    expect(sq.missing).toEqual([]);
  });

  it("an unexamined item or dynamic config part keeps the alternatives on the list, only marked unverified", () => {
    const r = discover(req(), model({ config: configWith([kv], { dynamic: [{ path: "kv_namespaces", line: 3 }] }) }));
    expect(by(r, "minimal-change").products.length).toBeGreaterThan(by(r, "status-quo").products.length);
    expect(r.candidates.some((c) => c.kind === "new-service")).toBe(true);
    expect(by(r, "status-quo").missing).toEqual([]);
  });

  it.each([[d1, "SF-d1-conditional-update"], [kv, "SF-kv-no-atomic"]] as const)("withholds both claims and gaps when the context of a current quote needs review", (binding, id) => {
    const facts = new Map(seed);
    facts.set(id, { ...facts.get(id)!, freshness: "current", needs_review: true });
    const current = by(discover(req({ capabilities: ["single-winner"] }), model({ config: configWith([binding]), facts })), "status-quo");
    expect(current).toMatchObject({ satisfies: [], missing: [], unverified: ["single-winner"] });
  });

  it("a claim whose fact is no longer current is unverified, not satisfied", () => {
    const stale = new Map(seed);
    stale.set("SF-d1-conditional-update", { ...seed.get("SF-d1-conditional-update")!, freshness: "stale" } as SourceFact);
    const ask = req({ capabilities: ["atomic-conditional-write"] });
    expect(by(discover(ask, model({ config: configWith([d1]) })), "status-quo").satisfies).toEqual(["atomic-conditional-write"]);
    const sq = by(discover(ask, model({ config: configWith([d1]), facts: stale })), "status-quo");
    expect(sq.satisfies).toEqual([]);
    expect(sq.unverified).toEqual(["atomic-conditional-write"]);
  });

  it.each(["stale", "conflict", "missing", "empty"])("does not establish a gap with %s evidence", (state) => {
    const id = "SF-kv-eventual-60s";
    const facts = new Map(seed);
    const base = loadCatalog();
    const catalog = state === "empty" ? {
      ...base,
      products: base.products.map((p) => p.id === "kv" ? {
        ...p, gaps: p.gaps?.map((g) => g.capability === "strong-consistency" ? { ...g, fact_ids: [] } : g),
      } : p),
    } : base;
    if (state === "missing") facts.delete(id);
    else if (state !== "empty") facts.set(id, { ...seed.get(id)!, freshness: state } as SourceFact);
    const sq = by(discover(req({ capabilities: ["strong-consistency"] }), model({ config: configWith([kv]), facts, catalog })), "status-quo");
    expect(sq).toMatchObject({ missing: [], unverified: ["strong-consistency"] });
  });

  it.each(["stale", "missing"])("plans current alternatives when D1 evidence is %s", (state) => {
    const id = "SF-d1-conditional-update";
    const facts = new Map(seed);
    if (state === "missing") facts.delete(id);
    else facts.set(id, { ...seed.get(id)!, freshness: "stale" });
    const r = discover(req({ capabilities: ["single-winner"] }), model({ config: configWith([d1]), facts }));
    expect(by(r, "status-quo").unverified).toEqual(["single-winner"]);
    expect(by(r, "minimal-change")).toMatchObject({ products: ["d1", "r2"], satisfies: ["single-winner"] });
    expect(by(r, "add-durable-objects").satisfies).toEqual(["single-winner"]);
  });

  it("one product's documented gap does not make a capability missing while another chosen product has none", () => {
    const hd: Binding = { type: "other", name: "HD", config_key: "hyperdrive[0]", remote: false };
    const ask = req({ capabilities: ["multi-statement-transaction"] });
    expect(by(discover(ask, model({ config: configWith([kv]) })), "status-quo").missing).toEqual(["multi-statement-transaction"]);
    const sq = by(discover(ask, model({ config: configWith([kv, hd]) })), "status-quo");
    expect(sq.missing).toEqual([]);
    expect(sq.unverified).toEqual(["multi-statement-transaction"]);
  });

  it("covers two missing capabilities with a combination, preferring products that close most", () => {
    const r = discover(req({ capabilities: ["single-winner", "vector-similarity-search"] }), model({ config: configWith([kv]) }));
    expect(by(r, "minimal-change").products).toEqual(["kv", "d1", "vectorize"]);
    expect(by(r, "minimal-change").missing).toEqual([]);
  });

  it("keeps a claim that rests only on a beta product in unverified, with the status fact", () => {
    const catalog = loadCatalog();
    const beta = { ...catalog, products: catalog.products.map((p) => (p.id === "vectorize" ? { ...p, status: { value: "private-beta" as const, fact_ids: ["SF-status-agent-memory"] } } : p)) };
    const r = discover(req({ capabilities: ["vector-similarity-search"] }), model({ config: configWith([kv]), catalog: beta }));
    const c = by(r, "minimal-change");
    expect(c.satisfies).toEqual([]);
    expect(c.unverified).toEqual(["vector-similarity-search"]);
    expect(c.facts[0]?.fact_ids).toContain("SF-status-agent-memory");
  });

  it("adds keep-external only when the requirement has an external system, and never claims its capabilities", () => {
    expect(discover(req(), model({ config: configWith([d1]) })).candidates.some((c) => c.kind === "keep-external")).toBe(false);
    const r = discover(req({ semantics: { source_of_truth: "external" }, capabilities: ["external-db-acceleration", "single-winner"] }), model({ config: configWith([d1]) }));
    const ext = by(r, "keep-external");
    expect(ext.products).toEqual(["d1", "hyperdrive"]);
    expect(ext.satisfies).toEqual(["external-db-acceleration", "single-winner"]);
    const other = discover(req({ semantics: { external_writers: ["billing-system"] }, capabilities: ["scheduled-execution"] }), model({ config: configWith([]) }));
    expect(by(other, "keep-external").unverified).toEqual(["scheduled-execution"]);
    expect(by(other, "keep-external").missing).toEqual([]);
  });

  it("lists Directory products the catalog lacks, and nothing when no Directory was given", () => {
    const dir = [
      { slug: "agent-lee", name: "Agent Lee", url: "https://developers.cloudflare.com/agent-lee/" },
      { slug: "d1", name: "D1", url: "https://developers.cloudflare.com/d1/" },
    ];
    expect(discover(req(), model(), dir).unclassified_products).toEqual([{ slug: "agent-lee", name: "Agent Lee" }]);
    expect(discover(req(), model()).unclassified_products).toEqual([]);
  });

  it("returns a value that passes the DiscoverResult schema", () => {
    const r = discover(req(), model({ config: configWith([kv]) }));
    expect(DiscoverResult.safeParse(r).success).toBe(true);
  });
});

describe("productsInUse", () => {
  it("recognizes directly declared service bindings without guessing the SDK behind a Durable Object", () => {
    const bindings = ["browser", "images", "stream", "worker_loaders[0]", "send_email[0]"].map((config_key, i): Binding => ({
      type: "other", config_key, name: "B" + i, remote: false,
    }));
    const config = configWith([...bindings, { type: "durable_object", name: "DO", class_name: "Room", script_name: null }]);
    expect(productsInUse(model({ config })).sort()).toEqual(["browser-run", "durable-objects", "dynamic-workers", "email-service", "images", "stream"]);
  });

  it("reads bindings, queue consumers, other config keys and code facts, in catalog order", () => {
    const base = configWith([d1, { type: "other", name: "HD", config_key: "hyperdrive[0]", remote: false }]);
    const config = ProjectConfig.parse({
      ...base,
      environments: [{ ...base.environments[0]!, queue_consumers: [{ queue: "jobs", max_retries: null, dead_letter_queue: null }] }],
    });
    const code = { ...(fx("CodeSnapshot") as CodeSnapshot), facts: [{ kind: "do.class", key: "do.class:src/a.ts#Room", class_name: "Room", uses_block_concurrency: false, loc: { file: "src/a.ts", line: 1, column: 1 } }] } as unknown as CodeSnapshot;
    // A Durable Object class in the code that no environment binds is not in use.
    expect(productsInUse(model({ config, code }))).toEqual(["d1", "queues", "hyperdrive"]);
    expect(productsInUse(model({ config: null, code }))).toEqual(["durable-objects"]);
  });

  it("a code fact adds a product only when every environment binds it (D1 bound in staging alone stays out)", () => {
    const base = configWith([kv]);
    const config = ProjectConfig.parse({ ...base, environments: [base.environments[0]!, { ...base.environments[0]!, name: "staging", bindings: [kv, d1] }] });
    const code = { ...(fx("CodeSnapshot") as CodeSnapshot), facts: [{ kind: "d1.statement", key: "d1.statement:src/a.ts#f" }] } as unknown as CodeSnapshot;
    expect(productsInUse(model({ config, code }))).toEqual(["kv"]);
    const sq = by(discover(req(), model({ config, code })), "status-quo");
    expect(sq.satisfies).toEqual([]);
  });
});
