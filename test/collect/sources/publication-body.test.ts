import { expect, it } from "vitest";
import { markdownBody, rssBody } from "../../../src/collect/sources/publication-body.ts";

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
