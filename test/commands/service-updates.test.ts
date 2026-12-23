import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { changes } from "../../src/commands/changes.ts";
import { discover } from "../../src/commands/discover.ts";
import type { Fetcher } from "../../src/core/io.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { BOOKING_KV, NOW, PROPOSAL, sandbox } from "../cli/helpers.ts";
import { seedDecision } from "../protocol/helpers-15b.ts";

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

function announcement(n: number, title: string, body: string) {
  return `Dec 7, 2026\n\n[<h2>${title}</h2>](${CHANGES}post/2026-12-07-case-${n}/)\n\n${body}\n\n`;
}

const prior = Array.from({ length: 6 }, (_, i) => announcement(i, "Separate work " + i, "A new form.")).join("");
const example = () => ({ ...box, home: join(box.base, "home"), root: () => resolveStateRoot({ repo: box.repo }) });
const end = "\n\n```json\n" + JSON.stringify({ "@type": "BlogPosting", url: CHANGES }) + "\n```";
const coverage = {
  ...pages,
  [DIR]: pages[DIR] + "\n[**D1** SQL database](https://developers.cloudflare.com/d1/)",
  [CHANGES]: prior + announcement(7, "New prices and limits", "[D1](https://developers.cloudflare.com/d1/)") +
    announcement(8, "Now generally available", "[Workers KV](https://developers.cloudflare.com/kv/)") + end,
  [BLOG]: feed(blogItem("unlisted", "Introducing a new option for conditional writes")),
};

it("reviews saved choices, deferred alternatives and new approaches beyond the normal news window", async () => {
  const { decision } = await seedDecision(example(), { decision: { status: "accepted" } });
  const { result, env, requests } = await run("changes", ["--updates"], coverage);
  expect(result.updates?.sources[0]!.items).toHaveLength(5);
  expect(result).toMatchObject({ decision_updates: {
    decisions: 1, history_complete: false,
    sources: [
      { source: "changelog", matched: 2, next_offset: null, items: [
        { decision: decision.id, decision_status: "accepted", selected: ["d1"], rejected: [], review_topics: ["pricing", "limits"], timing: "future_date" },
        { decision: decision.id, selected: [], rejected: ["kv"], review_topics: ["availability"] },
      ] },
      { source: "blog", matched: 1, items: [{ decision: decision.id, selected: [], rejected: [], capabilities: ["atomic-conditional-write"] }] },
      { source: "wrangler", matched: 0 },
    ],
  } });
  const priced = env.untrusted.find(u => u.text === "New prices and limits");
  expect(result).toMatchObject({ decision_updates: { sources: [{ items: [{ title_ref: priced?.source }, {}] }, {}, {}] } });
  expect(JSON.stringify(result)).not.toContain("New prices and limits");
  expect(env.actions).toContainEqual(expect.objectContaining({ kind: "review_decision", why: expect.objectContaining({ template: "changes.review-update" }) }));
  expect(JSON.stringify(env.actions)).not.toContain("New prices and limits");
  expect(requests.filter(url => url === CHANGES)).toHaveLength(1);
  expect(requests.join(" ")).not.toContain("booking");
  const plain = await run("changes", [], coverage);
  expect(plain.result).not.toHaveProperty("decision_updates");
  expect(plain.env.results.slice(0, -1)).toEqual(env.results.slice(0, -1));
});

it("paginates decision matches separately, respects search terms and excludes inactive decisions", async () => {
  const { decision } = await seedDecision(example());
  await seedDecision(example(), { key: "retired", decision: { status: "superseded" } });
  const articles = Array.from({ length: 6 }, (_, i) => blogItem("article-" + i, "D1 adds a new index mode " + i)).join("");
  const live = { ...coverage, [BLOG]: feed(articles) };
  const first = await run("changes", ["--updates", "--grep", "index mode"], live);
  expect(first.result).toMatchObject({ decision_updates: { decisions: 1, sources: [
    { matched: 0 }, { source: "blog", matched: 6, next_offset: 5 }, { matched: 0 },
  ] } });
  const rest = await run("changes", ["--updates", "--grep", "index mode", "--publication-offset", "5"], live);
  expect(rest.result).toMatchObject({ decision_updates: { sources: [{ matched: 0 }, {
    source: "blog", next_offset: null, items: [{ decision: decision.id, decision_status: "proposed", selected: ["d1"] }],
  }, { matched: 0 }] } });
  const last = rest.env.untrusted.find(u => u.text.endsWith("mode 5") && !u.source.startsWith("updates."));
  expect(rest.result).toMatchObject({ decision_updates: { sources: [{}, { items: [{ title_ref: last?.source }] }, {}] } });
  expect(rest.requests.join(" ")).not.toContain("mode");
});

it("leaves coverage open when a feed is unavailable and does not attribute a passing reference to a decision", async () => {
  await seedDecision(example());
  const live = { ...coverage, [BLOG]: "missing", [CHANGES]: prior + announcement(8, "Experimental mode", "Also see [D1](https://developers.cloudflare.com/d1/).") + end };
  const { result, env } = await run("changes", ["--updates"], live);
  expect(result).toMatchObject({ decision_updates: { sources: [
    { source: "changelog", matched: 0 }, { source: "blog", status: "unavailable", items: [] }, { matched: 0 },
  ] } });
  expect(env.actions.some(a => a.why.template === "updates.source-unread")).toBe(true);
  expect(env.actions.some(a => a.why.template === "changes.review-update")).toBe(false);
});

it("does not reopen D1 for a dotted model version or a longer product name", async () => {
  await seedDecision(example());
  const sample = feed(blogItem("model", "Model D1.3 is generally available") + blogItem("engine", "D1Plus deprecation"));
  const { result } = await run("changes", ["--updates"], { ...coverage, [BLOG]: sample });
  expect(result).toMatchObject({ decision_updates: { sources: [{}, { matched: 0 }, {}] } });
});

it("does not override an unresolved tag with a title alone or discard the requirement phrase", async () => {
  await seedDecision(example());
  const tag = "[D1](https://developers.cloudflare.com/mismatch/)";
  const live = { ...coverage, [CHANGES]: announcement(10, "D1 now supports lunar telemetry", tag) +
    announcement(11, "D1 adds conditional writes", tag) + end };
  const { result } = await run("changes", ["--updates"], live);
  expect(result).toMatchObject({ decision_updates: { sources: [
    { matched: 1, items: [{ selected: [], capabilities: ["atomic-conditional-write"] }] }, {}, {},
  ] } });
});

it.each(["D1.3", "D1x"])("does not create a D1 update at the edge of a filtered %s excerpt", async label => {
  await seedDecision(example());
  const text = ("Release details " + "Background. ".repeat(30)).slice(0, 297) + " " + label + " was introduced.";
  const { result } = await run("changes", ["--grep", "Release"], { ...coverage, [RELEASES]: "## 4.3.1\n\n" + text });
  expect(result).toMatchObject({ decision_updates: { sources: [{}, {}, { matched: 0 }] } });
  expect(result.updates?.sources[2]?.matched).toEqual(1);
});

it("checks the official link in the Blog lead when two listings share a name", async () => {
  await seedDecision(example());
  const linked = blogItem("pricing", "New pricing for D1").replace("</item>",
    '<content:encoded><![CDATA[<p><a href="https://developers.cloudflare.com/d1/">D1</a> has new prices.</p>]]></content:encoded></item>');
  const { result } = await run("changes", ["--updates"], {
    ...coverage, [PORTFOLIO]: "Data\n\n[**D1**Database](/products/d1/)", [BLOG]: feed(linked),
  });
  expect(result).toMatchObject({ decision_updates: { sources: [{}, { items: [
    { selected: ["d1"], product_links: [{ kind: "blog_link", product: "d1", in_passage: true }] },
  ] }, {}] } });
});

it("keeps the anchor inside a filtered Blog passage deep in the article", async () => {
  await seedDecision(example());
  const deep = blogItem("late", "New updates").replace("</item>",
    "<content:encoded><![CDATA[" + "<p>Background.</p>".repeat(50) +
    '<p><a href="https://developers.cloudflare.com/d1/">D1</a> has new pricing.</p>]]></content:encoded></item>');
  const { result } = await run("changes", ["--grep", "pricing"], {
    ...coverage, [PORTFOLIO]: "Data\n\n[**D1**Database](/products/d1/)", [BLOG]: feed(deep),
  });
  expect(result).toMatchObject({ decision_updates: { sources: [{}, { items: [
    { selected: ["d1"], product_links: [{ kind: "blog_link", product: "d1", in_passage: true }] },
  ] }, {}] } });
});

it("discards impossible RSS and ISO time-zone offsets without discarding the article", async () => {
  const dates = ["Tue, 24 Nov 2026 07:00:01 +9999", "Tue, 24 Nov 2026 07:00:01 +2460", "2026-12-06T01:01:00+24:60"];
  const rows = dates.map((day, i) => blogItem("date-" + i, "D1 review " + i).replace("</item>", "<pubDate>" + day + "</pubDate></item>"));
  const { result } = await run("changes", ["--updates"], { ...coverage, [BLOG]: feed(rows.join("")) });
  expect(result.updates?.sources[1]).toMatchObject({
    matched: dates.length, date_range: { dated: 0, undated: dates.length, oldest_day: null, newest_day: null },
  });
});

it("finds a saved product after four other names and cites the link that triggered the review", async () => {
  await seedDecision(example());
  const names = ["Lunar Telemetry", "Galaxy Relay", "Launch Control", "Metal Storage", "D1"];
  const labels = names.map((name, i) => "[" + name + "](https://developers.cloudflare.com/" + (i === 4 ? "d1" : "new-" + i) + "/)");
  const directory = labels.map((link, i) => link.replace(names[i]!, "**" + names[i]! + "** Records")).join("\n");
  const { result, env } = await run("changes", ["--updates"], {
    ...coverage, [DIR]: directory,
    [BLOG]: feed(blogItem("many", "New options for " + names.join(" and "))),
    [CHANGES]: announcement(9, "New prices", labels.join(" ")) + end,
    [RELEASES]: "## 8.0.0\n\nUpdates for " + names.join(", "),
  });
  expect(result).toMatchObject({ decision_updates: { sources: [
    { matched: 1, items: [{ selected: ["d1"], product_links: [expect.objectContaining({ product: "d1" })] }] },
    { matched: 1, items: [{ selected: ["d1"] }] }, { matched: 1, items: [{ selected: ["d1"] }] },
  ] } });
  const page = env.untrusted.find(u => u.text === "https://developers.cloudflare.com/d1/" && !u.source.startsWith("updates."));
  expect(result).toMatchObject({ decision_updates: { sources: [{ items: [{ product_links: [{ url_ref: page?.source }] }] }, {}, {}] } });
});

it("recognizes specific requirement phrases even alongside broad terms from the same capability", async () => {
  const file = join(box.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
  await writeFile(file, readFileSync(file, "utf8").replace(
    "[single-winner, atomic-conditional-write]", "[sql-relational, managed-retrieval, ai-inference]"));
  await seedDecision(example());
  const entries = ["SQL support for foreign keys", "Launch a RAG knowledge base", "A new language model helps summarize documents"];
  const { result } = await run("changes", ["--updates"], {
    ...coverage, [BLOG]: feed(entries.map((s, i) => blogItem("specific-" + i, s)).join("")),
  });
  expect(result).toMatchObject({ decision_updates: { sources: [{}, { matched: 3, items: [
    { capabilities: ["sql-relational"] }, { capabilities: ["managed-retrieval"] }, { capabilities: ["ai-inference"] },
  ] }, {}] } });
});
const readDoc = (name: string) => readFileSync(new URL(`../../fixtures/docs/raw/consistency-semantics--${name}.md`, import.meta.url), "utf8");
const originals = {
  ...pages,
  [kvHow]: readDoc("kv-how"),
  "https://developers.cloudflare.com/kv/api/write-key-value-pairs/": readDoc("kv-write"),
  "https://developers.cloudflare.com/d1/best-practices/query-d1/": readDoc("d1-query"),
};

it("reports valid publication days over the examined source before filtering or pagination", async () => {
  const dated = ["2026-12-01", "2026-02-29", "Tue, 24 Nov 2026 07:00:01 GMT", "invalid", "2026-12-04T21:15:00-04:00",
    "2026-12-04T23:00:00Z", "2026-12-06"].map((day, i) =>
      blogItem("date-" + i, "Review " + i).replace("</item>", "<pubDate>" + day + "</pubDate></item>")).join("");
  const { result } = await run("changes", ["--updates", "--grep", "unmatched"], { ...pages, [BLOG]: feed(dated) });
  expect(result.updates?.sources[1]).toMatchObject({
    matched: 0, date_range: { dated: 5, undated: 2, oldest_day: "2026-11-24", newest_day: "2026-12-06" },
  });
  expect(result.updates?.sources[2]).toMatchObject({ date_range: { dated: 0, undated: 2, oldest_day: null, newest_day: null } });
});

it("distinguishes pre-existing information from later announcements without asserting impact", async () => {
  await seedDecision(example());
  const dated = ["2026-12-02", "Dec 6, 2026", "unknown"].map((day, i) =>
    blogItem("entry-" + i, "D1 update " + i).replace("</item>", "<pubDate>" + day + "</pubDate></item>")).join("");
  const { result } = await run("changes", ["--updates"], { ...coverage, [BLOG]: feed(dated) });
  expect(result).toMatchObject({ decision_updates: { sources: [{}, { items: [
    { timing: "before_revision" }, { timing: "same_day" }, { timing: "undated" },
  ] }, {}] } });
});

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
    directory_matches: { total: 1, items: [{ directory_index: 0, docs_ref: "t1" }] },
  });
  expect(env.untrusted).toContainEqual({ source: "t1", provenance: "documented", text: "https://developers.cloudflare.com/storage/sample-vault/" });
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
