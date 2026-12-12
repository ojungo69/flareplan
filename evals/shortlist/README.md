# Public shortlist samples

Run `pnpm eval:shortlist` from the repository root. The evaluator uses the packaged index. It has no
network access, project state or account input. Only the request or the separate English topic reaches the
ranker. The labels are product IDs worth investigating for a requirement. They cannot certify project fit.

Read the [measurements and limitations](../../docs/eval/product-coverage.md#shortlist-quality).
The two sample authors worked independently. We used the first sample during development. A third author
received just the second set of requests, with all product labels removed, to write the short English topics.
This directory contains synthetic, public cases. New comparisons should preserve each original ID and label.

| File | SHA-256 |
| --- | --- |
| [development.json](development.json) | `3f153b372d8557041b978e5ad9b572e2865a47d50e19f1d8041265d27f8ff105` |
| [independent.json](independent.json) | `06f0efc137ea00e196093959e16fae97f0d0a551ff5aa2e58c2883bd08df84d8` |
| [topics.json](topics.json) | `e6bc4eaa9346d9b5ef6031f0c65e9aa86c4270635b4ed1a39a6288596d9a1469` |

## Development requests

- en-01 — [Durable Objects](https://developers.cloudflare.com/durable-objects/)
- en-02 — [Hyperdrive](https://developers.cloudflare.com/hyperdrive/)
- en-03 — [Sandboxes](https://developers.cloudflare.com/sandbox/), [Containers](https://developers.cloudflare.com/containers/)
- en-04 — [Email Service](https://developers.cloudflare.com/email-service/)
- en-05 — [Waiting Room](https://developers.cloudflare.com/waiting-room/)
- en-06 — [Cloudflare Images](https://developers.cloudflare.com/images/)
- en-07 — [Cloudflare Web Analytics](https://developers.cloudflare.com/web-analytics/), [Metrics dimensions](https://developers.cloudflare.com/web-analytics/data-metrics/dimensions/)
- en-08 — [AI Gateway](https://developers.cloudflare.com/ai-gateway/)
- en-09 — [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/)
- en-10 — [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/), [Sandboxes](https://developers.cloudflare.com/sandbox/), [Running JavaScript](https://developers.cloudflare.com/sandbox/get-started/dynamic-workers/)
- en-11 — [Zaraz](https://developers.cloudflare.com/zaraz/)
- en-12 — [Browser Run](https://developers.cloudflare.com/browser-run/)
- ja-01 — [D1](https://developers.cloudflare.com/d1/)
- ja-02 — [R2](https://developers.cloudflare.com/r2/), [S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/)
- ja-03 — [Queues](https://developers.cloudflare.com/queues/)
- ja-04 — [Stream](https://developers.cloudflare.com/stream/)
- ja-05 — [AI Search](https://developers.cloudflare.com/ai-search/)
- ja-06 — [Turnstile](https://developers.cloudflare.com/turnstile/)
- ja-07 — [Workflows](https://developers.cloudflare.com/workflows/)
- ja-08 — [Load Balancing](https://developers.cloudflare.com/load-balancing/)
- ja-09 — [Artifacts](https://developers.cloudflare.com/artifacts/)
- ja-10 — [Agents](https://developers.cloudflare.com/agents/)
- ja-11 — [DMARC Management](https://developers.cloudflare.com/dmarc-management/)
- ja-12 — [Data Localization Suite](https://developers.cloudflare.com/data-localization/)

## Independent requests

The first path segment of the overview URL supplies the label. The additional links give details for specific requirements.

| Request | Overview | Further detail |
| --- | --- | --- |
| en-01 | [workflows](https://developers.cloudflare.com/workflows/) | — |
| en-02 | [hyperdrive](https://developers.cloudflare.com/hyperdrive/) | — |
| en-03 | [artifacts](https://developers.cloudflare.com/artifacts/) | — |
| en-04 | [waiting-room](https://developers.cloudflare.com/waiting-room/) | — |
| en-05 | [network-interconnect](https://developers.cloudflare.com/network-interconnect/) | — |
| en-06 | [ai-gateway](https://developers.cloudflare.com/ai-gateway/) | — |
| en-07 | [browser-run](https://developers.cloudflare.com/browser-run/) | [pdf-endpoint](https://developers.cloudflare.com/browser-run/quick-actions/pdf-endpoint/) |
| en-08 | [dmarc-management](https://developers.cloudflare.com/dmarc-management/) | — |
| en-09 | [r2](https://developers.cloudflare.com/r2/) | [api](https://developers.cloudflare.com/r2/api/s3/api/) |
| en-10 | [realtime](https://developers.cloudflare.com/realtime/) | [turn](https://developers.cloudflare.com/realtime/turn/) |
| en-11 | [network-error-logging](https://developers.cloudflare.com/network-error-logging/) | — |
| en-12 | [api-shield](https://developers.cloudflare.com/api-shield/) | [schema-learning](https://developers.cloudflare.com/api-shield/management-and-monitoring/endpoint-management/schema-learning/) |
| en-13 | [time-services](https://developers.cloudflare.com/time-services/) | [nts](https://developers.cloudflare.com/time-services/nts/) |
| en-14 | [flagship](https://developers.cloudflare.com/flagship/) | — |
| ja-01 | [durable-objects](https://developers.cloudflare.com/durable-objects/) | — |
| ja-02 | [d1](https://developers.cloudflare.com/d1/) | — |
| ja-03 | [tunnel](https://developers.cloudflare.com/tunnel/) | — |
| ja-04 | [images](https://developers.cloudflare.com/images/) | — |
| ja-05 | [data-localization](https://developers.cloudflare.com/data-localization/) | — |
| ja-06 | [load-balancing](https://developers.cloudflare.com/load-balancing/) | — |
| ja-07 | [vectorize](https://developers.cloudflare.com/vectorize/) | [query-vectors](https://developers.cloudflare.com/vectorize/best-practices/query-vectors/) |
| ja-08 | [web-analytics](https://developers.cloudflare.com/web-analytics/) | [dimensions](https://developers.cloudflare.com/web-analytics/data-metrics/dimensions/) |
| ja-09 | [stream](https://developers.cloudflare.com/stream/) | — |
| ja-10 | [secrets-store](https://developers.cloudflare.com/secrets-store/) | — |
| ja-11 | [queues](https://developers.cloudflare.com/queues/) | — |
| ja-12 | [rules](https://developers.cloudflare.com/rules/) | [parameters](https://developers.cloudflare.com/rules/url-forwarding/bulk-redirects/reference/parameters/) |
| ja-13 | [registrar](https://developers.cloudflare.com/registrar/) | — |
| ja-14 | [byoip](https://developers.cloudflare.com/byoip/) | — |
