import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { digest, digestText } from "../../src/core/canonical.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import type { SourceFact } from "../../src/core/schema/records.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { applyProductLinks, linkProductFact, readProductLinks, unlinkProductFact } from "../../src/discover/project-catalog.ts";

const product = "example-family/example-tool";
const capability = "project-isolated-execution";
const now = "2026-12-12T03:30:00.000Z";
const sentence = "Each job receives an isolated runtime.";
function revised(f: SourceFact): SourceFact {
  const { revision: _old, ...content } = f;
  return { ...f, revision: digest(content) };
}
const fact: SourceFact = revised({
  kind: "SourceFact", schema_version: 1, id: "SF-example-runtime", revision: digest("revision"), parent_revision: null,
  updated_at: now, updated_by: "flareplan", url: `https://developers.cloudflare.com/${product}/isolation/`,
  section: "Runtime", quote: sentence, context: sentence, claim: sentence, applies_to: "documented runtime",
  fetched_at: now, context_digest: digestText(sentence), quote_digest: digestText(sentence), freshness: "current",
  needs_review: false, suspicious_content: false, review: "unreviewed", origin: "added",
});
let base: string;
let root: StateRoot;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-product-link-")));
  vi.stubEnv("FLAREPLAN_HOME", join(base, "home"));
  await mkdir(join(base, "repo"));
  root = await resolveStateRoot({ repo: join(base, "repo") });
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(base, { recursive: true, force: true }); });

it("preserves a reviewed link only for this checkout and the exact current evidence", async () => {
  const link = { product, capability, fact: fact.id };
  const later = "2026-12-13T00:00:00.000Z";
  await linkProductFact(root, link, fact, now);
  await linkProductFact(root, link, fact, later);
  const links = await readProductLinks(root);
  expect(links).toHaveLength(1);
  expect(links[0]!.reviewed_at).toBe(now);
  const current = applyProductLinks(links, new Map([[fact.id, revised({ ...fact, fetched_at: later })]]));
  expect(current.products.find(p => p.id === product)?.capabilities[0]).toMatchObject({ capability, fact_ids: [fact.id] });
  expect(current.project_evidence?.[0]).toMatchObject({ ...link, state: "current" });
  for (const changed of [{ ...fact, freshness: "unavailable" as const }, { ...fact, context_digest: digest("moved") }, { ...fact, needs_review: true }]) {
    const view = applyProductLinks(links, new Map([[fact.id, changed]]));
    expect(view.products.find(p => p.id === product)?.capabilities ?? []).toEqual([]);
    expect(view.project_evidence?.[0]?.state).not.toBe("current");
  }
  expect(loadCatalog().products.some(p => p.id === product)).toBe(false);
  await unlinkProductFact(root, link);
  expect(await readProductLinks(root)).toEqual([]);
});

it("binds the approval to the actual passage, its heading and the recorded scope", async () => {
  const link = { product, capability, fact: fact.id };
  await linkProductFact(root, link, fact, now);
  const links = await readProductLinks(root);
  for (const fields of [{ quote: "A different statement." }, { context: "A different surrounding passage." },
    { section: "Other conditions" }, { applies_to: "Only on the enterprise plan." }]) {
    const changed = revised({ ...fact, ...fields });
    const view = applyProductLinks(links, new Map([[fact.id, changed]]));
    expect(view.products.find(p => p.id === product)?.capabilities).toEqual([]);
  }
  const unverifiedRevision = { ...fact, review: "reviewed" as const };
  expect(applyProductLinks(links, new Map([[fact.id, unverifiedRevision]])).project_evidence?.[0]?.state).toBe("fact_inactive");
  await expect(linkProductFact(root, link, revised({ ...fact, quote: "A changed quote." }), now)).rejects.toMatchObject({ code: "E_VALIDATION" });
});

it("keeps a known offering-stage passage out of feature evidence even under a different fact ID", async () => {
  const quote = "Vectorize is now Generally Available";
  const stage = revised({ ...fact, url: "https://developers.cloudflare.com/vectorize/", quote, context: quote, quote_digest: digestText(quote), context_digest: digestText(quote) });
  await expect(linkProductFact(root, { product: "vectorize", capability, fact: stage.id }, stage, now)).rejects.toMatchObject({ code: "E_VALIDATION" });
  const alternate = revised({ ...stage, url: stage.url + "index.md" });
  await expect(linkProductFact(root, { product: "vectorize", capability, fact: alternate.id }, alternate, now)).rejects.toMatchObject({ code: "E_VALIDATION" });
});

it("keeps concurrent registrations and fails closed on unreadable private state", async () => {
  await Promise.all(["project-exports", "project-history"].map(cap => linkProductFact(root, { product, capability: cap, fact: fact.id }, fact, now)));
  expect(await readProductLinks(root)).toHaveLength(2);
  const path = join(root.privateDir, "product-evidence.json");
  const valid = await readFile(path, "utf8");
  await writeFile(path, "{");
  await expect(readProductLinks(root)).rejects.toMatchObject({ code: "E_VALIDATION" });
  await expect(unlinkProductFact(root, { product, capability, fact: fact.id })).rejects.toMatchObject({ code: "E_VALIDATION" });
  expect(await readFile(path, "utf8")).toBe("{");
  expect(JSON.parse(valid).links).toHaveLength(2);
});
