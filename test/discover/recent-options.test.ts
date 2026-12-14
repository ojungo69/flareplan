import { expect, it } from "vitest";
import { fixtureFetcher } from "../../src/collect/sources/fetcher.ts";
import { BLOG, CHANGELOG, WRANGLER } from "../../src/collect/sources/publication-formats.ts";
import type { IndexedProduct } from "../../src/discover/product-index.ts";
import { recentOptions } from "../../src/discover/recent-options.ts";

const site = "https://blog.cloudflare.com/";
const date = "2026-12-06T10:00:00.000Z";
const options = { current: ["known"], shortlist: ["popular"], archive: false };
const product = (slug: string, name: string, ...aliases: string[]): IndexedProduct =>
  ({ kind: "documentation", slug, name, aliases, url: "https://developers.cloudflare.com/" + slug + "/", listings: [], category: "", description: "" });
const item = (id: string, title: string, body = "") =>
  `<item><title>${title}</title><link>${site}${id}/</link><pubDate>${date}</pubDate><content:encoded><![CDATA[${body}]]></content:encoded></item>`;
const feed = (...posts: string[]) => "<rss><channel>" + posts.join("") + "</channel></rss>";
const metadata = (url: string) => "\n\n```json\n" + JSON.stringify({ "@type": "BlogPosting", url, headline: "New release", description: "", datePublished: date }) + "\n```";
const post = (id: number, title: string) => `Dec 6, 2026\n\n[<h2>${title}</h2>](${CHANGELOG}post/2026-12-06-news-${id}/)\n\n`;
const pages = {
  [BLOG]: feed(item("old", "Annual report")),
  [CHANGELOG]: post(1, "Network maintenance") + metadata(CHANGELOG),
  [WRANGLER]: "## 4.5.6\n\nUpdate internal dependencies.",
};

const orbit = product("orbit", "Orbit Vault");
const twin: IndexedProduct = { ...orbit, kind: "commercial", slug: "product:orbit", url: "https://www.cloudflare.com/products/orbit/" };

it.each([["D1.3", false], ["D1", false], ['<a href="https://developers.cloudflare.com/d1/">D1</a>', true]] as const)(
  "resolves the actual anchor, not another occurrence of the label %#", async (reference, linked) => {
    const d1 = product("d1", "D1");
    const body = '<p><a href="' + d1.url + '">D1</a> is a database.</p>' + "Background. ".repeat(40) +
      "<p>The new model " + reference + " can archive waveforms.</p>";
    const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: feed(item("model", "A new model", body)) }),
      [d1], "archive waveforms", options);
    expect(result.leads[0]?.product_links).toMatchObject([{ product: "d1", in_passage: linked }]);
    if (reference === "D1.3") expect(result.leads[0]?.product_ids).toEqual([]);
  });

it("uses official Changelog product tags to distinguish duplicate names and preserve visible review topics", async () => {
  const entry = post(3, "New lunar telemetry prices and request limits") +
    "[Orbit Vault](" + orbit.url + ") [Other Store](https://developers.cloudflare.com/other/)\n\n" +
    "The public beta now includes a new integration.\n";
  const result = await recentOptions(fixtureFetcher({ ...pages, [CHANGELOG]: entry + metadata(CHANGELOG) }),
    [twin, orbit, product("other", "Other Store")], "lunar telemetry", options);
  const lead = result.leads[0]!;
  expect(lead).toMatchObject({
    product_ids: ["orbit", "other"], product_links: [
      { product: "orbit", kind: "changelog_tag", url_ref: "recent.changelog[0].links[0].url" },
      { product: "other", kind: "changelog_tag" },
    ],
    review_topics: expect.arrayContaining(["pricing", "limits", "availability", "integration"]),
  });
  expect(result.untrusted).toContainEqual({ source: "recent.changelog[0].links[0].url", text: orbit.url, provenance: "documented" });
  expect(JSON.stringify(lead)).not.toContain(orbit.url);
});

it("prioritizes the anchored passage before limiting other related reading", async () => {
  const others = ["Lunar One", "Galaxy Relay", "Launch Control", "Metal Storage"].map((name, i) => product("other-" + i, name));
  const body = others.map(p => '<a href="' + p.url + '">' + p.name + "</a>").join(" ") + " Background.".repeat(55) +
    '<p><a href="' + orbit.url + '">Orbit Vault</a> can archive waveforms.</p>' + "Background. ".repeat(50) +
    '<p><a href="' + orbit.url + '">Cloudflare Orbit Vault</a></p>';
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: feed(item("launch", "A launch", body)) }),
    [orbit, twin, ...others], "archive waveforms", options);
  expect(result.leads[0]?.product_links[0]).toMatchObject({ product: "orbit", in_passage: true });
  expect(result.leads[0]?.product_links).toHaveLength(4);
});

it.each([
  "[Orbit Vault](https://developers.cloudflare.com/orbit/?ref=x)",
  "[Orbit Vault](https://developers.cloudflare.com/orbit/guide/)",
  "[Different Name](" + orbit.url + ")",
  "[Orbit Vault](https://elsewhere.invalid/orbit/)",
  "More information from [Orbit Vault](" + orbit.url + ")",
  "A paragraph.\n\n[Orbit Vault](" + orbit.url + ")",
])("does not treat unrelated or malformed links as Changelog tags in %s", async body => {
  const fetch = fixtureFetcher({ ...pages, [CHANGELOG]: post(1, "New lunar telemetry") + body + metadata(CHANGELOG) });
  const result = await recentOptions(fetch, [orbit, twin], "lunar telemetry", options);
  expect(result.leads[0]).toMatchObject({ product_ids: [], product_links: [] });
});

it("retains a visible Blog product reference without asserting that it provides the announced feature", async () => {
  const link = '<a href="' + orbit.url + '">Cloudflare Orbit Vault</a>';
  const body = "<p>We also use " + link + ".</p>" + "<p>Background.</p>".repeat(40) +
    "<p>New lunar telemetry with pricing details.</p>";
  const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(item("both", "Research results", body)) });
  const result = await recentOptions(fetch, [orbit, twin], "lunar telemetry", options);
  expect(result.leads).toMatchObject([{
    source: "blog", product_ids: [], product_links: [{ product: "orbit", kind: "blog_link" }], review_topics: ["pricing"],
  }]);
  expect(result.untrusted.some(u => u.text === "Cloudflare Orbit Vault")).toBe(true);
});

it.each([
  '<span hidden><a href="' + orbit.url + '">Orbit Vault</a></span>',
  '<a href="' + orbit.url + '"><code>Orbit Vault</code></a>',
  '<a href="' + orbit.url + '">Another Product</a>',
  '<a href="' + orbit.url + '?topic=hidden">Orbit Vault</a>',
  "Extra. ".repeat(2500) + '<a href="' + orbit.url + '">Orbit Vault</a>',
])("ignores Blog anchors outside the displayed article or indexed product scope %#", async body => {
  const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(item("other", "New lunar telemetry", "Orbit Vault. " + body)) });
  const result = await recentOptions(fetch, [twin, orbit], "lunar telemetry", options);
  expect(result.leads[0]).toMatchObject({ product_ids: [], product_links: [] });
});

it("retains direct matches for all four jobs even when the other jobs have more articles", async () => {
  const roles = ["polarization calibration", "lunar telemetry", "meteor showers", "orbital decay"];
  const entries = [...roles, ...roles.slice(0, 2)].map((role, i) => post(i, "New support for " + role));
  const fetch = fixtureFetcher({ ...pages, [CHANGELOG]: entries.join("") + metadata(CHANGELOG) });
  const result = await recentOptions(fetch, [], "Satellite data", { ...options, roles });
  expect(result.sources[0]).toMatchObject({ matched: 6, shown: 4 });
  expect(result.leads.flatMap(l => l.direct_role_indexes).sort()).toEqual([0, 1, 2, 3]);
});

it("does not spend a role's last slot on a broad match to the overall request", async () => {
  const roles = ["polarization calibration", "lunar telemetry", "meteor showers", "orbital decay"];
  const query = "solar reflection alignment";
  const entries = [query, ...roles].map((role, i) => post(i, "New support for " + role));
  const fetch = fixtureFetcher({ ...pages, [CHANGELOG]: entries.join("") + metadata(CHANGELOG) });
  const result = await recentOptions(fetch, [], query, { ...options, roles });
  expect(result.leads.flatMap(l => l.direct_role_indexes).sort()).toEqual([0, 1, 2, 3]);
});

it("ranks the whole window, keeping alternatives outside the shortlist ahead of familiar ties", async () => {
  const products = [product("known", "Old Vault"), product("popular", "Popular Vault"), product("orbit", "Orbit Vault", "Orbit Locker")];
  const changes = Array.from({ length: 6 }, (_, i) => post(i, (i % 2 ? "Old Vault" : "Popular Vault") + " improves object storage"));
  changes.push(post(6, "Orbit Locker improves object storage"), post(7, "Next System improves object storage"));
  const fetcher = fixtureFetcher({ ...pages, [CHANGELOG]: changes.join("") + metadata(CHANGELOG) });
  const result = await recentOptions(fetcher, products, "object storage", options);
  expect(result.sources[0]).toMatchObject({ source: "changelog", status: "ok", examined: 8, matched: 8, shown: 2, history_complete: false });
  expect(result.leads).toHaveLength(2);
  expect(result.leads.map(l => l.product_ids)).toContainEqual(["orbit"]);
  expect(result.leads.map(l => l.product_ids)).toContainEqual([]);
  expect(result.untrusted.map(u => u.text)).toContain("Next System improves object storage");
  expect(JSON.stringify(result.leads)).not.toContain("Next System");
});

it("finds unlisted Blog-only news deep in visible prose and keeps its source, date and context separate", async () => {
  const article = item("quiet", "Introducing Quiet Sky", "<p>" + "Background. ".repeat(60) + "Archive waveforms in orbit.</p>");
  const read: string[] = [];
  const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(item("example", "Demo", "<code>archive waveforms</code>"), article) });
  const result = await recentOptions(url => { read.push(url.href); return fetch(url); }, [], "archive waveforms privatequery", options);
  expect(read.sort()).toEqual([BLOG, CHANGELOG, WRANGLER].sort());
  expect(result.leads).toMatchObject([{ source: "blog", product_ids: [], matched_in: "body" }]);
  const lead = result.leads[0]!;
  const cited = (source: string | null) => result.untrusted.find(u => u.source === source)?.text;
  expect(cited(lead.title_ref)).toBe("Introducing Quiet Sky");
  expect(cited(lead.url_ref)).toBe(site + "quiet/");
  expect(cited(lead.date_ref)).toBe(date);
  expect(cited(lead.excerpt_ref)).toContain("Archive waveforms in orbit.");
  expect(result.untrusted.every(u => u.text.length <= 300)).toBe(true);
  expect(JSON.stringify(result)).not.toContain("privatequery");
});

it("uses workload matches across languages and preserves warnings even for ambiguous product names", async () => {
  const products = [product("log", "Log"), product("a", "Twin Tool"), product("b", "Twin Tool")];
  const fetcher = fixtureFetcher({ ...pages, [WRANGLER]: "## 5.1.0\n\nBreaking change in Twin Tool: search logs in the catalog with a new flag." });
  const result = await recentOptions(fetcher, products, "ログを検索", options);
  expect(result.leads).toMatchObject([{ source: "wrangler", matched_in: "excerpt", product_ids: [], date_ref: null }]);
  expect(result.untrusted.map(u => u.text)).toContain("Wrangler 5.1.0");
});

it("does not turn a generic overlap or a listed name into relevant news", async () => {
  const fetcher = fixtureFetcher({ ...pages, [BLOG]: feed(item("update", "Cloudflare Workers update", "A new service helps users build an app and run code.")) });
  const result = await recentOptions(fetcher, [product("known", "Workers")], "I need a new Cloudflare Workers app for video streaming", options);
  expect(result.leads).toEqual([]);
  expect(result.actions).toEqual([]);
  expect(result.sources.every(s => !s.history_complete && s.matched === 0)).toBe(true);
});

it("keeps archive leads and retry actions independent of denied feeds and missing pages", async () => {
  const article = site + "older/";
  const sitemap = site + "sitemap-posts.xml";
  const fetch = fixtureFetcher({
    ...pages,
    [site + "sitemap.xml"]: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap></sitemapindex>`,
    [sitemap]: `<urlset><url><loc>${article}</loc></url></urlset>`,
    [article]: "# New release\n\nScreenshots are now available." + metadata(article),
  });
  const result = await recentOptions(async url => url.href === BLOG
    ? { status: 403, body: "untrusted refusal", contentType: "text/plain", finalUrl: url.href }
    : fetch(url), [], "スクリーンショット", { ...options, archive: true });
  expect(result.leads).toMatchObject([{ source: "blog", matched_in: "body" }]);
  expect(result.sources).toMatchObject([
    { source: "changelog", status: "partial", history_complete: false },
    { source: "blog", primary_status: "unavailable", status: "partial", reason: "access_denied", archive: { articles_read: 1 } },
    { source: "wrangler", status: "ok" },
  ]);
  expect(result.actions).toHaveLength(2);
  expect(result.actions.every(a => a.do.argv.includes("--archive") && a.kind === "fetch_source")).toBe(true);
  expect(JSON.stringify(result.actions)).not.toMatch(/スクリーンショット|untrusted refusal|Screenshots/);
});

it("prefers a strong body match over a loose title match and ignores generic API or object mentions", async () => {
  const blog = feed(
    item("other", "Durable Objects migration"),
    item("api", "New API features for developers"),
    item("deep", "Storage for media", "Overview. ".repeat(60) + "Introducing Silver Box for object storage."),
  );
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [product("silver", "Silver Box")], "Cloudflare API for object storage", options);
  expect(result.leads).toMatchObject([{ source: "blog", matched_in: "body", product_ids: ["silver"] }]);
  expect(result.untrusted.some(u => u.text.includes("Introducing Silver Box"))).toBe(true);
});

it("keeps sources bounded and rejects hidden text while preserving evidence for each shown lead", async () => {
  const ids = [1, 2, 3];
  const credentials = "sample" + "credential";
  const fetcher = fixtureFetcher({
    [BLOG]: feed(...ids.map(id => item("news-" + id, "Release", "New screenshot option. Bearer " + credentials)),
      item("hidden", "Other", "<pre>screenshot</pre>")),
    [CHANGELOG]: ids.map(id => post(id, "Screenshot changes")).join("") + metadata(CHANGELOG),
    [WRANGLER]: ids.map(id => "## 4.0." + id + "\n\nA screenshot option has changed.").join("\n"),
  });
  const result = await recentOptions(fetcher, [], "screenshots", options);
  expect(result.sources.every(s => s.matched === 3 && s.shown === 2)).toBe(true);
  expect(result.leads).toHaveLength(6);
  expect(result.leads.every(l => result.untrusted.some(u => u.source === l.title_ref))).toBe(true);
  expect(JSON.stringify(result)).not.toContain(credentials);
});

it("distinguishes unavailable sources from successful empty matches", async () => {
  const result = await recentOptions(async url => ({ status: 403, body: "", contentType: "text/plain", finalUrl: url.href }), [], "archive", options);
  expect(result.sources.every(s => s.status === "unavailable" && s.reason === "access_denied" && !s.history_complete)).toBe(true);
  expect(result.actions).toHaveLength(3);
  expect(result.leads).toEqual([]);
  expect(result.untrusted).toEqual([]);
});

it("does not let duplicated listing names or repeated reports crowd out equally relevant alternatives", async () => {
  const products = [product("known", "Old Vault"), product("product:known", "Old Vault"), product("orbit", "Orbit Vault")];
  const blog = feed(
    item("old1", "New object storage from Old Vault"),
    item("old2", "New object storage from Old Vault"),
    item("orbit1", "New object storage from Orbit Vault"),
    item("orbit2", "New object storage from Orbit Vault"),
    item("new", "New object storage from Silver Box"),
  );
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), products, "object storage", options);
  expect(result.untrusted.filter(u => u.source.endsWith(".title")).map(u => u.text)).toEqual([
    "New object storage from Orbit Vault", "New object storage from Silver Box",
  ]);
});

it("does not mistake idioms or generic customer prose for a service update", async () => {
  const news = feed(
    item("idiom", "Community roundup", "At the same time, our customers are building new websites."),
    item("model", "AI processing", "Our customers generated previews and content, with a separate new feature."),
  );
  const fetch = fixtureFetcher({ ...pages, [BLOG]: news });
  const query = "顧客が同時に予約しても二重予約を防ぐ";
  expect((await recentOptions(fetch, [], query, options)).leads).toEqual([]);
  expect((await recentOptions(fetch, [], "JavaScript generated by customers needs isolation", options)).leads).toEqual([]);
});

it("looks for recent and older product-specific posts even when only the goal was supplied", async () => {
  const articles = Array.from({ length: 14 }, (_, i) => site + "older-" + i + "/");
  const article = site + "z-dynamic-workers-now-available/";
  const sitemap = site + "sitemap-posts.xml";
  const urls = [...articles, article];
  const fetch = fixtureFetcher({
    ...pages,
    [site + "sitemap.xml"]: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap></sitemapindex>`,
    [sitemap]: "<urlset>" + urls.map(url => `<url><loc>${url}</loc></url>`).join("") + "</urlset>",
    ...Object.fromEntries(articles.map(url => [url, "# New feature\n\nOther projects are available." + metadata(url)])),
    [article]: "# Runtime\n\nDynamic Workers adds a capability for generating sandboxed code." + metadata(article),
  });
  const args = { ...options, archive: true, topics: ["dynamic-workers"] };
  const result = await recentOptions(fetch, [product("dynamic-workers", "Dynamic Workers")], "ユーザーの関数を安全に実行したい", args);
  expect(result.sources.find(row => row.source === "blog")?.archive).toMatchObject({ articles_read: 13 });
  expect(result.leads).toMatchObject([{ source: "blog", product_ids: ["dynamic-workers"], matched_in: "body" }]);
});

it("keeps a genuinely relevant new tool when a related product has more historical releases", async () => {
  const query = "Replay retained events to independent consumers and run SQL queries on Iceberg tables.";
  const news = feed(item("unrelated", "New TLS field", "Know whether your independent clients support a new scheme."),
    item("museum", "Regional events", "An independent bookshop has an events calendar."),
    item("new", "Introducing Pinwheel", "Replay retained events with a compact cursor."));
  const r = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: news }), [], query, options);
  expect(r.leads).toHaveLength(1);
  expect(r.untrusted.find(t => t.source === r.leads[0]?.title_ref)?.text).toBe("Introducing Pinwheel");
});

it("does not promote a model called d1.3 or a SQL injection story to database guidance", async () => {
  const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(
    item("models", "Faster models", "Results for Liquid d1.3 in this benchmark."),
    item("defense", "Network changes", "SQL injection manipulates database queries. Never trust unvalidated input."),
    item("genuine", "D1 now supports a different read API", "New database feature.")) });
  const args = { ...options, topics: ["d1"] };
  const result = await recentOptions(fetch, [product("d1", "D1")], "SQL database and send confirmation emails", args);
  expect(result.leads).toHaveLength(1);
  expect(result.leads[0]?.product_ids).toEqual(["d1"]);
});

it("does not treat support as the subject of a release or a toolchain switch as Dynamic Workers", async () => {
  const fetch = fixtureFetcher({ ...pages, [WRANGLER]: "## 4.0.0\n\nSupport switching from static to dynamic Workers and generated scripts." });
  const args = { ...options, topics: ["dynamic-workers"] };
  const result = await recentOptions(fetch, [product("support", "Support"), product("dynamic-workers", "Dynamic Workers")],
    "Execute JavaScript generated by a customer in isolation", args);
  expect(result.leads).toEqual([]);
});

it("requires more than an incidental product mention in the body of an unrelated post", async () => {
  const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(
    item("internal", "Scaling Git at the edge", "Our project is backed by Durable Objects and works worldwide."),
    item("build", "Launch week roundup", "New in our catalog. Durable Objects now support additional storage.")) });
  const result = await recentOptions(fetch, [product("durable-objects", "Durable Objects")],
    "prevent double booking", { ...options, topics: ["durable-objects"] });
  expect(result.leads).toHaveLength(1);
  expect(result.untrusted.find(t => t.source === result.leads[0]?.title_ref)?.text).toBe("Launch week roundup");
});

it("keeps old CLI changes out of current leads while retaining honest window counts", async () => {
  const headings = Array.from({ length: 50 }, (_, i) => "## 4.0." + (60 - i) + "\n\nOther changes.");
  const fetch = fixtureFetcher({ ...pages, [WRANGLER]: headings.join("\n") + "\n## 2.0.0\n\nAdd a new screenshot option." });
  const result = await recentOptions(fetch, [], "screenshots", options);
  expect(result.sources.find(s => s.source === "wrangler")).toMatchObject({ examined: 51, considered: 50, matched: 0 });
  expect(result.leads).toEqual([]);
});

it("distinguishes specific workload evidence from incidental English fragments", async () => {
  const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(
    item("base", "New research", "A base for research with search and indexing."),
    item("search", "Introducing a new option", "A new knowledge base for support agents."),
    item("other", "Migration", "Do not roll back your version.")) });
  const result = await recentOptions(fetch, [], "A private knowledge base for agents. Managed retrieval and semantic search.", options);
  expect(result.leads).toMatchObject([{ source: "blog", relevance: "workload" }]);
  expect(result.untrusted.find(t => t.source === result.leads[0]?.title_ref)?.text).toBe("Introducing a new option");
  const sql = await recentOptions(fetch, [], "send confirmation emails after a SQL transaction", options);
  expect(sql.leads).toHaveLength(0);
});

it("uses the second source slot for another role even when familiar announcements are repeated", async () => {
  const rows = [
    post(1, "New lunar telemetry archive for sensor networks"),
    post(2, "Updated lunar telemetry archive for observatories"),
    post(3, "Introducing a new way to normalize polarization"),
  ];
  const fetch = fixtureFetcher({ ...pages, [CHANGELOG]: rows.join("") + metadata(CHANGELOG) });
  const result = await recentOptions(fetch, [], "lunar telemetry archive", {
    ...options, roles: ["lunar telemetry archive", "normalize polarization"],
  });
  expect(result.sources[0]).toMatchObject({ source: "changelog", matched: 3, shown: 2 });
  expect(result.leads).toMatchObject([
    { source: "changelog", role_indexes: [0] }, { source: "changelog", role_indexes: [1] },
  ]);
});

it("keeps role matches local to visible evidence without joining phrases or citing clipped prose", async () => {
  const blog = feed(
    item("quiet", "New launch", "Archive waveforms. " + "Background. ".repeat(60) + "Normalize polarization."),
    item("noise", "Experimental waveforms normalize incorrectly"),
  );
  const fetch = fixtureFetcher({ ...pages, [BLOG]: blog, [WRANGLER]: "## 6.0.0\n\nNormalize polarization in the reader." });
  const result = await recentOptions(fetch, [], "Two independent requirements", {
    ...options, roles: ["archive waveforms", "normalize polarization"],
  });
  expect(result.leads).toMatchObject([
    { source: "blog", role_indexes: [0], product_ids: [] }, { source: "wrangler", role_indexes: [1], product_ids: [] },
  ]);
  expect(result.sources.find(s => s.source === "blog")?.matched).toBe(1);
});

it.each([false, true])("reserves an archive match for the query or a role among newer familiar posts (role: %s)", async byRole => {
  const old = site + "z-archive-waveforms/";
  const articles = Array.from({ length: 27 }, (_, i) => site + "common-" + i + "/");
  const sitemap = site + "sitemap-posts.xml";
  const urls = [...articles, old];
  const fetch = fixtureFetcher({
    ...pages,
    [site + "sitemap.xml"]: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap></sitemapindex>`,
    [sitemap]: "<urlset>" + urls.map(url => `<url><loc>${url}</loc></url>`).join("") + "</urlset>",
    ...Object.fromEntries(articles.map(url => [url, "# New release\n\nOther projects." + metadata(url)])),
    [old]: "# New release\n\nArchive waveforms automatically." + metadata(old),
  });
  const result = await recentOptions(fetch, [], byRole ? "Which options?" : "archive waveforms", {
    ...options, archive: true, topics: ["common"], roles: byRole ? ["archive waveforms"] : [],
  });
  expect(result.sources.find(s => s.source === "blog")?.archive).toMatchObject({
    articles_requested: 24, articles_read: 24, articles_unread: 4, next_page: 2,
  });
  expect(result.leads).toMatchObject([{ source: "blog", role_indexes: byRole ? [0] : [], product_ids: [] }]);
});

it.each([
  ["D1", "D1の新機能は？"], ["D1", "What is new in D1?"], ["KV", "KV updates"], ["R2", "R2"],
  ["K2", "K2の最新情報"], ["WAF", "Latest WAF changes"], ["D1", "What changed in D1?"],
  ["D1", "D1に新しい機能はある？"],
])("finds releases for the named product %s in %s without inferring a capability", async (name, query) => {
  const p = product(name.toLowerCase(), name);
  const fetch = fixtureFetcher({
    ...pages,
    [BLOG]: feed(item("new", name + " now supports a new feature"), item("model", name + ".3 is available"),
      item("compound", name + "-dev is available"), item("lookup", "STORE_" + name + " now supports an update"),
      item("unrelated", "My" + name + " now supports an update"), item("story", "Growth", "We also use " + name + ".")),
    [CHANGELOG]: post(1, name + " adds a capability") + "[" + name + "](" + p.url + ")\n\nDetails." + metadata(CHANGELOG),
  });
  const result = await recentOptions(fetch, [p], query, options);
  expect(result.leads).toMatchObject(["changelog", "blog"].map(source => ({
    source, matched_in: "title", product_ids: [p.slug], relevance: "product", direct_match: false,
  })));
  expect(result.sources.find(s => s.source === "blog")?.matched).toBe(1);
});

it.each(["D1.3", "MyD1", "new D1-beta", "without D1", "no D1 updates", "D1以外の新機能", "D1は不要", "AI", "API"])(
  "does not expand an excluded or unrelated identifier into a release search for %s", async query => {
    const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(item("change", "D1 adds a capability"), item("ai", "AI adds a model"),
      item("api", "API adds a capability")) });
    const result = await recentOptions(fetch, [product("d1", "D1"), product("ai", "AI"), product("api", "API")], query, options);
    expect(result.leads).toEqual([]);
  });

it.each(["R2 updates without D1 and KV", "D1以外でR2の新機能は？", "R2 changes, no account access",
  "D1 and KV are not needed. R2 updates", "D1 and KV are not needed; R2 updates",
  "D1, KV, and WAF are prohibited. R2 news", "Neither D1 nor KV. What is new in R2?",
  "R2 changes, D1 & KV are not allowed", "Updates to R2. D1, KV and WAF are not required",
  "R2 release, skip D1", "D1は使用しません。R2の最新情報は？", "D1もKVも使わない。R2の更新は？",
  "R2 updates except for D1 and KV", "R2の最新情報を。D1とKVは除く", "D1とKVを除きR2の更新を調べて", "R2の最新情報。D1とKVは対象外"])(
  "keeps an explicit update request when a different subject is excluded in %s", async query => {
    const products = ["D1", "KV", "WAF", "R2"].map(name => product(name.toLowerCase(), name));
    const blog = feed(...products.map(p => item(p.slug, p.name + " adds a feature")));
    const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), products, query, options);
    expect(result.leads).toMatchObject([{ product_ids: ["r2"], direct_match: false }]);
  });

it("keeps an explicitly requested list when the next product is excluded separately", async () => {
  const products = ["D1", "KV", "R2"].map(name => product(name.toLowerCase(), name));
  const blog = feed(...products.map(p => item(p.slug, p.name + " adds a feature")));
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), products,
    "D1 and KV updates. R2 is not required.", options);
  expect(result.leads.flatMap(lead => lead.product_ids).sort()).toEqual(["d1", "kv"]);
});

it("keeps an ambiguous short name as a lead without resolving it to the documentation or sales listing", async () => {
  const d1 = product("d1", "D1");
  const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(item("new", "D1 adds a feature")) });
  const result = await recentOptions(fetch, [d1, { ...twin, name: "D1", slug: "product:d1" }], "D1の更新", options);
  expect(result.leads).toMatchObject([{ product_ids: [], direct_match: false }]);
});

const other = product("other", "Another Vault");
const anchor = (p: IndexedProduct) => '<a href="' + p.url + '">' + p.name + "</a>";
const linkedJob = anchor(orbit) + " can archive waveforms.";
it.each([
  ["Another Vault launches today", linkedJob],
  ["New launch", "Another Vault and " + linkedJob],
  ["New launch", "Another Vault can archive waveforms. To manage access, use " + anchor(orbit) + "."],
  ["New launch", "The system can archive waveforms. Use " + anchor(orbit) + " for access."],
  ["New launch", "We can archive waveforms and grant access with " + anchor(orbit) + "."],
  ["New launch", anchor(orbit) + " manages access and a different system can archive waveforms."],
  ["New launch", "<p>See " + anchor(orbit) + " for access.</p><p>Archive waveforms.</p>"],
  ["New launch", "<p>Use " + anchor(orbit) + " for access</p><p>Archive waveforms</p>"],
  ["New launch", "<p>Archive waveforms</p><p>Use " + anchor(orbit) + " for access</p>"],
  ["New launch", anchor(other) + " and " + linkedJob],
  ["New launch", anchor(orbit) + " Background.".repeat(35) + " Archive waveforms."],
  ["New launch", linkedJob.replace(orbit.name, "Something else")],
  ["New launch", anchor(orbit) + " can normalize polarization."],
  ["New launch", anchor(orbit) + " can normalize polarization.", "archive waveforms and normalize polarization"],
] as const)(
  "keeps the matching summary when the body cannot identify one provider for that job (%#)", async (title, body, query: string = "archive waveforms") => {
    const entry = item("story", title, body).replace("<content:", "<description>A way to archive waveforms.</description><content:");
    const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(entry) });
    const otherTwin = { ...twin, name: other.name, slug: "product:other", url: "https://www.cloudflare.com/products/other/" };
    const result = await recentOptions(fetch, [orbit, other, otherTwin], query, { ...options, roles: ["normalize polarization"] });
    expect(result.leads).toMatchObject([{ matched_in: "excerpt", direct_role_indexes: [] }]);
    expect(result.leads[0]!.product_links.some(l => l.in_passage)).toBe(false);
  });

it.each([linkedJob, "We can archive waveforms with " + anchor(orbit) + ".", "Use " + anchor(orbit) + " to archive waveforms.",
  anchor(orbit) + " now lets you archive waveforms.", anchor(orbit) + " can now archive waveforms."])(
  "allows the anchor itself to disambiguate identical documentation and sales names in one sentence (%#)", async body => {
    const entry = item("story", "New service", body).replace("<content:", "<description>A way to archive waveforms.</description><content:");
    const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(entry) });
    const result = await recentOptions(fetch, [orbit, twin], "archive waveforms", options);
    expect(result.leads).toMatchObject([{ matched_in: "body", product_links: [{ product: "orbit", in_passage: true }] }]);
  });

it("does not hide a second role from the summary to show one product link", async () => {
  const entry = item("news", "New service", linkedJob)
    .replace("<content:", "<description>Archive waveforms and normalize polarization.</description><content:");
  const fetch = fixtureFetcher({ ...pages, [BLOG]: feed(entry) });
  const result = await recentOptions(fetch, [orbit], "archive waveforms", { ...options, roles: ["normalize polarization"] });
  expect(result.leads).toMatchObject([{ matched_in: "excerpt", direct_role_indexes: [0] }]);
});

it("preserves translated roles even when a direct match has a link in the body", async () => {
  const summary = "We can archive waveforms, take screenshots and run sandboxed code with object storage.";
  const entry = item("news", "New service", "Use " + anchor(orbit) + " to archive waveforms.")
    .replace("<content:", "<description>" + summary + "</description><content:");
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: feed(entry) }), [orbit], "archive waveforms",
    { ...options, roles: ["スクリーンショット"] });
  expect(result.leads).toMatchObject([{ matched_in: "excerpt", role_indexes: [0], direct_role_indexes: [] }]);
});

it("does not turn an inflected common word into a product name", async () => {
  const blog = feed(
    item("article", "Sandboxing in Linux with zero lines of code"),
    item("story", "MySandbox timeline"),
    item("news", "Sandbox now supports a new runtime"),
  );
  const fetch = fixtureFetcher({ ...pages, [BLOG]: blog });
  const result = await recentOptions(fetch, [product("sandbox", "Sandbox")], "検討中", { ...options, topics: ["sandbox"] });
  expect(result.leads).toMatchObject([{ source: "blog", product_ids: ["sandbox"], relevance: "product" }]);
});

it("breaks comparable announcement ties using publication date even if an older page was edited later", async () => {
  const blog = feed(
    item("oldest", "New archive waveforms reader").replace(date, "2020-02-02T00:00:00Z"),
    item("middle", "New archive waveforms target").replace(date, "2025-09-01T00:00:00Z"),
    item("latest", "New archive waveforms service"),
  );
  const fetch = fixtureFetcher({ ...pages, [BLOG]: blog });
  const result = await recentOptions(fetch, [], "archive waveforms", options);
  const urls = result.leads.map(l => result.untrusted.find(row => row.source === l.url_ref)?.text);
  expect(urls).toEqual([site + "latest/", site + "middle/"]);
});

it.each(["title", "body", "fallback"])("never completes a product or job by clipping the %s", async field => {
  const headline = "New lunar telemetry.";
  const clipped = (end: string, visible: number) => headline.padEnd(298 - visible, "x") + ". " + end;
  const articles = [["Pageserver", 5], ["packfilestore", 8]] as const;
  const blog = feed(...articles.map(([term, visible], i) => {
    const phrase = clipped(term, visible);
    if (field === "title") return item("article" + i, phrase);
    return item("article" + i, field === "body" ? "Quiet Sky" : headline, phrase);
  }));
  const fetch = fixtureFetcher({ ...pages, [BLOG]: blog });
  const result = await recentOptions(fetch, [product("pages", "Pages")], "lunar telemetry", {
    ...options, roles: ["lunar telemetry", "packfiles"],
  });
  expect(result.leads).toHaveLength(2);
  for (const lead of result.leads) expect(lead).toMatchObject({ role_indexes: [0], product_ids: [] });
});

it("prevents partial words at the start of a body match and quotes the actual keyword occurrence", async () => {
  const filler = "Pages " + "p ".repeat(32);
  expect(filler).toHaveLength(70);
  const blog = feed(
    item("joined", "A new method", "Sites" + filler + "lunar telemetry"),
    item("repeat", "Another approach", "packfilestore " + "Background. ".repeat(55) + "Process a packfile securely."),
  );
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [product("pages", "Pages")], "Ideas", {
    ...options, roles: ["lunar telemetry", "packfiles"],
  });
  expect(result.leads).toHaveLength(2);
  expect(result.leads.every(l => l.product_ids.length === 0)).toBe(true);
  expect(result.untrusted.some(t => t.text.includes("Process a packfile securely."))).toBe(true);
});

it("checks later body mentions for a change even if the first mention is incidental", async () => {
  const blog = feed(
    item("mention", "Older case study", "D1 powers a project. We tried using D1 for a demo."),
    item("news", "Storage update", "D1 powers a project. " + "Background. ".repeat(42) + "D1 now supports a new storage option."),
  );
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [product("d1", "D1")], "Review options", { ...options, topics: ["d1"] });
  expect(result.leads).toMatchObject([{ source: "blog", matched_in: "body", product_ids: ["d1"] }]);
  const excerpt = result.untrusted.find(row => row.source === result.leads[0]?.excerpt_ref);
  expect(excerpt?.text).toContain("D1 now supports");
});

it.each(["lunar-telemetry", "lunar telemetry"])("matches spaces and hyphens in one job (%s)", async role => {
  const blog = feed(
    item("first", "New lunar-telemetry archive"), item("second", "Introducing lunar telemetry"),
    item("unrelated", "Archive for incidental lunar sensor telemetry"),
  );
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "Two jobs", { ...options, roles: [role] });
  expect(result.leads).toMatchObject([{ role_indexes: [0] }, { role_indexes: [0] }]);
  expect(result.sources.find(s => s.source === "blog")?.matched).toBe(2);
});

it("preserves two jobs with direct evidence when a related phrase in a newer article competes", async () => {
  const blog = feed(
    item("incidental", "New results on inference performance", "We benchmarked the engine in an isolated environment."),
    item("git", "Storing history", "Several commits travel in a packfile."),
    item("shell", "Sandbox now available", "Each session runs its own isolated shell.").replace(date, "2026-04-13T00:00:00Z"),
  );
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [product("sandbox", "Sandbox")],
    "開発環境の選択", { ...options, topics: ["sandbox"], current: ["sandbox"], roles: ["isolated shell execution", "packfiles"] });
  const articles = result.leads.map(l => result.untrusted.find(u => u.source === l.url_ref)?.text);
  expect(articles.toSorted()).toEqual([site + "git/", site + "shell/"]);
  expect(result.sources.find(s => s.source === "blog")).toMatchObject({ matched: 3, shown: 2 });
  expect(result.leads.map(l => l.direct_role_indexes).flat().toSorted()).toEqual([0, 1]);
});

it("quotes the directly requested job in the body even if the headline contains a broader term", async () => {
  const blog = feed(item("terminal", "Work in an isolated environment", "Background. ".repeat(70) + "The isolated-shell interface is new."));
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "A project", { ...options, roles: ["isolated shell execution"] });
  expect(result.leads).toMatchObject([{ source: "blog", matched_in: "body", direct_role_indexes: [0], role_indexes: [0] }]);
  expect(result.untrusted.find(t => t.source === result.leads[0]?.excerpt_ref)?.text).toContain("isolated-shell interface");
});

it("retains a related lead without labelling it as a direct role match", async () => {
  const blog = feed(item("new", "Introducing a new runtime", "Run untrusted code in an isolated environment."));
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "A project", { ...options, roles: ["isolated shell execution"] });
  expect(result.leads).toMatchObject([{ source: "blog", role_indexes: [0], direct_role_indexes: [], product_ids: [] }]);
});

it("retains direct evidence for two jobs even without matching product IDs", async () => {
  const blog = feed(
    item("another", "New feature", "Work in an isolated environment."),
    item("unlisted", "Introducing Blue Sky", "Enable isolated-shell execution on demand."),
    item("history", "New feature", "Store each packfile in a private archive."),
  );
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "Check options", {
    ...options, roles: ["packfiles", "isolated shell execution"],
  });
  expect(result.leads).toHaveLength(2);
  expect(result.leads.map(l => l.direct_role_indexes).flat().toSorted()).toEqual([0, 1]);
  expect(result.leads.every(l => l.product_ids.length === 0)).toBe(true);
});

it("retains indirect Japanese discovery and labels only visible words as direct", async () => {
  const blog = feed(item("reader", "A new runtime", "Execute untrusted code in an isolated environment."));
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "候補を探す", {
    ...options, roles: ["信頼できないコード", "isolated environment"],
  });
  expect(result.leads).toMatchObject([{ role_indexes: [0, 1], direct_role_indexes: [1] }]);
});

it("keeps a single translated word indirect even if it is the only English lookup term", async () => {
  const blog = feed(item("images", "New image support"));
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "調べたい", { ...options, roles: ["画像"] });
  expect(result.leads).toMatchObject([{ role_indexes: [0], direct_role_indexes: [] }]);
});

it.each([
  ["isolated code execution", "isolated-code execution"],
  ["Git repositories", "Git repositories"],
  ["search for agents", "search-for-agents"],
  ["search-for-agents", "Search for Agents"],
  ["isolated-code-execution", "isolated code execution"],
])("recognizes a requested technical phrase even if common words or plurals break the token pairs (%s)", async (role, wording) => {
  const blog = feed(item("job", "New approach", "Now available for " + wording + "."));
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "A project", { ...options, roles: [role] });
  expect(result.leads).toMatchObject([{ source: "blog", matched_in: "body", direct_role_indexes: [0] }]);
});

it("prefers the requested technical phrase to a longer related expression in the same story", async () => {
  const blog = feed(item("jobs", "Use an isolated environment", "Background. ".repeat(55) + "New isolated code execution."));
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "Explore options", {
    ...options, roles: ["isolated code execution"],
  });
  expect(result.leads).toMatchObject([{ source: "blog", matched_in: "body", direct_role_indexes: [0] }]);
  expect(result.untrusted.find(t => t.source === result.leads[0]?.excerpt_ref)?.text).toContain("New isolated code execution");
});

it("covers both release example roles before using the spare slot for a related article", async () => {
  const blog = feed(
    item("benchmark", "New study", "We run an isolated environment."),
    item("runtime", "Smaller team", "Use isolated code execution for the task."),
    item("history", "Launching today", "Keep Git repositories for each customer."),
  );
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "Two jobs", {
    ...options, roles: ["isolated code execution", "Git repositories"],
  });
  const rows = result.leads.map(l => [result.untrusted.find(u => u.source === l.url_ref)?.text, l.direct_role_indexes]);
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual([site + "history/", [1]]);
  expect(rows).toContainEqual([site + "runtime/", [0]]);
});

it.each([
  ["long-term memory", "Agent memory across conversations is now available."],
  ["multi-step", "Workflows can resume after an approval."],
  ["user-supplied code", "Run untrusted code in a new environment."],
])("keeps related leads triggered by the original hyphenated keyword %s", async (role, body) => {
  const blog = feed(item("topic", "New capability", body));
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "Look for options", { ...options, roles: [role] });
  expect(result.leads).toMatchObject([{ source: "blog", matched_in: "body", role_indexes: [0], direct_role_indexes: [] }]);
});

it("handles original and spaced vocabulary in the same role without mixing their evidence", async () => {
  const blog = feed(
    item("related", "New capability", "Agent memory across conversations is now available."),
    item("direct", "New capability", "Long term memory can be configured."),
  );
  const result = await recentOptions(fixtureFetcher({ ...pages, [BLOG]: blog }), [], "Find options", { ...options, roles: ["long-term memory"] });
  expect(result.leads.map(l => l.direct_role_indexes)).toEqual([[0], []]);
});
