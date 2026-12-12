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
