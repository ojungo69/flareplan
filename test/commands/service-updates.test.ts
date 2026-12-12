import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { changes } from "../../src/commands/changes.ts";
import { discover } from "../../src/commands/discover.ts";
import type { Fetcher } from "../../src/core/io.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { BOOKING_KV, NOW, PROPOSAL, sandbox } from "../cli/helpers.ts";

const DIR = "https://developers.cloudflare.com/directory/";
const IDX = "https://developers.cloudflare.com/llms.txt";
const PORTFOLIO = "https://www.cloudflare.com/products/";
const CHANGES = "https://developers.cloudflare.com/changelog/";
const BLOG = "https://blog.cloudflare.com/rss/";
const RELEASES = "https://raw.githubusercontent.com/cloudflare/workers-sdk/main/packages/wrangler/CHANGELOG.md";
const req = "REQ-no-double-booking";
const blogItem = (slug: string, title: string) => `<item><title>${title}</title><link>https://blog.cloudflare.com/${slug}/</link><guid>post-${slug}</guid></item>`;
const feed = (items: string) => `<?xml version="1.0"?><rss version="2.0"><channel>${items}</channel></rss>`;
const pages = {
  [PORTFOLIO]: "Compute\n\n[**Example Edge**Sample computing](/products/example-edge/)",
  [IDX]: "## Storage\n- [Workers KV](https://developers.cloudflare.com/kv/llms.txt): Key-value storage",
  [DIR]: "[**Workers KV** Key-value storage](https://developers.cloudflare.com/kv/)",
  [CHANGES]: "[<h2>Sample storage now supports retention</h2>](https://developers.cloudflare.com/changelog/post/2026-12-01-sample-retention/)\n\nA longer retention option is available.\n\n```json\n" + JSON.stringify({ "@type": "BlogPosting", url: CHANGES }) + "\n```",
  [BLOG]: feed(blogItem("sample-launch", "<![CDATA[Announcing Sample Vault]]>") + blogItem("sample-launch", "Duplicate title")),
  [RELEASES]: "# wrangler\n\n## 4.3.0\n\n### Minor Changes\n\n- Add a sample vault binding option.\n\n## 4.2.0\n\n- Improve logging.",
};
let box: Awaited<ReturnType<typeof sandbox>>;
beforeEach(async () => { box = await sandbox(BOOKING_KV); });
afterEach(async () => { await box.cleanup(); });

async function run(cmd: "discover" | "changes", args: string[], listing: Record<string, string> = pages, redirects: Record<string, string> = {}) {
  let raw = "";
  const requests: string[] = [];
  const fetcher: Fetcher = async (url) => {
    requests.push(url.href);
    return { status: Object.hasOwn(listing, url.href) ? 200 : 404, finalUrl: redirects[url.href] ?? url.href, body: listing[url.href] ?? "", contentType: url.href === BLOG ? "application/rss+xml" : "text/markdown" };
  };
  const call = cmd === "discover" ? discover : changes;
  await call([...(cmd === "discover" ? [req] : []), ...args, "--json"], {
    cwd: box.repo, now: NOW, fetcher,
    exec: async () => { throw new Error("unexpected account call"); }, stdout: (s) => { raw += s; },
  });
  const env = Envelope.parse(JSON.parse(raw));
  expect(env.errors).toEqual([]);
  return { raw, env, result: env.results.at(-1) as { updates?: { sources: { source: string; status: string; examined: number; matched: number; items: { id: string; ref: string }[] }[] }; candidates?: unknown[] }, requests };
}

const kvHow = "https://developers.cloudflare.com/kv/concepts/how-kv-works/";
const readDoc = (name: string) => readFileSync(new URL(`../../fixtures/docs/raw/consistency-semantics--${name}.md`, import.meta.url), "utf8");
const originals = {
  ...pages,
  [kvHow]: readDoc("kv-how"),
  "https://developers.cloudflare.com/kv/api/write-key-value-pairs/": readDoc("kv-write"),
  "https://developers.cloudflare.com/d1/best-practices/query-d1/": readDoc("d1-query"),
};

it("reopens a rejected option after the quote disappears and keeps one impact across retries", async () => {
  expect((await box.run(["review", PROPOSAL, "--json"])).env?.ok).toBe(true);
  const original = await run("changes", ["--refresh-sources"], originals);
  expect(original.requests.filter(url => url === kvHow)).toHaveLength(1);
  expect(original.result).toMatchObject({ source_refresh: { checked_at: NOW, facts: expect.arrayContaining([
    expect.objectContaining({ id: "SF-kv-no-atomic", freshness: "current" }),
  ]) } });
  const changed = { ...originals, [kvHow]: "# Revised page\n\nA different claim." };
  const recheck = async () => {
    const update = await run("changes", ["--refresh-sources", "--updates", "--grep", "Vault"], changed);
    expect(update.result.updates!.sources[1]!.matched).toBe(1);
    const impacts = (update.env.results as { id?: string; trigger?: { fact_changed?: string } }[])
      .filter(r => r.trigger?.fact_changed === "SF-kv-no-atomic");
    expect(impacts).toHaveLength(1);
    expect(impacts[0]).toMatchObject({ previous_reason: "単一の勝者を保証できない。", triage: "open" });
    const id = impacts[0]!.id;
    expect(id).toBeTruthy();
    return id;
  };
  const originalImpact = await recheck();
  expect(await recheck()).toBe(originalImpact);
});

it("keeps an unreachable source distinct from a changed cause and asks for a retry", async () => {
  await box.run(["review", PROPOSAL, "--json"]);
  const { result, env } = await run("changes", ["--refresh-sources"], pages);
  expect(result).toMatchObject({ source_refresh: { facts: expect.arrayContaining([
    expect.objectContaining({ id: "SF-kv-no-atomic", freshness: "unavailable" }),
  ]) } });
  expect(env.actions.some(a => a.kind === "fetch_source" && a.blocking.includes("SF-kv-no-atomic"))).toBe(true);
  expect(env.results).not.toContainEqual(expect.objectContaining({ trigger: { fact_changed: "SF-kv-no-atomic" } }));
});

it("does not let another page renew a cited catalog passage even if it repeats the text", async () => {
  await box.run(["review", PROPOSAL, "--json"]);
  const refresh = (url: string) => run("changes", ["--refresh-sources"], originals, { [kvHow]: url });
  const { env, result } = await refresh("https://developers.cloudflare.com/d1/");
  expect(result).toMatchObject({ source_refresh: { facts: expect.arrayContaining([
    expect.objectContaining({ id: "SF-kv-no-atomic", freshness: "unavailable", reason: "source_moved" }),
  ]) } });
  expect(env.results).not.toContainEqual(expect.objectContaining({ trigger: { fact_changed: "SF-kv-no-atomic" } }));
  const recovery = await refresh(kvHow + "#consistency");
  expect(recovery.result).toMatchObject({ source_refresh: { facts: expect.arrayContaining([
    expect.objectContaining({ id: "SF-kv-no-atomic", freshness: "current" }),
  ]) } });
});

it("requests review of a changed context even if the quotation still matches", async () => {
  await box.run(["review", PROPOSAL, "--json"]);
  const shifted = { ...originals, [kvHow]: originals[kvHow].replace("KV is not ideal", "Except for a revised scope, KV is not ideal") };
  const { result, env } = await run("changes", ["--refresh-sources"], shifted);
  expect(result).toMatchObject({ source_refresh: { facts: expect.arrayContaining([
    expect.objectContaining({ id: "SF-kv-no-atomic", freshness: "current", needs_review: true }),
  ]) } });
  expect(env.actions).toContainEqual(expect.objectContaining({ actor: "user", do: { argv: ["flareplan", "facts", "review", "SF-kv-no-atomic"] } }));
  const later = await run("discover", []);
  expect(later.env.actions.some(a => a.why.template === "fact_needs_review")).toBe(true);
});

it("rejects a refresh with --offline before touching a project", async () => {
  const { exit, env } = await box.run(["changes", "--refresh-sources", "--offline", "--json"]);
  expect(exit).toBe(2);
  expect(env?.errors[0]).toMatchObject({ code: "E_VALIDATION", path: "--offline" });
});

it.each(["discover", "changes"] as const)("%s reads independent publication channels and keeps their text out of findings and Actions", async (cmd) => {
  const { env, result, requests } = await run(cmd, ["--updates", "--grep", "VaUlT"]);
  expect(requests.toSorted()).toEqual(Object.keys(pages).toSorted());
  expect(result.updates!.sources.map((s) => [s.source, s.status, s.matched])).toEqual([
    ["changelog", "ok", 0], ["blog", "ok", 1], ["wrangler", "ok", 1],
  ]);
  expect(env.untrusted.map((u) => u.text)).toEqual(expect.arrayContaining(["Announcing Sample Vault", "https://blog.cloudflare.com/sample-launch/"]));
  expect(JSON.stringify([env.results, env.actions])).not.toContain("Sample Vault");
  expect(env.untrusted.some((u) => u.text.includes("Duplicate title"))).toBe(false);
  expect(result.updates!.sources[1]!.items[0]!.id).toMatch(/^sha256:/);
});

it("preserves verified candidates, including when a Blog-only product is found", async () => {
  const bare = await run("discover", []);
  const current = await run("discover", ["--updates"]);
  expect(bare.requests.toSorted()).toEqual([DIR, IDX, PORTFOLIO].toSorted());
  expect(bare.result.updates).toBeUndefined();
  expect(current.result.candidates).toEqual(bare.result.candidates);
});

it("links a matching uncatalogued product to its actual documentation path and the requirement to investigate", async () => {
  const listing = { ...pages, [DIR]: pages[DIR] + "\n[**Sample Vault** Example storage](https://developers.cloudflare.com/storage/sample-vault/)" };
  const { env, result } = await run("discover", ["--grep", "vault"], listing);
  expect(result).toMatchObject({
    selection_scope: { catalog_products: loadCatalog().products.length, directory_entries: 2 },
    directory_matches: { total: 1, items: [{ directory_index: 0, docs_ref: "directory.matches[0].url" }] },
  });
  expect(env.untrusted).toContainEqual({ source: "directory.matches[0].url", provenance: "documented", text: "https://developers.cloudflare.com/storage/sample-vault/" });
  expect(JSON.stringify(result.candidates)).not.toContain("sample-vault");
});

it("retains the healthy channels and offers a retry for invalid or unavailable ones", async () => {
  const { [CHANGES]: removed, ...rest } = pages;
  const { env, result } = await run("discover", ["--updates"], { ...rest, [BLOG]: "<html>not a feed</html>" });
  expect(result.updates!.sources.map((s) => s.status)).toEqual(["unavailable", "unavailable", "ok"]);
  expect(env.actions.filter((a) => a.why.template === "updates.source-unread").map((a) => a.do.argv)).toEqual([
    ["flareplan", "discover", req, "--updates"], ["flareplan", "discover", req, "--updates"],
  ]);
  expect(env.state).toBe("needs_input");
});

it("reports partial coverage for an invalid entry and bounds the visible results", async () => {
  const items = Array.from({ length: 8 }, (_, i) => blogItem("sample-" + i, "Sample " + i)).join("");
  const { result, env } = await run("discover", ["--grep", "sample"], { ...pages, [BLOG]: feed(items + "<item><title>unread</title></item>") });
  const blog = result.updates!.sources[1]!;
  expect(blog).toMatchObject({ status: "partial", examined: 9, matched: 8 });
  expect(blog.items).toHaveLength(5);
  for (const item of blog.items) expect(env.untrusted.some((u) => u.source === item.ref + ".url")).toBe(true);
});

it("reads a deprecated Wrangler release and ignores headings inside examples", async () => {
  const notes = ["# wrangler", "## 4.3.0", "~~~md", "## 99.0.0", "~~~", "## Example", "A sample usage.", "## 3.60.0 [DEPRECATED]", "Use a later version."].join("\n");
  const { result, env } = await run("discover", ["--updates"], { ...pages, [RELEASES]: notes });
  expect(result.updates!.sources[2]).toMatchObject({ status: "ok", examined: 2, matched: 2 });
  expect(env.untrusted.map((u) => u.text)).toContain("Wrangler 3.60.0 DEPRECATED");
  expect(env.untrusted.map((u) => u.text)).not.toContain("Wrangler 99.0.0");
});

it("shows publication dates from the source separately from the time it was checked", async () => {
  const { env } = await run("discover", ["--updates"], {
    ...pages, [CHANGES]: "Dec 1, 2026\n\n" + pages[CHANGES],
    [BLOG]: feed(blogItem("dated", "Sample").replace("</item>", "<pubDate>Tue, 01 Dec 2026 12:00:00 GMT</pubDate></item>")),
  });
  const dates = env.untrusted.filter((u) => u.source.endsWith(".date")).map((u) => u.text);
  expect(dates).toEqual(["Dec 1, 2026", "Tue, 01 Dec 2026 12:00:00 GMT"]);
});

it("counts a bounded release window and a literal search with no match", async () => {
  const notes = Array.from({ length: 501 }, (_, i) => "## 4.0." + (501 - i) + "\nA release.").join("\n");
  const { result } = await run("discover", ["--grep", "never matched"], { ...pages, [RELEASES]: notes });
  expect(result.updates!.sources[2]).toMatchObject({ status: "ok", examined: 500, scan_limited: true, matched: 0, items: [] });
});

it("rejects unsupported RSS declarations while preserving the other results", async () => {
  const { result } = await run("discover", ["--updates"], { ...pages, [BLOG]: "<!DOCTYPE rss>" + feed(blogItem("news", "Sample")).replace(/^<\?xml[^>]*>/, "") });
  expect(result.updates!.sources.map((s) => s.status)).toEqual(["ok", "unavailable", "ok"]);
});

it.each(["changes", "discover"] as const)("%s keeps archive retry flags and the local term out of Actions", async cmd => {
  const { env, result, requests } = await run(cmd, ["--archive", "--archive-page", "2", "--publication-offset", "5", "--grep", "sample vault"]);
  expect(requests).toContain("https://developers.cloudflare.com/changelog/4/");
  expect(result.updates).toMatchObject({ mode: "archive", offset: 5, sources: expect.arrayContaining([expect.objectContaining({ source: "blog", primary_status: "ok", status: "partial", archive: expect.objectContaining({ page: 2 }) })]) });
  const action = env.actions.find(a => a.why.template === "updates.source-unread");
  expect(action?.do.argv).toContain("--archive");
  expect(action?.do.argv).toEqual(expect.arrayContaining(["--archive-page", "2", "--publication-offset", "5"]));
  expect(JSON.stringify(action)).not.toContain("sample vault");
});

it("returns the remainder of each source's five displayed matches for a recent lookup", async () => {
  const items = Array.from({ length: 8 }, (_, i) => blogItem("sample-" + i, "Sample " + i)).join("");
  const { result, env } = await run("discover", ["--grep", "sample", "--publication-offset", "5"], { ...pages, [BLOG]: feed(items) });
  expect(result.updates?.sources[1]).toMatchObject({ matched: 8, next_offset: null });
  expect(env.untrusted.filter(u => u.source.startsWith("updates.blog") && u.source.endsWith(".title")).map(u => u.text)).toEqual(["Sample 5", "Sample 6", "Sample 7"]);
});
