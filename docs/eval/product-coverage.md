# Product research coverage, December 12, 2026

The public CLI read the Docs Directory (142 entries), the documentation index (113 entries), and the
commercial portfolio (68 entries). The documentation sources shared 106 roots. The resulting inventory
contained 149 documentation roots and 68 separately identified commercial listings. These counts include
documentation collections, families, and commercial variants.

The full-inventory check exercised the same bounded reader used by `products compare`, without a search term.
Of 217 listing IDs, 213 yielded at least one direct source excerpt and four yielded only related material.

| Listing with related evidence | Relationship observed |
| --- | --- |
| `product:casb` | A documentation entry has the same unique display name. |
| `product:client-side-security` | A documentation entry has the same slug. |
| `product:page-shield` | The seller redirected the request to Client-Side Security. A documentation root matches the destination slug. |
| `product:secure-web-gateway` | The seller redirected to Gateway. The destination links to Cloudflare One documentation. |

The result retains these relationships and the requested and resolved URLs. A quoted passage, a name match
and an assessment that a particular deployment meets a requirement are separate pieces of evidence. The
comparison leaves project fit unassessed. A specific query can legitimately return fewer matching excerpts.

A separate installed-package trial started with a routing requirement, found Argo Smart Routing and saved an
exact commercial-page quotation using the public address in `requested_url_ref`. The issuer redirected to the
canonical page for the same offering. A subsequent source sync verified the quotation again.

Run `node scripts/product-index-health.ts --evidence` after installing the dependencies to repeat the audit.
The daily workflow records listing changes and the weekly probe reports evidence coverage. The offline
regression also enumerates all pages of the packaged snapshot, compares every ID through the CLI and requires
a follow-up Action for every listing-only result.

[Docs Directory](https://developers.cloudflare.com/directory/),
[global documentation index](https://developers.cloudflare.com/llms.txt),
[commercial portfolio](https://www.cloudflare.com/products/).

## Finding a product from a requirement

On December 12 we searched the same 217-entry snapshot with the v0.4.0 search and the updated search.
For each capability, we combined its English and Japanese lexicon entries, removed duplicates within that
capability and looked for at least one corresponding product URL in the first five results. We used the
updated set of 205 expressions for both runs, including two new Japanese variants. The tagged version found
a match for 77 expressions and the updated version for 205. The regression runs in
[`test/discover/catalog.test.ts`](../../test/discover/catalog.test.ts).

This checks whether the search can retrieve its own catalog entries. It does not measure how often an agent
chooses a suitable architecture for a new project. The [single-session comparison](bc-comparison.md) tested
that earlier review workflow with a different protocol.

In a live search for `同じ予約枠の二重予約を防ぐ`, the tag returned 29 listings without D1 or Durable Objects.
The updated search returned D1, Durable Objects and R2 with different conditions. The R2 hint concerns
creating a key only if it does not already exist. The live comparison of D1, KV and Durable Objects found no
matching excerpts for that query. All three results kept `fit: "not_assessed"` and an action to inspect the
documentation.

## Blog and release announcements

The 0.4.0 public CLI also checked for announcements on December 12. The recent Blog RSS held 20 items. Searching their titles and summaries for `packfiles` found zero matches. Searching the visible article text in the same feed found one. The result identified a body match in Cloudflare's December 10 article about scaling Git storage. [Cloudflare Blog article](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/)

An archive search for `control plane` read all five official article sitemaps. They contained 3,716 distinct article URLs outside the language-specific paths. The first request checked 20 RSS items and 14 additional article pages. It found Cloudflare's October 13 D1 article, which had fallen out of that RSS feed. The date came from the article's publication metadata. Sitemap modification times determine the order in which pages are considered. [D1 article](https://blog.cloudflare.com/d1-control-plane/) · [Blog sitemaps](https://blog.cloudflare.com/sitemap.xml)

The same request read 100 Developer Changelog entries across four pages and examined 500 Wrangler releases. Each source reports its own status, limits and match count. `primary_examined` and `primary_scan_limited` describe the original feed or changelog separately from the articles added by the archive. The CLI can withhold text it cannot safely show. Finding a URL, reading a bounded portion of its prose and verifying a project's required capability are separate observations. [Developer Changelog](https://developers.cloudflare.com/changelog/) · [Wrangler release notes](https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/CHANGELOG.md)


With the query `Workers`, the second Blog archive page read 24 more articles and matched seven. The first five matches and the two at publication offset 5 were available separately. The Blog reported a third archive page. A separate regression followed every continuation of a fixed 57-article fixture through both the CLI and stdio MCP and compared the returned stable IDs.
