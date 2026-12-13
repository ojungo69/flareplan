import { expect, it } from "vitest";
import { markdownBody, rssBody } from "../../../src/collect/sources/publication-body.ts";

it.each(["markdown", "html"])("counts visible text for %s anchors after long link targets", kind => {
  const url = "https://developers.cloudflare.com/orbit/";
  const label = "Orbit Vault";
  const before = ("[More](https://example.invalid/" + "a".repeat(550) + ") ").repeat(31);
  const link = kind === "html" ? '<a href="' + url + '">' + label + '</a>' : "[" + label + "](" + url + ")";
  const article = "# Feature\n\n" + before + "Read " + link + " for details.";
  const result = markdownBody(article, "Feature");
  expect(result.text.length).toBeLessThan(300);
  expect(result.links).toEqual([{ url, label, start: result.text.indexOf(label) }]);
});

it("keeps the Markdown and HTML anchor budget shared and ignores hidden or quoted markup", () => {
  const url = "https://developers.cloudflare.com/";
  const links = Array.from({ length: 45 }, (_, i) =>
    i % 2 ? "[Product](" + url + i + "/)" : '<a href="' + url + i + '/">Service</a>');
  const hidden = '<a href="' + url + 'hidden/">Product</a>';
  const article = "# Feature\n\nSample: `" + hidden + "` <span hidden>" + hidden + "</span> " + links.join(" ");
  const result = markdownBody(article, "Feature");
  expect(result.links?.map(l => l.url)).toEqual(links.slice(0, 32).map((_, i) => url + i + "/"));
});

const vault = "https://developers.cloudflare.com/orbit/";
it.each([
  "**[Orbit Vault](" + vault + ")**", "[**Orbit Vault**](" + vault + ")",
  "*[Orbit Vault](" + vault + ")*", "[*Orbit Vault*](" + vault + ")",
  '**<a href="' + vault + '">Orbit Vault</a>**', '<a href="' + vault + '">**Orbit Vault**</a>',
  "_**[Orbit Vault](" + vault + ")**_",
])("preserves the actual position of an emphasized visible anchor in %s", link => {
  const body = markdownBody("# Release\n\nOrbit Vault is named twice. Now use " + link + " for the requested job.", "Release");
  expect(body.links).toEqual([{ label: "Orbit Vault", url: vault, start: body.text.lastIndexOf("Orbit Vault") }]);
});

it("keeps documentation links from visible Markdown prose within the bounded article", () => {
  const url = "https://developers.cloudflare.com/orbit/";
  const link = "[Orbit Vault](" + url + ")";
  const body = markdownBody("# Feature\n\nHere is " + link + ".\n\n## Related tags\n\nIgnore " + link, "Feature");
  expect(body).toMatchObject({ links: [{ label: "Orbit Vault", url }] });
  const ignored = markdownBody("# Feature\n\nCode: `" + link + "`\n\n~~~md\n" + link + "\n~~~\n", "Feature");
  expect(ignored).not.toHaveProperty("links");
});
import { fixtureFetcher } from "../../../src/collect/sources/fetcher.ts";
import { readPublicationWindows } from "../../../src/collect/sources/publications.ts";

it("uses the article's own heading and excludes links and HTML examples around the prose", () => {
  const article = ["[Prior post](/previous/)", "# New service", "Available today.", "<pre><code>sample constant</code></pre>",
    "A public paragraph.", "Discuss Online", "[Related](/other/)"].join("\n\n");
  expect(markdownBody(article, "New service").text).toBe("Available today. A public paragraph.");
});

it("keeps body text after leading navigation in the Blog's heading-free Markdown layout", () => {
  const article = "---\ntitle: New service\n---\n[Prior post](/previous/)\n\n![](https://example.invalid/image)\n\nA public paragraph.";
  expect(markdownBody(article, "New service").text).toBe("A public paragraph.");
});

it("separates hidden content and keeps visible siblings after HTML void elements", () => {
  const markup = '<p>First. <span style="display: none !important">Internal navigation.</span>' +
    '<span style="visibility: hidden!important">Extra navigation.</span><img hidden src="/icon">Last.</p>';
  expect(rssBody(markup, false).text).toBe("First. Last.");
});

it("filters normal HTML tags carrying hidden attributes in Markdown", () => {
  const article = ['Visible release.', '<span hidden>hidden panel</span>', '<span aria-hidden = "true">hidden panel</span>',
    '<div style = "display:none">hidden panel</div>', 'Next sentence.'].join("\n");
  expect(markdownBody(article, "Feature").text).toBe("Visible release. Next sentence.");
});

it("returns complete words at the search and transport limits", () => {
  const prefix = "x ".repeat(7998);
  expect(rssBody(prefix + "opaque-value", false)).toEqual({ text: prefix.trimEnd(), truncated: true });
  expect(rssBody("Public text. unfinished", true)).toEqual({ text: "Public text.", truncated: true });
  expect(rssBody("Public text. ", true)).toEqual({ text: "Public text.", truncated: true });
});

it("searches words split by invisible characters in both RSS and archived Markdown", () => {
  const text = "Work\u034f\u200bers\tand\nData\u206a\ufeffbases";
  expect(rssBody(`<p>${text}</p>`, false).text).toBe("Workers and Databases");
  expect(markdownBody(`# Release\n\n${text}`, "Release").text).toBe("Workers and Databases");
});

it("checks private values before and after collapsing hidden separators in search results", async () => {
  const hidden = "\u034f";
  const id = ["12".repeat(8), "34".repeat(8)].join(hidden);
  const token = "fixture" + "credential";
  const row = (i: number, body: string) => `<item><title>News</title><link>https://blog.cloudflare.com/sample-${i}/</link><content:encoded><![CDATA[<p>${body}</p>]]></content:encoded></item>`;
  const feed = `<rss><channel>${row(1, "Release for Work" + hidden + "e\u206ars. Bearer" + hidden + token)}${row(2, "Release " + id)}</channel></rss>`;
  const fetcher = fixtureFetcher({ "https://blog.cloudflare.com/rss/": feed });
  const sources = await readPublicationWindows(fetcher, "Workers");
  const blog = sources.find(s => s.source === "blog")!;
  expect(blog).toMatchObject({ matched: 1, body_search: { withheld_bodies: 1 }, items: [{ matched_in: "body" }] });
  expect(blog.items[0]!.excerpt).toContain("Workers");
  expect(blog.items[0]!.excerpt).not.toContain(token);
  expect(JSON.stringify(blog.items)).not.toContain(id.replace(hidden, ""));
});

it("excludes indented block examples and retains indented paragraph continuations across CRLF", () => {
  const article = ["    # Release", "", "# Release", "    heading-adjacent example", "\tmore code", "", "A paragraph",
    "    wraps here,", " \tand here.", "", "   \tcode with a tab stop", "    ## Related tags", "", "    second chunk of code",
    "# Details", "~~~js", "fenced example", "~~~", "    code after a fence", "", "Final paragraph."].join("\r\n");
  expect(markdownBody(article, "Release").text).toBe("A paragraph wraps here, and here. Details Final paragraph.");
});

it("keeps prose inside lists and quotes while dropping genuine code at each nesting level", () => {
  const article = ["# Release", "", "- Top", "", "    visible continuation", "", "    - nested bullet", "", "          nested code only", "",
    "> A quoted claim", ">", ">     quoted code only", "", "    top-level code only", "", "<!-- editorial note -->", "",
    "<aside hidden>Internal text.</aside>", "", "The [conclusion](https://example.invalid/unused-target)."].join("\r\n");
  expect(markdownBody(article, "Release").text).toBe("Top visible continuation nested bullet A quoted claim The conclusion.");
});
