import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../../src/cli.ts";
import type { Fetcher } from "../../src/core/io.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { loadModel } from "../../src/core/engine.ts";
import { FlareplanError } from "../../src/core/errors.ts";
import { openLedger, type Ledger } from "../../src/core/ledger.ts";
import { syncFacts } from "../../src/collect/sources/facts.ts";
import { tiedFacts } from "../../src/protocol/packet.ts";
import { BOOKING_KV, NOW, PROPOSAL, sandbox, type Sandbox } from "../cli/helpers.ts";

let sb: Sandbox;
const req = "REQ-no-double-booking";
const slug = "example-family/isolated-jobs";
const cap = "project-isolated-jobs";
const docs = "https://developers.cloudflare.com/";
const page = docs + slug + "/runtime/";
const sales = "https://www.cloudflare.com/products/";
const salesPage = sales + "training/";
const quote = "Each workload starts in a separate runtime.";
const parent = "example-family";
let currentPage: string;
let redirect: string;
const reads: string[] = [];
const fetcher: Fetcher = async url => {
  reads.push(url.href);
  const pages = new Map([
    [docs + "directory/", `[**Example Family** Public tools](${docs}${parent}/)\n[**Example Jobs** Isolated job processing](${docs}${slug}/)`],
    [docs + "llms.txt", `## Compute\n- [Example Jobs](${docs}${slug}/llms.txt): Isolated job processing`],
    [page, currentPage],
    [docs + slug + "/llms.txt", "# Page index\n\n" + quote],
    [sales, "## Security\n[**Training**Test offering](/products/training/)"],
    [salesPage, "# Training\n\n" + quote],
  ]);
  return { status: pages.has(url.href) ? 200 : 404, contentType: "text/markdown", body: pages.get(url.href) ?? "", finalUrl: url.href === page ? redirect : url.href };
};
async function call(args: string[], read: Fetcher = fetcher) {
  let raw = "";
  await main([...args, "--json"], { cwd: sb.repo, now: NOW, stdout: s => { raw += s; }, fetcher: read, exec: async () => { throw new Error("offline"); } });
  return Envelope.parse(JSON.parse(raw));
}
const condition = "Only on the training plan.";
const addArgs = ["sources", "add", page, "--key", "example-isolation", "--quote", quote, "--claim", "Jobs are isolated.", "--applies-to", condition];
async function addExample() {
  const added = await call(addArgs);
  expect(added.errors).toEqual([]);
  return (added.results[0] as { id: string }).id;
}
const bind = (product: string, fact: string) => ["catalog", "link", product, "--capability", cap, "--fact", fact];
beforeEach(async () => {
  sb = await sandbox(BOOKING_KV);
  currentPage = "# Runtime\n\n" + quote;
  redirect = page;
});
afterEach(async () => { vi.restoreAllMocks(); await sb.cleanup(); });

it("keeps an unfamiliar project capability open, then carries its reviewed product evidence through proposal and packet lookup", async () => {
  expect((await call(["req", "answer", req, "Q-capabilities", "--value", cap])).errors).toEqual([]);
  const root = await resolveStateRoot({ repo: sb.repo });
  const gap = await call(["discover", req]);
  expect(gap.actions.some(a => a.why.template === "discover.project-evidence-needed" && a.done_when.includes("reviewed"))).toBe(true);
  const fact = await addExample();
  expect(tiedFacts(await loadModel(root, { now: NOW }), [slug], cap).size).toBe(0);
  vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
  expect((await call(bind(slug, fact))).errors).toEqual([]);
  const discovered = await call(["discover", req]);
  const result = discovered.results[0];
  expect(result).toMatchObject({
    candidates: expect.arrayContaining([expect.objectContaining({ kind: "minimal-change", products: expect.arrayContaining([slug]), satisfies: [cap],
      conditions: expect.arrayContaining([{ product: slug, capability: cap, condition }]) })]),
    project_evidence: [expect.objectContaining({ product: slug, capability: cap, fact, state: "current", applies_to: condition })],
  });
  expect(discovered.untrusted).toContainEqual(expect.objectContaining({ text: condition }));
  expect(JSON.stringify(discovered.actions)).not.toContain(condition);
  expect((await call(["proposal", "new", req, "--key", "runtime-comparison"])).errors).toEqual([]);
  const saved = JSON.parse(await readFile(join(sb.repo, ".flareplan/inputs/proposals/runtime-comparison.json"), "utf8"));
  const option = saved.candidates.find((c: { kind: string }) => c.kind === "minimal-change");
  expect(option.claims[0].evidence).toContainEqual({ fact });
  expect(tiedFacts(await loadModel(root, { now: NOW }), [slug], cap)).toEqual(new Set([fact]));
  const reviewFile = join(sb.repo, PROPOSAL);
  const proposal = JSON.parse(await readFile(reviewFile, "utf8"));
  const selected = proposal.candidates.find((c: { key: string }) => c.key === proposal.selected);
  selected.products = [slug];
  selected.claims[0].evidence = [{ fact }];
  await writeFile(reviewFile, JSON.stringify(proposal));
  const recorded = await call(["review", reviewFile]);
  expect(recorded.errors).toEqual([]);
  const decision = (recorded.results[0] as { decision: { id: string } }).decision.id;
  const packets = await call(["review", "--packet", decision]);
  expect(packets.results).toContainEqual(expect.objectContaining({ packet: expect.objectContaining({
    candidate: expect.objectContaining({ key: selected.key }),
    project_evidence: [expect.objectContaining({ product: slug, capability: cap, fact, applies_to: condition, claim: "Jobs are isolated." })],
  }) }));
  expect(packets.untrusted).toContainEqual(expect.objectContaining({ text: condition }));
  expect(JSON.stringify(packets.actions)).not.toContain(condition);
  currentPage = "# Runtime\n\nThe published text has changed.";
  expect((await call(["sources", "sync"])).errors).toEqual([]);
  expect(tiedFacts(await loadModel(root, { now: NOW }), [slug], cap).size).toBe(0);
  const changed = await call(["discover", req]);
  expect(changed.results[0]).toMatchObject({ project_evidence: [expect.objectContaining({ fact, state: "fact_inactive" })] });
  expect(changed.actions.some(a => a.why.template === "discover.review-project-evidence")).toBe(true);
  expect((await call(["catalog", "unlink", slug, "--capability", cap, "--fact", fact])).errors).toEqual([]);
  expect((await call(["discover", req])).errors).toEqual([]);
});

it("refuses redirected or differently owned pages, an altered quote, and automated approval", async () => {
  const fact = await addExample();
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: false }));
  expect((await call(bind(slug, fact))).errors[0]?.code).toBe("E_NEEDS_TTY");
  stdin.mockRestore();
  vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
  expect((await call(bind(parent, fact))).errors[0]?.code).toBe("E_VALIDATION");
  redirect = docs + "another-product/runtime/";
  expect((await call(bind(slug, fact))).errors).not.toHaveLength(0);
  redirect = page;
  currentPage = "# Runtime\n\nThe quote has been removed.";
  expect((await call(bind(slug, fact))).errors[0]?.code).toBe("E_VALIDATION");
});

it("reopens check and next only after the selected must has lost its last cited project capability link", async () => {
  expect((await call(["req", "answer", req, "Q-capabilities", "--value", cap])).errors).toEqual([]);
  vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
  const first = await addExample();
  const extraFact = async (key: string) => {
    const added = await call(["sources", "add", page, "--key", key, "--quote", quote, "--claim", "Jobs have separate runtimes."]);
    expect(added.errors).toEqual([]);
    return (added.results[0] as { id: string }).id;
  };
  const second = await extraFact("second-runtime");
  const other = await extraFact("other-option");
  for (const fact of [first, second, other]) expect((await call(bind(slug, fact))).errors).toEqual([]);
  const reviewFile = join(sb.repo, PROPOSAL);
  const proposal = JSON.parse(await readFile(reviewFile, "utf8"));
  const selected = proposal.candidates.find((c: { key: string }) => c.key === proposal.selected);
  selected.products = [slug];
  selected.claims[0].evidence = [{ fact: first }, { fact: second }, { fact: "SF-kv-no-atomic" }];
  proposal.candidates[0].claims[0].evidence.push({ fact: other });
  await writeFile(reviewFile, JSON.stringify(proposal));
  const reviewed = await call(["review", reviewFile]);
  expect(reviewed.errors).toEqual([]);
  const decision = (reviewed.results[0] as { decision: { id: string } }).decision.id;
  const unlink = async (fact: string) => {
    expect((await call(["catalog", "unlink", slug, "--capability", cap, "--fact", fact])).errors).toEqual([]);
  };
  const check = { rule: "evidence.integrity", subject: decision, freshness: "current", provenance: "observed" };
  expect((await call(["check"])).results).toContainEqual(expect.objectContaining({ ...check, status: "pass" }));
  await unlink(first);
  expect((await call(["check"])).results).toContainEqual(expect.objectContaining({ ...check, status: "pass" }));
  await unlink(second);
  const open = await call(["check"]);
  expect(open.results).toContainEqual(expect.objectContaining({ ...check, status: "unknown" }));
  const action = open.actions.find(a => a.why.template === "selected_project_capability_unverified");
  expect(action?.blocking).toEqual(expect.arrayContaining([decision, req]));
  expect((await call(["next", "--for", req])).actions).toContainEqual(expect.objectContaining({ id: action!.id }));
  expect((await call(bind(slug, second))).errors).toEqual([]);
  expect((await call(["check"])).results).toContainEqual(expect.objectContaining({ ...check, status: "pass" }));
  expect((await call(["next", "--for", req])).actions.some(a => a.id === action!.id)).toBe(false);
});

it("links a commercial offering to its own sale-page quote and preserves the separate product identity", async () => {
  vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
  const added = await call(["sources", "add", salesPage, "--key", "training-isolation", "--quote", quote, "--claim", "The training runtime is isolated."]);
  expect(added.errors).toEqual([]);
  const fact = (added.results[0] as { id: string }).id;
  expect((await call(bind("product:training", fact))).errors).toEqual([]);
  const model = await loadModel(await resolveStateRoot({ repo: sb.repo }), { now: NOW });
  expect(model.catalog.products.find(p => p.id === "product:training")?.docs_url).toBe(salesPage);
  expect(tiedFacts(model, ["product:training"], cap)).toEqual(new Set([fact]));
  expect(tiedFacts(model, ["training"], cap)).toEqual(new Set());
  expect((await call(bind(slug, fact))).errors[0]?.code).toBe("E_VALIDATION");
});

it("rechecks both the page and its ownership indexes on a concurrent sync retry", async () => {
  vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
  const fact = await addExample();
  expect((await call(bind(slug, fact))).errors).toEqual([]);
  const ledger = await openLedger(await resolveStateRoot({ repo: sb.repo }));
  redirect = docs + "another-product/runtime/";
  const racing: Ledger = { ...ledger, writeBatch: (async (...args: Parameters<Ledger["writeBatch"]>) => {
    if (redirect !== page) {
      redirect = page;
      throw new FlareplanError("E_REVISION_CONFLICT");
    }
    return ledger.writeBatch(...args);
  }) as Ledger["writeBatch"] };
  reads.length = 0;
  const rows = await syncFacts(racing, fetcher, NOW);
  expect(rows).toContainEqual(expect.objectContaining({ id: fact, freshness: "current" }));
  for (const url of [page, docs + "directory/", docs + "llms.txt"]) expect(reads.filter(u => u === url)).toHaveLength(2);
});

it("rechecks the source product on sync and refuses a product index as capability evidence", async () => {
  vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
  const indexFact = await call(["sources", "add", docs + slug + "/llms.txt", "--key", "example-index", "--quote", quote, "--claim", "Product listing"]);
  expect(indexFact.errors).toEqual([]);
  expect((await call(bind(slug, (indexFact.results[0] as { id: string }).id))).errors[0]?.code).toBe("E_VALIDATION");
  const fact = await addExample();
  expect((await call(bind(slug, fact))).errors).toEqual([]);
  redirect = docs + "separate-product/runtime/";
  const synced = await call(["sources", "sync"]);
  expect(synced.results).toContainEqual(expect.objectContaining({ id: fact, freshness: "unavailable" }));
  expect(synced.actions).toContainEqual(expect.objectContaining({ why: { template: "source.product-scope", params: {} } }));
  const links = await call(["catalog", "links"]);
  expect(links.results).toContainEqual(expect.objectContaining({ fact, state: "fact_inactive" }));
  expect(links.actions.length).toBeGreaterThan(0);
  expect((await call(addArgs)).errors).not.toHaveLength(0);
  const separate = await call(["sources", "add", page, "--key", "separate-fact", "--quote", quote, "--claim", "A separately recorded passage."]);
  expect(separate.errors).toEqual([]);
  const separateId = (separate.results[0] as { id: string }).id;
  const indexSource = await call(["sources", "add", docs + "llms.txt", "--key", "ordinary-index-source", "--quote", "Compute", "--claim", "The index has a compute heading."]);
  expect(indexSource.errors).toEqual([]);
  reads.length = 0;
  const checked = await call(["sources", "sync"]);
  expect(checked.results).toContainEqual(expect.objectContaining({ id: fact, freshness: "unavailable" }));
  expect(checked.results).toContainEqual(expect.objectContaining({ id: separateId, freshness: "current" }));
  expect(reads.filter(url => url === page)).toHaveLength(1);
  expect(reads.filter(url => url === docs + "directory/")).toHaveLength(1);
  expect(reads.filter(url => url === docs + "llms.txt")).toHaveLength(1);
  expect((await call(["catalog", "links"])).results).toContainEqual(expect.objectContaining({ fact, state: "fact_inactive" }));
});


it("refuses approval if a source sync changes the fact while the product page is being verified", async () => {
  vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
  const fact = await addExample();
  const racing: Fetcher = async url => {
    const response = await fetcher(url);
    if (url.href === page) {
      currentPage = "# Runtime\n\nUpdated terms.";
      expect((await call(["sources", "sync"])).errors).toEqual([]);
    }
    return response;
  };
  const outcome = await call(bind(slug, fact), racing);
  expect(outcome.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT" });
  expect((await call(["catalog", "links"])).results).toEqual([]);
});
