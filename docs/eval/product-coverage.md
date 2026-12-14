# Product research coverage, December 13, 2026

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

### Check the cited facts

On December 13 at 13:23 UTC, the check confirmed 177 distinct quotations across 113 source URLs.
The 34 products with documented capabilities, gaps or recorded stages cite 117 passages. The 33 products
with plan mappings cite 57 passages, eight of them shared with the first group. Twelve citations cover
integration examples, including one already required by Web Search. The preceding v0.6.0 check confirmed
161 quotations across 105 pages.
The check compared both passage and context. The earlier v0.5 check at 19:09 UTC confirmed 150 citations
across 95 pages. Two D1 quotes include a text-style selector on an external-link arrow. The displayed version of
the arrow omits the selector and carries `link_marker_normalized: true`. The original text is still compared
to the source.

`node scripts/product-index-health.ts --evidence` now runs this check alongside the listing probe. The JSON
artifact reports the number confirmed and lists the IDs and states of any pending citations. A failure to
confirm one of these passages requires investigation even if all the index pages can be read. This check
covers product references, plan conditions and the integration examples in [the design list](../../src/discover/choices.ts).
It leaves the project ledger untouched.

For the separate study of architecture choices and the role-by-role lookup, see the
[service selection study](service-selection.md).

## Shortlist quality

Run `pnpm eval:shortlist` from the checkout. It searches the same 217 listing IDs offline, prints
the first five matches and gives the exact position of the first expected ID. One request counts at most
once, including cases with two acceptable products. A product family and a child service have different IDs.

| Input to search | Requests | First result | First three | First five |
| --- | ---: | ---: | ---: | ---: |
| Development requests, v0.4.0 | 24 | 1 | 2 | 3 |
| Development requests, 89c1d03 | 24 | 4 | 5 | 5 |
| Development requests, v0.5.0 | 24 | 14 | 21 | 21 |
| Independent requests, v0.4.0 | 28 | 1 | 2 | 3 |
| Independent requests, 89c1d03 | 28 | 3 | 5 | 6 |
| Independent requests, v0.5.0 | 28 | 13 | 18 | 20 |
| Short English topics for the same 28, v0.5.0 | 28 | 18 | 19 | 22 |
| Same 28 after reviewing misses, v0.10.0 | 28 | 14 | 19 | 21 |
| Short English topics after reviewing misses, v0.10.0 | 28 | 19 | 20 | 23 |

Repeating this check on December 13 produced the same counts as v0.5.0 for all three inputs. This
measures the listing search in isolation. [Option selection](service-selection.md) also checks which
products appear together in a design.

The [development sample](../../evals/shortlist/development.json) was written separately from the initial
implementation. We saw its misses and used them to improve search vocabulary. The second author wrote the
[independent sample](../../evals/shortlist/independent.json) without access to the vocabulary, code, earlier
sample or rankings. Both are public synthetic workloads. The second sample has 14 English and 14 Japanese
requests. It covers 28 distinct targets, including 11 outside the development sample. A matching ID was in the
first five for 11 English and nine Japanese requests. The workloads differ by language.

A separate agent saw just the 28 requests and wrote one short [English topic](../../evals/shortlist/topics.json)
for each. Through v0.9.0 a hit appeared in either list for 24 of 28. This can require inspecting ten entries. Four requests
still missed their exact targets in both searches, involving private interconnect, a WebRTC relay, shared
secrets and bulk redirects. The relay search returned the more specific `realtime/turn` first. The target
remained `realtime`, so it counted as a miss. See the [label sources](../../evals/shortlist/README.md).

In v0.9.0, even the literal term `Bulk Redirects` returned no offline listings. The
[Cloudflare guide](https://developers.cloudflare.com/rules/url-forwarding/) places Single Redirects
and Bulk Redirects under Rules. Version 0.10.0 adds bilingual retrieval terms for that entry.
For ambiguous phrases such as `URL forwarding`, the meaningful words must appear together in order.
A match is an inferred lead. Check the rule type, source limits and availability for your project.

We saw the missed site migration request before improving search. In the rerun, that request and
its short English topic both ranked Rules first. The other 27 ranks for each input stayed the same.
Searching both ways found a target in either top five for 25 of 28, or either top ten for 28 of 28.
This can require inspecting up to 20 results. The original labels and prompts remain unchanged.
These counts now track regressions on known questions. Measure generalization on a fresh sample.

We compared the search modules from [v0.4.0](https://github.com/ojungo69/flareplan/tree/v0.4.0)
and [89c1d03](https://github.com/ojungo69/flareplan/tree/89c1d03b06f64ce05945cc2e0c2138b3f2ff27f4)
using the same listing snapshot. These are retrieval checks. They do not measure architecture quality, agent
reasoning, the percentage of supported Cloudflare products or an advantage over Cloudflare's official tools.

## From a lead to evidence

### Changelog link formats

The Cloudflare Changelog changed during the December 14, 2026 release check. At 16:07 UTC,
v0.10.0 flagged a partial read. Its link parser skipped the new
[Workers AI post](https://developers.cloudflare.com/changelog/post/2026-12-14-deepseek-v4.1-flash-1214-workers-ai/)
because the URL contained `v4.1`. Replaying the same front page with v0.10.1 read all 25 entries
and surfaced that post. The reader still reports skipped entries and an incomplete read for a
page that mixes valid and malformed URLs.

We also tested one synthetic heading per Changelog post URL in the
[documentation sitemap](https://developers.cloudflare.com/sitemap-0.xml). Of 1,620 paths, the old
parser missed 40 with dots, 28 with uppercase letters and one with an underscore. The new parser
preserved all 1,620 URLs exactly. This tested the URL format only. Online research still reports
the number of entries actually read in each request.

### Short product names in update requests

On December 14, 2026 at 13:37 UTC, we compared `recommend` in v0.9.0 and the v0.10.0
candidate. We used the same clock and reused the first response to each public URL across both
runs. All three publication sources were readable. Each cell counts the announcement leads shown
for that request, before checking whether the announced change helps a project.

| Query | v0.9.0 | v0.10.0 candidate |
| --- | ---: | ---: |
| K2の最新情報は？ | 0 | 2 |
| D1の新機能は？ | 0 | 2 |
| Recent R2 changes | 0 | 2 |
| KV updates | 0 | 2 |
| WAF updates | 0 | 4 |

The K2 results included [that day's Consume latency change](https://developers.cloudflare.com/changelog/post/2026-12-14-consume-read-throughput/).
Some hits were mentions in Wrangler releases. All twelve results were product matches, with
`direct_match: false`. This small comparison tests a known omission. It cannot measure accuracy on
unseen questions or guarantee complete coverage. Feeds change, so the [regression tests](../../test/discover/recent-options.test.ts)
use fixed examples, including a model number, an excluded product and an ambiguous label.

### Matching releases to products and decisions

The release reader joins Changelog product tags and Blog documentation links to exact product roots
in the index. An article can mention multiple services. A direct wording match only permits an
investigation. It cannot supply a capability, a release stage, a plan entitlement or a project decision.

Three reproducible checks exercise this boundary with synthetic public sources.

| Case | Expected result | Test |
| --- | --- | --- |
| A new product shares a name with a sales page | A matching documentation tag identifies the documentation root. A mismatched or incomplete set of tags leaves the attribution open. | [Announcement matching](../../test/discover/recent-options.test.ts) |
| A Blog post mentions an unrelated product far from the matched paragraph | The link remains reading material. It cannot identify the provider of the requested function. | [Recommendation](../../test/commands/recommend.test.ts) |
| A decision's products appear after the first five news items | The decision search can still surface them, with its own pagination and publication timing. A passed-over option is distinct from a selected one. | [Decision review](../../test/commands/service-updates.test.ts) |

Run `pnpm exec vitest run test/discover/recent-options.test.ts test/commands/recommend.test.ts test/commands/service-updates.test.ts`.
The tests include unrecognized links, missing sources, clipped product names, invalid dates and an
unrelated change to a similarly named product. Their success does not measure recall on future releases.

The package includes English and Japanese workload phrases for all 217 listing IDs. The live listing indexes
remain searchable for newly added products. The reviewed capability catalog covers 34 products and 52
capabilities. Its [vocabulary regression](../../test/discover/catalog.test.ts) checks 669 expressions, counting
duplicates once per capability. That test checks the tool's own vocabulary independently of the samples above.

For the requirement `同じ予約枠の二重予約を防ぐ`, a live v0.5.0 comparison with `--verify` checked nine
citations for KV, D1, Durable Objects and R2. The product overviews alone yielded no direct excerpt for the
Japanese phrase. The cited guides still contained all nine passages in context. These covered a documented
gap in KV, a conditional D1 write, coordination with a Durable Object and conditional writes to an R2 key.
All results retained `fit: "not_assessed"`.

The [MCP restart test](../../test/mcp/server.test.ts) records the booking decision, starts a fresh server
with an altered source fixture, and reads the impact again offline in a third process. It verifies that the
decision's original reason for rejecting KV travels with the impact. In a separate fixture, the source still
contains the quote but its context has changed. That case asks for review without asserting the product changed.

## Blog and release announcements

The December 13 audit saw 3,716 Blog sitemap references. It examined 32 articles, 100 Changelog
entries and 500 Wrangler releases. December 11 was the most recent publication day in the Blog and
Changelog samples. All three readers reported incomplete historical coverage. An absence in this
sample says nothing about earlier releases.

The 0.4.0 public CLI also checked for announcements on December 12. The recent Blog RSS held 20 items. Searching their titles and summaries for `packfiles` found zero matches. Searching the visible article text in the same feed found one. The result identified a body match in Cloudflare's December 10 article about scaling Git storage. [Cloudflare Blog article](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/)

An archive search for `control plane` read all five official article sitemaps. They contained 3,716 distinct article URLs outside the language-specific paths. The first request checked 20 RSS items and 14 additional article pages. It found Cloudflare's October 13 D1 article, which had fallen out of that RSS feed. The date came from the article's publication metadata. Sitemap modification times determine the order in which pages are considered. [D1 article](https://blog.cloudflare.com/d1-control-plane/) · [Blog sitemaps](https://blog.cloudflare.com/sitemap.xml)

The same request read 100 Developer Changelog entries across four pages and examined 500 Wrangler releases. Each source reports its own status, limits and match count. `primary_examined` and `primary_scan_limited` describe the original feed or changelog separately from the articles added by the archive. The CLI can withhold text it cannot safely show. Finding a URL, reading a bounded portion of its prose and verifying a project's required capability are separate observations. [Developer Changelog](https://developers.cloudflare.com/changelog/) · [Wrangler release notes](https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/CHANGELOG.md)


With the query `Workers`, the second Blog archive page read 24 more articles and matched seven. The first five matches and the two at publication offset 5 were available separately. The Blog reported a third archive page. A separate regression followed every continuation of a fixed 57-article fixture through both the CLI and stdio MCP and compared the returned stable IDs.

### Announcements for separate jobs

On December 12 UTC the 0.5.0 release candidate searched from a Japanese request to investigate
new approaches for a development environment. The original sentence named no product.
We passed `isolated shell execution` and `packfiles` as separate roles and enabled `--archive`.
It considered 37 Blog entries, 100 Changelog entries and the first 50 of 500 Wrangler releases.
Both Blog results matched in the body. The [Git storage article](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/)
matched role 1 and [the Sandboxes announcement](https://blog.cloudflare.com/sandbox-ga/) matched role 0.

During development a Linux article about sandboxing appeared as a product match. Product names now use
exact word boundaries. Matching roles can still use word variants such as `packfile` for `packfiles`.
The example demonstrates retrieval. Neither excerpt established the compatibility of the two services.

### Project constraint example

A development check used the request `ビルド環境を使い捨てにして、作業の履歴だけ残したい。`
with an existing Worker. With no role phrases the report had no proposed design. When we specified
`isolated code execution` and `Git repositories`, it proposed Sandbox and Artifacts together. Those
roles introduce a specific interpretation of “history.” Confirm whether the user needs a Git repository
or only a build log. The original sentence alone does not require Git.

We replayed the three conditions against a shared, in-memory set of 53 public URLs on December 12 UTC.
The two role-assisted reports each contained 14 current references. Workers Free led to a plan change for
Sandbox. Workers Paid removed that change. Neither run verified account entitlements. We used the initial
miss to improve role recognition. This is a regression example outside the independent study.

The [general availability announcement](https://developers.cloudflare.com/changelog/post/2026-04-13-containers-sandbox-ga/)
covers the products. A [sandbox container](https://developers.cloudflare.com/sandbox/#containers) uses the [Durable Object scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/), which is in public beta. The [integration example](https://developers.cloudflare.com/artifacts/examples/sandbox-sdk-artifacts/)
illustrates a particular SDK workflow. These are three separate questions.

### Direct role matches in 0.5.1

Retesting the published 0.5.0 tag revealed a regression in the earlier example. The [inference engine article](https://blog.cloudflare.com/open-sourcing-infire/)
mentioned the environment used for a performance measurement. That related phrase competed with the
specific shell requirement. The tool returned the Git article and the performance article.

We passed the same 43 public responses to the tagged version and the fix on December 12 at 20:58 UTC.
Both examined 37 Blog entries, with six matches and two slots. With the fix the displayed passages were
about [Git packfiles](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/) and
[isolated shells](https://blog.cloudflare.com/sandbox-ga/). Reversing the role order preserved the
same two articles and changed the role indexes accordingly. This is a targeted regression check.
The article matches do not settle whether these services fit a given project.

To repeat the search on the current sources, run this from a checkout with dependencies installed.

```sh
node src/cli.ts recommend --query "既存の開発環境で別々の役割に使える新しい仕組みを探したい" --roles "isolated shell execution,packfiles" --current workers --workers-plan free --archive --allow-needs --json
```

Source windows and article contents change. Inspect `emerging.leads` and resolve the title, excerpt and URL
references against `untrusted`. A direct hit can be a short phrase or a word variant.
