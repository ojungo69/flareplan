import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { fixtureFetcher } from "../../src/collect/sources/fetcher.ts";
import { DIRECTORY_URL } from "../../src/discover/directory.ts";
import { LLMS_URL, PORTFOLIO_URL, productOwnsUrl, readListings, readProductIndex } from "../../src/discover/product-index.ts";

const docs = "https://developers.cloudflare.com";
const now = "2026-12-15T12:00:00.000Z";
const portfolioExample = readFileSync(new URL("../../fixtures/docs/product-index/portfolio-example.md", import.meta.url), "utf8");
const pages = {
  [PORTFOLIO_URL]: portfolioExample,
  [DIRECTORY_URL]: `[**Explorer** Explore your data](${docs}/explorer/)
[**Vault** Nested cold archive storage](${docs}/explorer/vault/)
[**Vault** A different product with the same name](${docs}/other/)`,
  [LLMS_URL]: `# Cloudflare Developer Documentation
## Storage
- [Archive Explorer](${docs}/explorer/llms.txt): Browse hosted data
- [Future Archive](${docs}/future-archive/llms.txt): Retain historical snapshots
- [Alias](${docs}/explorer/llms.txt): Browse hosted data`,
};

it("unites the two Docs sources by their precise root and keeps all product aliases", async () => {
  const index = await readProductIndex(fixtureFetcher(pages), { now });
  expect(index.products.map((p) => p.slug)).toEqual(["explorer", "explorer/vault", "future-archive", "other", "product:example-edge"]);
  expect(index.products[0]).toMatchObject({ name: "Explorer", category: "Storage", aliases: expect.arrayContaining(["Archive Explorer", "Alias"]) });
  expect(index.sources).toMatchObject([
    { source: "directory", status: "ok", origin: "live", entries: 3, as_of: now },
    { source: "llms", status: "ok", origin: "live", entries: 2, as_of: now },
    { source: "portfolio", status: "ok", origin: "live", entries: 1, as_of: now },
  ]);
  const owner = index.products[0]!;
  const nested = index.products[1]!;
  expect(productOwnsUrl(owner, docs + "/explorer/how-to/index.md", index.products)).toBe(true);
  for (const outsider of [docs + "/explorer/vault/guides/", docs + "/explorer-copy/", docs + "/explorer/../other/", docs + "/explorer/%2e%2e/other", docs + "/explorer/?q=x", docs.replace("developers.", "blog.") + "/explorer/"]) {
    expect(productOwnsUrl(owner, outsider, index.products), outsider).toBe(false);
  }
  expect(productOwnsUrl(nested, docs + "/explorer/vault/guides/", index.products)).toBe(true);
});

it("labels only the failed source as a dated fallback while preserving a live new product", async () => {
  const index = await readProductIndex(fixtureFetcher({ [LLMS_URL]: pages[LLMS_URL]!, [PORTFOLIO_URL]: portfolioExample }), { now });
  expect(index.sources[0]).toMatchObject({ status: "unavailable", origin: "packaged_snapshot", as_of: "2026-12-12", checked_at: now });
  expect(index.sources[1]).toMatchObject({ status: "ok", origin: "live" });
  expect(index.products.find((p) => p.slug === "future-archive")).toMatchObject({ description: "Retain historical snapshots" });
  expect(index.products.find((p) => p.slug === "containers")?.description).toBeTruthy();
});

it("treats an unrecognized layout or a redirect to a different index as unread", async () => {
  const index = await readProductIndex(async (url) => ({
    status: 200, contentType: "text/markdown", finalUrl: LLMS_URL,
    body: url.href === LLMS_URL ? "# No recognized listings" : pages[DIRECTORY_URL],
  }), { now });
  expect(index.sources.map((s) => s.status)).toEqual(["unavailable", "unavailable", "unavailable"]);
  expect(index.products).toHaveLength(new Set(index.products.map((p) => p.slug)).size);
});

it("labels a partially parseable source and folds index.md and relative product roots", async () => {
  const partial = {
    [PORTFOLIO_URL]: portfolioExample,
    [DIRECTORY_URL]: `[**Alias** The Directory name](${docs}/future-archive/index.md)`,
    [LLMS_URL]: `## Storage
- [Future Archive](/future-archive/llms.txt): Retain snapshots
- [Unrelated](https://example.invalid/explorer/llms.txt): Not a product
- [Traversal](${docs}/explorer/../escape/llms.txt): Not a product
- [Private](${docs}/private/llms.txt?key=x): Not a product`,
  };
  const index = await readProductIndex(fixtureFetcher(partial), { now });
  expect(index.products.map((p) => p.slug)).toEqual(["future-archive", "product:example-edge"]);
  expect(index.sources[1]).toMatchObject({ status: "partial", entries: 1, skipped: 3, origin: "live" });
});

it("treats malformed Directory entries as an incomplete read and excludes fenced examples", async () => {
  const directory = `[**Real** A listed product](${docs}/real/)
[**Outside** Broken listing](https://example.invalid/missing/)
\`\`\`md
[**Example** This is an example, not a listing](${docs}/inside-code/)
\`\`\``;
  const index = await readProductIndex(fixtureFetcher({ ...pages, [DIRECTORY_URL]: directory }), { now });
  expect(index.sources[0]).toMatchObject({ status: "partial", entries: 1, skipped: 1 });
  expect(index.products.map((p) => p.slug)).not.toContain("inside-code");
});

it("marks the Directory partial when recognizable cards use a new prefix layout", async () => {
  const directory = [
    `[**Example** Documented overview](${docs}/example/)`,
    `[    **Access** Updated spacing](${docs}/access/)`,
    `[\n    **Other** Updated spacing](${docs}/other/)`,
  ].join("\n");
  const index = await readProductIndex(fixtureFetcher({ ...pages, [DIRECTORY_URL]: directory }), { now });
  expect(index.sources[0]).toMatchObject({ status: "partial", entries: 1, skipped: 2 });
});

it("keeps an unparsed plain product card from certifying a complete Directory", async () => {
  const directory = [
    `[**Existing** Product overview](${docs}/existing/)`,
    `[Future Offering — Process event records](${docs}/future-offering/)`,
    "[*Future Engine* Product overview](/future-engine/)",
    "[Skip to content](#main-content)",
  ].join("\n");
  const index = await readProductIndex(fixtureFetcher({ ...pages, [DIRECTORY_URL]: directory }), { now });
  expect(index.sources[0]).toMatchObject({ status: "partial", entries: 1, skipped: 2 });
});

it("distinguishes an HTTP status from an unreadable layout and transport failure", async () => {
  const partial = await readProductIndex(async (url) => {
    if (url.href === DIRECTORY_URL) return { status: 403, contentType: "text/plain", body: "", finalUrl: url.href };
    throw new Error("unavailable");
  }, { now });
  expect(partial.sources.map((source) => source.reason)).toEqual(["http_status", "fetch_failed", "fetch_failed"]);
});

it("separates a commercial offering from a same-name docs family and restricts its source to the exact commercial page", async () => {
  const url = "https://www.cloudflare.com/products/";
  const portfolio = "## Storage\n[ **Explorer**Keep cold snapshots](/products/explorer/)\n[**Other**Other product](https://www.cloudflare.com/products/other/)\n[**Foreign**External](https://example.invalid/products/foreign/)\n[**Deep**Nested](/products/explorer/admin/)";
  const index = await readProductIndex(fixtureFetcher({ ...pages, [url]: portfolio }), { now });
  expect(index.sources[2]).toMatchObject({ source: "portfolio", status: "partial", entries: 2, skipped: 2, origin: "live" });
  const marketed = index.products.find(p => p.slug === "product:explorer")!;
  expect(marketed).toMatchObject({ kind: "commercial", name: "Explorer", category: "Storage", description: "Keep cold snapshots" });
  const manual = index.products.find(p => p.slug === "explorer")!;
  expect(manual).toMatchObject({ kind: "documentation" });
  expect(productOwnsUrl(marketed, url + "explorer/", index.products)).toBe(true);
  for (const elsewhere of [manual.url, url, url + "other/", url + "explorer/admin/", url + "explorer/?ref=x"]) {
    expect(productOwnsUrl(marketed, elsewhere, index.products)).toBe(false);
  }
  expect(productOwnsUrl(manual, url + "explorer/", index.products)).toBe(false);
});

it("retains a factual commercial snapshot without its sales copy when the portfolio is unreadable", async () => {
  const index = await readProductIndex(fixtureFetcher({ ...pages, [PORTFOLIO_URL]: "" }), { now });
  expect(index.sources[2]).toMatchObject({ source: "portfolio", status: "unavailable", origin: "packaged_snapshot", as_of: "2026-12-12", source_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(index.products.find(p => p.slug === "product:r2")).toMatchObject({ name: "R2", description: "" });
});

it("accepts the selected commercial product's same-slug canonical redirect for an approved source without allowing that route as input", async () => {
  const { fetchSourcePage } = await import("../../src/collect/sources/fetcher.ts");
  const { productSourceFetcher } = await import("../../src/discover/product-source.ts");
  const start = PORTFOLIO_URL + "example-edge/";
  const end = "https://www.cloudflare.com/application-services/products/example-edge/";
  const requests: string[] = [];
  let target = end;
  const owners = new Map([[start, new Set(["product:example-edge"])]]);
  const checked = productSourceFetcher(async (u) => {
    requests.push(u.href);
    return u.href === PORTFOLIO_URL ? fixtureFetcher(pages)(u) : { status: 200, finalUrl: target, body: "# Edge\n\nA verified passage.", contentType: "text/markdown" };
  }, now, owners);
  await expect(fetchSourcePage(checked, start)).resolves.toMatchObject({ body: expect.stringContaining("verified passage") });
  const before = requests.length;
  await expect(fetchSourcePage(checked, end)).rejects.toMatchObject({ code: "E_FETCH_DENIED" });
  expect(requests).toHaveLength(before);
  target = "https://www.cloudflare.com/application-services/products/different/";
  await expect(fetchSourcePage(checked, start)).rejects.toThrow();
});

it("skips a large malformed llms listing and still reads indented entries with and without a description", () => {
  const spaces = " ".repeat(64 * 1024);
  const body = [
    "## Research",
    spaces + "- [Malformed](/discard/llms.txt)" + spaces + "unexpected suffix",
    spaces + "* [Future Archive](https://developers.cloudflare.com/future-archive/llms.txt)" + spaces + ":  Historical records  ",
    "- [Plain](/plain/llms.txt)  ",
    "- [Embedded separator](/discard/llms.txt): first\u2028second",
  ].join("\n");
  expect(readListings("llms", body)).toEqual({
    skipped: 2,
    rows: [
      { slug: "future-archive", name: "Future Archive", description: "Historical records", category: "Research" },
      { slug: "plain", name: "Plain", description: "", category: "Research" },
    ],
  });
});
