import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Catalog } from "../../src/core/schema/model.ts";
import type { SourceFact } from "../../src/core/schema/records.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { loadLexicon } from "../../src/discover/lexicon.ts";
import { readProductIndex } from "../../src/discover/product-index.ts";
import { localQuery, searchProducts } from "../../src/discover/product-search.ts";

const read = (rel: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8"));
const seed = new Map((read("catalog/facts.seed.json") as SourceFact[]).map((f) => [f.id, f]));
const catalog = loadCatalog();
const claim = (product: string, capability: string) => catalog.products.find((p) => p.id === product)?.capabilities.find((c) => c.capability === capability);

// The 18 ids P1 shipped: fixtures and requirement files cite them, so none may be renamed or dropped.
const P1_CAPABILITIES = [
  "sql-relational", "key-value", "object-storage", "strong-consistency", "atomic-conditional-write", "single-winner",
  "multi-statement-transaction", "per-entity-serialization", "async-messaging", "at-least-once-delivery", "dead-letter",
  "durable-multistep-execution", "scheduled-execution", "vector-similarity-search", "managed-retrieval", "ai-inference",
  "external-db-acceleration", "agent-memory",
];

describe("catalog", () => {
  it("keeps the original products and P1 capability IDs as the reviewed catalog grows", () => {
    expect(catalog.products.map((p) => p.id).sort()).toEqual(
      [
        "agent-memory", "ai-gateway", "ai-search", "artifacts", "basin-catalog", "basin-pipelines", "basin-sql",
        "browser-run", "cloudflare-one/access-controls/policies", "containers", "d1", "durable-objects", "dynamic-workers",
        "email-service", "flagship", "hyperdrive", "images", "k2", "kv", "load-balancing", "pages", "queues", "r2", "sandbox", "spectrum", "stream", "tunnel", "turnstile",
        "vectorize", "waiting-room", "web-search", "workers", "workers-ai", "workflows",
      ],
    );
    const ids = catalog.capabilities.map((c) => c.id);
    for (const id of P1_CAPABILITIES) expect(ids).toContain(id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("makes every capability claim cite at least one existing seed fact", () => {
    const claims = catalog.products.flatMap((p) => p.capabilities);
    expect(claims.length).toBeGreaterThan(10);
    for (const c of claims) {
      expect(c.fact_ids.length, `${c.product}/${c.capability}`).toBeGreaterThan(0);
      for (const id of c.fact_ids) expect(seed.has(id), `${id} in ${c.product}/${c.capability}`).toBe(true);
    }
  });

  it("cites only existing facts in gaps and status, and only known capability ids", () => {
    const known = new Set(catalog.capabilities.map((c) => c.id));
    for (const p of catalog.products) {
      for (const id of p.status.fact_ids) expect(seed.has(id), `${id} status of ${p.id}`).toBe(true);
      for (const g of p.gaps ?? []) {
        expect(known.has(g.capability), `${p.id} gap ${g.capability}`).toBe(true);
        for (const id of g.fact_ids) expect(seed.has(id), `${id} gap of ${p.id}`).toBe(true);
      }
      for (const c of p.capabilities) {
        expect(c.product).toBe(p.id);
        expect(known.has(c.capability), `${p.id} claim ${c.capability}`).toBe(true);
      }
    }
  });

  it("takes availability only from explicit status facts", () => {
    const status = (id: string) => catalog.products.find((p) => p.id === id)!.status;
    expect(status("vectorize")).toEqual({ value: "generally-available", fact_ids: ["SF-status-vectorize"] });
    expect(status("artifacts")).toEqual({ value: "generally-available", fact_ids: ["SF-status-artifacts"] });
    expect(status("agent-memory")).toEqual({ value: "private-beta", fact_ids: ["SF-status-agent-memory"] });
    expect(status("k2")).toEqual({ value: "beta", fact_ids: ["SF-plan-k2"] });
    const basin = ["basin-sql", "basin-pipelines", "basin-catalog"];
    for (const id of basin) expect(status(id)).toEqual({ value: "generally-available", fact_ids: ["SF-status-" + id] });
    const runtimes = ["sandbox", "containers"];
    for (const id of runtimes) expect(status(id)).toEqual({
      value: "generally-available", fact_ids: ["SF-status-containers-sandboxes"],
    });
    expect(status("web-search")).toEqual({ value: "beta", fact_ids: ["SF-status-web-search"] });
    const known = ["vectorize", "artifacts", "agent-memory", "k2", "web-search", ...basin, ...runtimes];
    for (const p of catalog.products.filter(p => !known.includes(p.id))) expect(p.status.value).toBe("unknown");
  });

  it("states the spec §10 conditions as conditions, not as unconditional claims", () => {
    for (const [product, capability] of [
      ["d1", "strong-consistency"],
      ["d1", "multi-statement-transaction"],
      ["d1", "single-winner"],
      ["d1", "atomic-conditional-write"],
      ["durable-objects", "per-entity-serialization"],
      ["durable-objects", "single-winner"],
      ["r2", "single-winner"],
      ["r2", "atomic-conditional-write"],
    ] as const) {
      expect(claim(product, capability)?.condition, `${product}/${capability}`).toEqual(expect.any(String));
    }
    expect(claim("d1", "strong-consistency")?.fact_ids).toEqual(expect.arrayContaining(["SF-d1-replica-lag", "SF-d1-sessions-sequential"]));
    expect(claim("d1", "multi-statement-transaction")?.fact_ids).toEqual(expect.arrayContaining(["SF-d1-no-interactive-tx", "SF-d1-batch-atomic"]));
    expect(claim("durable-objects", "per-entity-serialization")?.fact_ids).toEqual(expect.arrayContaining(["SF-do-cooperative", "SF-do-gates"]));
    expect(claim("r2", "single-winner")?.fact_ids).toContain("SF-r2-conditional-write");
  });

  it("claims cron, managed retrieval and agent memory only on their verified facts, with their conditions", () => {
    expect(claim("workers", "scheduled-execution")).toMatchObject({ condition: expect.stringContaining("Cron Triggers"), fact_ids: ["SF-workers-cron-triggers"] });
    expect(claim("ai-search", "managed-retrieval")?.fact_ids).toEqual(["SF-ai-search-managed-retrieval", "SF-status-ai-search"]);
    expect(claim("agent-memory", "agent-memory")).toMatchObject({ condition: expect.stringContaining("Private beta"), fact_ids: ["SF-agent-memory-durable", "SF-status-agent-memory"] });
    for (const id of ["SF-workers-cron-triggers", "SF-ai-search-managed-retrieval", "SF-agent-memory-durable"]) expect(seed.get(id)?.review, id).toBe("reviewed");
  });

  it("cites isolated execution separately from running an existing image", () => {
    expect(claim("containers", "isolated-code-execution")).toBeUndefined();
    expect(claim("containers", "container-image-runtime")?.fact_ids).toContain("SF-containers-existing-image");
    for (const id of ["sandbox", "dynamic-workers"]) {
      expect(claim(id, "isolated-code-execution")?.fact_ids).toContain(`SF-${id}-isolation`);
    }
    expect(claim("email-service", "transactional-email")?.condition).toMatch(/beta/i);
    expect(claim("email-service", "inbound-email")?.condition).not.toMatch(/beta/i);
  });

  it("requires evidence about visitor checks for form verification", () => {
    const ids = claim("turnstile", "form-bot-check")!.fact_ids;
    expect(ids.some(id => /automated traffic/.test(seed.get(id)!.quote))).toBe(true);
  });

  it("gives KV no single-winner or atomic claim and records why", () => {
    expect(claim("kv", "single-winner")).toBeUndefined();
    expect(claim("kv", "atomic-conditional-write")).toBeUndefined();
    const kv = catalog.products.find((p) => p.id === "kv")!;
    expect(kv.gaps?.find((g) => g.capability === "single-winner")?.fact_ids).toEqual(["SF-kv-no-atomic", "SF-kv-last-write-wins"]);
  });

  it("keeps the optional gaps field optional in the schema", () => {
    const fixture = read("fixtures/schema/Catalog.json");
    expect(Catalog.safeParse(fixture).success).toBe(true);
    expect(Catalog.safeParse({ ...fixture, products: [{ ...catalog.products[0]!, gaps: [{ capability: "x", reason: "y", fact_ids: [] }] }] }).success).toBe(false);
  });
});

describe("lexicon", () => {
  it("has an entry for every capability and no unknown capability", () => {
    expect(Object.keys(loadLexicon()).sort()).toEqual(catalog.capabilities.map((c) => c.id).sort());
    for (const [id, w] of Object.entries(loadLexicon())) expect(w.en.length + w.ja.length, id).toBeGreaterThan(1);
  });

  it("retrieves a catalog provider in the first five listings for each packaged expression", async () => {
    const index = await readProductIndex(async () => { throw new Error("offline"); }, { offline: true, now: "2026-12-12T00:00:00Z" });
    for (const [id, words] of Object.entries(loadLexicon())) {
      const providers = catalog.products.filter(p => p.capabilities.some(c => c.capability === id));
      for (const term of new Set([...words.en, ...words.ja])) {
        const top = searchProducts(index.products, localQuery(term)).slice(0, 5);
        expect(providers.some(p => top.some(row => row.url === p.docs_url)), term).toBe(true);
      }
    }
  });
});

it("keeps Japanese terms searchable if a refinement has no packaged translations", () => {
  const terms = localQuery("新しい要求", caps => { caps.add("project-new-job"); });
  expect(terms.capabilities.has("project-new-job")).toBe(true);
  expect(terms.hints.size).toBe(0);
});
