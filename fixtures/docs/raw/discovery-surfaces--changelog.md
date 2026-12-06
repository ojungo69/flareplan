---
agent:
  instructions: "Use this search API to find relevant content across this site with keywords or natural-language queries, instead of crawling individual pages. Results are returned in Markdown."
  endpoint: "https://developers.cloudflare.com/.well-known/search?q={query}"
  method: "GET"
  documentation: "https://developers.cloudflare.com/ai-search/how-to/search-for-agents/"
title: Changelogs
image: https://developers.cloudflare.com/og-changelog.png
---

[Skip to content](#main-content)

All products

Product groups

AI

Analytics

Application performance

Application security

Cloudflare One

Consumer services

Core platform

Developer platform

Docs collections

Media

Network security

Privacy

Storage

Products

1.1.1.1 (DNS Resolver)

Access

Agent Lee

Agents

AI Crawl Control

AI Gateway

AI Search

Analytics

API Shield

Artifacts

Audit Logs

Automatic Platform Optimization

Basin

Basin Catalog

Basin Pipelines

Basin SQL

Billing

Bots

Browser Isolation

Browser Run

BYOIP

Cache / CDN

CASB

Challenges

China Network

Cloud Workload Security

Cloudflare CLI

Cloudflare for SaaS

Cloudflare Fundamentals

Cloudflare Images

Cloudflare Mesh

Cloudflare Network Firewall

Cloudflare One

Cloudflare One Appliance

Cloudflare One Client

Cloudflare Tunnel

Cloudflare Tunnel for SASE

Cloudflare WAN

Cloudflare Web Analytics

Containers

D1

Data Localization Suite

Data Loss Prevention

Digital Experience Monitoring

DNS

Durable Objects

Email security

Email Service

Flagship

Gateway

Go SDK

Hyperdrive

K2

KV

Load Balancing

Log Explorer

Logpush

Logpush Connectors

Logs

Magic Transit

Monetization Gateway

Multi-Cloud Networking

Network Flow

Network Interconnect

Notifications

Organizations

Pages

Privacy Proxy

Queues

R2

Radar

Realtime

Registrar

Resource Tagging

Risk Score

Rules

Sandboxes

SDK

Secrets Store

Security Center

Security Overview

Spectrum

Speed

SSL/TLS

Stream

Support

Terraform

Turnstile

Vectorize

WAF

Web Search API

Workers

Workers AI

Workers Analytics Engine

Workers for Platforms

Workers VPC

Workflows

Zaraz

No products found.

[View RSS feeds](https://developers.cloudflare.com/fundamentals/new-features/available-rss-feeds/) [Subscribe to RSS](https://developers.cloudflare.com/changelog/rss/index.xml)

Dec 4, 2026

[<h2>Control spend and model access with AI Gateway policies</h2>](https://developers.cloudflare.com/changelog/post/2026-12-04-policies/)

[AI Gateway](https://developers.cloudflare.com/ai-gateway/)

You can now control who can use which models and providers on your gateway, and how much each user or team can spend, with AI Gateway [policies](https://developers.cloudflare.com/ai-gateway/features/policies/). Policies use the verified identity of the caller from [Cloudflare Access](https://developers.cloudflare.com/ai-gateway/configuration/cloudflare-access/), such as the user's email or identity provider (IdP) groups, or values you pass in [custom metadata](https://developers.cloudflare.com/ai-gateway/observability/custom-metadata/).

With policies, you can:

- Give a team or an email domain a shared monthly budget.
- Cap spend for each individual user, including inside a shared team budget.
- Block an IdP group from expensive models, or allow it to use only specific models.

Each policy targets an identity and a set of models or providers, then allows, blocks, or caps matching requests. Spend caps reset hourly, daily, weekly, or monthly on UTC boundaries. Use **Test policies** in the dashboard to check how your policies handle a request before it reaches real traffic.

The following policy blocks members of the `contractors` IdP group from all Claude Opus models:

```json
{
	"name": "Block contractors from Claude Opus",
	"actor": "company:all",
	"resource": { "models": ["anthropic/claude-opus-*"] },
	"condition": "\"contractors\" in cf.user.groups",
	"action": { "type": "block" }
}
```

Policies replace [spend limits](https://developers.cloudflare.com/ai-gateway/features/spend-limits/), which are now deprecated. Existing spend limit rules continue to work. To move them to policies, refer to [Migrate from spend limits](https://developers.cloudflare.com/ai-gateway/features/policies/#migrate-from-spend-limits).

For more details, refer to the [Policies documentation](https://developers.cloudflare.com/ai-gateway/features/policies/).

Dec 4, 2026

[<h2>Kitesurf adds WebMCP updates, custom elements, and rendering improvements</h2>](https://developers.cloudflare.com/changelog/post/2026-12-04-kitesurf-updates/)

[Browser Run](https://developers.cloudflare.com/browser-run/)

[Kitesurf](https://developers.cloudflare.com/browser-run/kitesurf/), Cloudflare's experimental browser engine for AI agents, has new features and fixes in Browser Run since it became [open source](https://developers.cloudflare.com/changelog/post/2026-11-12-kitesurf-open-source/).

#### WebMCP updates

[WebMCP](https://developers.cloudflare.com/browser-run/features/webmcp/) support now follows the latest version of the spec:

- Tool events, such as `toolactivated` and `toolcancel`, fire on `document.modelContext`.
- Pages can call `document.modelContext.waitForToolsUntil()` to say that they are still registering tools.
- CDP clients receive each tool's consequential and debugging hints.

#### Custom elements

Custom elements now upgrade as the HTML spec defines. `customElements.define()` and `customElements.upgrade()` upgrade existing elements at once, including elements inside shadow trees. More pages built with web components now render and behave correctly.

#### Rendering improvements

- Kitesurf now draws CSS `filter` and `backdrop-filter`, `background-clip: text`, `-webkit-text-fill-color`, and `text-shadow`.
- `:hover` styles now apply when the pointer moves over an element, so CSS hover menus open.
- Responsive images now use the `sizes` attribute and the `media` condition of `<picture>` sources to select an image, as browsers do.
- CSS grid layout, `corner-shape`, `clip-path`, 3D transforms, and inline SVG fill and stroke are more accurate.

#### Lower memory use

The engine now holds less memory for the DOM, layout, styles, and rendering.

#### Other changes

- **Dark mode:** `Emulation.setEmulatedMedia` now applies `prefers-color-scheme` to CSS and `matchMedia()`. Playwright's `colorScheme` option and Puppeteer's `page.emulateMediaFeatures()` now work.
- **Reuse a Playwright login:** The `Kitesurf.setStorageState` CDP command loads the cookies and `localStorage` from a Playwright [`storageState` ↗︎](https://playwright.dev/docs/auth) file.
- **`localStorage` across pages:** A change to `localStorage` now reaches the other open pages of the same origin at once, and fires `storage` events. Kitesurf also supports the CDP `DOMStorage` domain.
- **Navigation:** Back and forward navigation restores the scroll position, and supports `history.scrollRestoration`. A link with `target="_blank"` no longer replaces the current page.
- **Forms:** A focused `<select>` element now responds to the arrow keys, Home, End, and typing an option's first letters.
- **Fonts:** Web fonts declared with `@font-face` in a `<style>` element, or loaded with the `FontFace` API, now render. Korean text now renders, and Japanese and Traditional Chinese text use their regional glyph shapes.
- **Searchable PDFs:** PDFs from `Page.printToPDF` now have correct text for Arabic, Chinese, Japanese, Korean, ligatures, and right-to-left scripts, so you can copy and search the text.

Kitesurf now passes 1,574,685 of 1,739,334 [Web Platform Tests (WPT) ↗︎](https://kitesurf.dev/wpt) subtests.

Track WPT progress and [performance benchmarks ↗︎](https://kitesurf.dev/benchmarks) on [kitesurf.dev ↗︎](https://kitesurf.dev/). For more information, refer to the [Kitesurf documentation](https://developers.cloudflare.com/browser-run/kitesurf/).

Dec 4, 2026

[<h2>Recover access to your User Profile after losing your 2FA device.</h2>](https://developers.cloudflare.com/changelog/post/2026-12-03-self-serve-user-recovery/)

[Cloudflare Fundamentals](https://developers.cloudflare.com/fundamentals/)

If you lose your two-factor authentication (2FA) device and backup codes, you can now recover your Cloudflare user profile without contacting Support. Recovery requires an email verification code, the charge amount in USD and charge date from your most recent invoice, and the payment details on file(card or PayPal).

#### What's new

- **Recovery center**: The [Recovery center ↗︎](https://dash.cloudflare.com/account-recovery) brings all user profile recovery options together in one place. Get help if you forget your password, lose your 2FA device, lose access to your sign-in email, or forget which email you use to sign in.
- **Billing verification**: You confirm ownership of your email address with a one-time code. You then enter the charge amount(USD) and charge date from your most recent invoice, along with the payment details on file(card or PayPal). For card payments, provide the last four digits and expiration date.
- **24-hour cooling-off period**: After verification, there is a 24-hour wait before Cloudflare removes 2FA from your profile. Cloudflare will email you a cancellation link in case you did not request recovery.

To start recovery, select Trouble Signing In on the Cloudflare dashboard login page or go directly to the [Recovery center ↗︎](https://dash.cloudflare.com/account-recovery).

![Recovery center with options for a forgotten password, lost 2FA device, lost email access, and forgotten sign-in email](https://developers.cloudflare.com/cdn-cgi/image/onerror=redirect,width=1160,height=814,format=webp/_astro/recovery-center.CVgKFtMC.png)

For more information, refer to [Account recovery](https://developers.cloudflare.com/fundamentals/user-profiles/account-recovery/) and [Two-factor authentication](https://developers.cloudflare.com/fundamentals/user-profiles/2fa/).

Dec 4, 2026

[<h2>Lower latency and higher throughput for K2 Consume</h2>](https://developers.cloudflare.com/changelog/post/2026-12-04-consume-latency/)

[K2](https://developers.cloudflare.com/k2/)

[Consume](https://developers.cloudflare.com/k2/features/consume/) requests that return records now have 41% to 49% lower latency across percentiles, with median latency down from 1.19 seconds to 0.63 seconds. Subscriptions catching up on a backlog see 71% lower median latency and consume about 170% more batches per hour.

Each Consume first finds where in the stream its batch starts, then reads the records. We optimized this seek phase, so K2 starts reading records sooner.

![p95 latency of K2 Consume requests that return records, dropping by about half after the change](https://developers.cloudflare.com/cdn-cgi/image/onerror=redirect,width=1460,height=543,format=webp/_astro/k2-consume-latency.B44gqZai.png)

The following table shows the latency of Consume requests that return records:

| Percentile | Before | After | Change |
| --- | --- | --- | --- |
| Median | 1.19 s | 0.63 s | 47% lower |
| p90 | 2.41 s | 1.28 s | 47% lower |
| p95 | 2.73 s | 1.39 s | 49% lower |
| p99 | 3.43 s | 2.01 s | 41% lower |

The following table shows the latency of all Consume requests, including polls that return no new records:

| Percentile | Before | After | Change |
| --- | --- | --- | --- |
| p95 | 1.03 s | 0.85 s | 18% lower |
| p99 | 2.26 s | 1.31 s | 42% lower |

Subscriptions that are far behind the newest records see the largest reduction. Their median Consume latency dropped from 2.0 seconds to 0.6 seconds, so they catch up on a backlog sooner.

You do not need to change anything to get these improvements. They apply to every subscription and to the existing Consume API.

Dec 3, 2026

[<h2>Basin Catalog now supports object-level role-based access control</h2>](https://developers.cloudflare.com/changelog/post/2026-12-03-basin-catalog-object-rbac/)

[Basin Catalog](https://developers.cloudflare.com/basin-catalog/) [Basin](https://developers.cloudflare.com/basin/)

[Basin Catalog](https://developers.cloudflare.com/basin-catalog/) now supports object-level role-based access control (RBAC). You can scope account member policies and Account API tokens to specific catalogs, namespaces, tables, and views, instead of every catalog in your account.

Previously, Basin Catalog permissions applied to all catalogs in an account. Object-level access lets you follow the principle of least privilege. For example, you can give an analytics team read access to one namespace, and give an ingestion pipeline write access to only the tables it updates.

![Basin Catalog object picker in a permission policy, filtered to show the tables in a catalog](https://developers.cloudflare.com/cdn-cgi/image/onerror=redirect,width=2810,height=1586,format=webp/_astro/basin-rbac-picker.BzpB1YXK.png)

The update includes:

- **New roles** — Assign **Basin Catalog Object Reader** or **Basin Catalog Object Editor** to account members. Account API tokens use the **Basin Catalog Object** permission with **Read** or **Edit** access.
- **New scopes** — Select **Individual Basin Catalog objects** as the scope of a member policy, or **Specified Basin Catalog Objects** as the scope of an Account API token.

Object-level grants authorize catalog metadata operations only. To read or write table data, the member or token also needs R2 storage permissions on the bucket that stores the catalog.

For more information, refer to [Role-based access control](https://developers.cloudflare.com/basin-catalog/platform/role-based-access-control/).

Dec 3, 2026

[<h2>Basin SQL JSON functions now support documents up to 16 MiB</h2>](https://developers.cloudflare.com/changelog/post/2026-12-03-json-document-size-limit-increase/)

[Basin SQL](https://developers.cloudflare.com/basin-sql/) [Basin](https://developers.cloudflare.com/basin/)

[Basin SQL](https://developers.cloudflare.com/basin-sql/) JSON functions now accept JSON documents up to 16 MiB (16,777,216 bytes), increased from the previous 2,000-byte limit.

The higher limit lets you query full application events, telemetry records, and logs stored as JSON strings in Apache Iceberg tables without preprocessing or splitting fields. It applies across JSON scalar functions, including `json_get`, `json_get_str`, `json_get_int`, `json_contains`, and `json_length`.

For the full list of JSON functions and runtime constraints, refer to [JSON functions](https://developers.cloudflare.com/basin-sql/sql-reference/scalar-functions/#json-functions) and [Limitations and best practices](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/).

Dec 3, 2026

[<h2>Subscribe to Stream events with Queues</h2>](https://developers.cloudflare.com/changelog/post/2026-12-03-event-subscriptions/)

[Stream](https://developers.cloudflare.com/stream/) [Queues](https://developers.cloudflare.com/queues/)

You can now subscribe to [Stream](https://developers.cloudflare.com/stream/) events through [Queues event subscriptions](https://developers.cloudflare.com/queues/event-subscriptions/) and receive them on a queue. Process them with a Worker or an [HTTP pull consumer](https://developers.cloudflare.com/queues/configuration/pull-consumers/) to publish videos when they are ready, react to live broadcasts starting or stopping, or track caption and download progress.

Unlike webhooks, which send a fixed set of events to one URL, event subscriptions let you choose which events you receive and route them to multiple destinations. Create one subscription per queue to send different events to different consumers.

Stream publishes 14 event types across your account:

- **Videos**: `video_state.ready`, `video_state.updated`, `video_state.errored`
- **Live inputs**: `live_input.connected`, `live_input.disconnected`, `live_input.errored`
- **Captions**: `caption.created`, `caption.updated`, `caption.ready`, `caption.deleted`
- **Downloads**: `download.created`, `download.updated`, `download.ready`, `download.deleted`

To create a subscription, run the following command:

npmyarnpnpm

```
npx wrangler queues subscription create <QUEUE_NAME> --source stream --events video_state.ready,live_input.connected
```

```
yarn wrangler queues subscription create <QUEUE_NAME> --source stream --events video_state.ready,live_input.connected
```

```
pnpm wrangler queues subscription create <QUEUE_NAME> --source stream --events video_state.ready,live_input.connected
```

Refer to [Stream event subscriptions](https://developers.cloudflare.com/stream/event-subscriptions/) for all event types and example payloads.

Dec 3, 2026

[<h2>Disconnect Cloudflare Tunnel replicas from the dashboard</h2>](https://developers.cloudflare.com/changelog/post/2026-12-03-disconnect-replicas-dashboard/)

[Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) [Cloudflare Tunnel for SASE](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)

You can now disconnect [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) replicas from the Cloudflare dashboard. Before, this required the API.

On a tunnel's **Overview** tab, the **Replicas** section has two new actions:

- **Disconnect all** disconnects every `cloudflared` replica of the tunnel.
- The disconnect button in a replica's row disconnects only that replica.

Rotating a tunnel token stops `cloudflared` from opening new connections with the old token, but replicas that are already connected stay active. If your token is compromised, select **Also disconnect existing replicas** when you rotate the token. Cloudflare rotates the token first and then disconnects every replica, so they cannot reconnect with the old token.

![The Rotate Tunnel Token dialog with the Also disconnect existing replicas option](https://developers.cloudflare.com/cdn-cgi/image/onerror=redirect,width=937,height=672,format=webp/_astro/tunnel-rotate-token-disconnect-replicas.aXUh9uA6.png)

For more information, refer to [Rotate a compromised token](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/remote-tunnel-permissions/#rotate-a-compromised-token) and [Disconnect replicas](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/remote-tunnel-permissions/#disconnect-replicas).

Dec 3, 2026

[<h2>Self-host Workers and Durable Objects with workerd clustering (experimental)</h2>](https://developers.cloudflare.com/changelog/post/2026-12-03-workerd-self-hosted-durable-objects/)

[Workers](https://developers.cloudflare.com/workers/) [Durable Objects](https://developers.cloudflare.com/durable-objects/)

You can now run [Workers](https://developers.cloudflare.com/workers/) and [Durable Objects](https://developers.cloudflare.com/durable-objects/) as a multi-machine cluster on your own infrastructure with [`workerd` ↗︎](https://github.com/cloudflare/workerd), the open-source runtime behind Cloudflare Workers. Until now, `workerd` was primarily for local development because it ran as a single instance and stored data only on a local disk. Now several `workerd` instances can form one cluster that shares an object storage bucket. Documentation is at [workerd.dev ↗︎](https://workerd.dev/).

#### What this is useful for

- **Your own infrastructure:** Run inside your VPC, Kubernetes cluster, or on-premises hardware, next to internal services or within data residency limits.
- **Stateful AI agents:** Give each agent a Durable Object with SQLite memory and alarms. Idle agents are evicted from memory; their state stays in the bucket.
- **Real-time apps:** Give each chat room or collaborative document its own SQLite database, without a shared database or message broker.
- **Coordination:** Build locks, counters, and job schedulers, each a single Durable Object that every instance routes to.

#### How bucket-backed clustering works

Point multiple `workerd` instances at an object storage bucket that supports conditional writes — such as [Cloudflare R2](https://developers.cloudflare.com/r2/), Amazon S3, or Google Cloud Storage. `workerd` persists each [Durable Object](https://developers.cloudflare.com/durable-objects/) SQLite database in the bucket and uses conditional writes to choose one leader for each object, with no consensus service.

Any instance can accept a request for any object and forward it to the object's leader. To add capacity, start another instance against the same bucket. When an instance stops or fails, another instance takes over its objects without losing acknowledged writes.

#### Run standalone or in containers

`workerd` now reads `wrangler.json` and `wrangler.jsonc` directly, so an existing Workers project that uses only the [supported configuration keys ↗︎](https://workerd.dev/docs/cloudflare-compat/#wrangler-configuration) runs on your own machines unchanged. (Soon `workerd` will also read `worker.config.json`, using the schema that the `cf` command writes, in place of `wrangler.json`. Refer to [limitations ↗︎](https://workerd.dev/docs/limitations/) for other changes that are coming soon.)

npmyarnpnpm

```
npx workerd serve .
```

```
yarn workerd serve .
```

```
pnpm workerd serve .
```

For Docker or Kubernetes, every `workerd` release publishes the `docker.io/cloudflare/workerd` image for `linux/amd64` and `linux/arm64`:

*Dockerfiledockerfile*

```dockerfile
FROM docker.io/cloudflare/workerd:latest
COPY . /app/
```

The image has no esbuild, so set `"no_bundle": true` and make `main` an ES module that is already bundled.

#### Supported services

Previously, `workerd` natively supported only Workers and Durable Objects. You needed Miniflare and Wrangler to run projects that used D1, Workflows, and other services. Now more of the Cloudflare stack is built into the single `workerd` binary. Like the cluster support itself, these built-in services require `--experimental`. (In a cluster, KV and Queues still need a Cap'n Proto configuration, `config.capnp`; `wrangler.json` support is coming soon.)

| Service | Status | Cluster support |
| --- | --- | --- |
| [Workers](https://developers.cloudflare.com/workers/) | Supported | Yes |
| [Durable Objects](https://developers.cloudflare.com/durable-objects/) | Supported | Yes |
| [Durable Object Facets](https://developers.cloudflare.com/dynamic-workers/usage/durable-object-facets/) | Supported | Yes |
| [D1](https://developers.cloudflare.com/d1/) | Experimental | Yes |
| [R2](https://developers.cloudflare.com/r2/) | Experimental | Yes |
| [Workflows](https://developers.cloudflare.com/workflows/) | Experimental | Yes |
| [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) | Experimental | Yes |
| [Static Assets](https://developers.cloudflare.com/workers/static-assets/) | Experimental | Yes |
| [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) | Experimental | Yes |
| [Rate Limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) | Experimental | Per-instance |
| [KV](https://developers.cloudflare.com/kv/) | Experimental | Yes (`config.capnp`) |
| [Queues](https://developers.cloudflare.com/queues/) | Experimental | Yes (`config.capnp`) |

#### Get started

Clustering requires `--experimental`. Start each instance with the same bucket and the same cluster key, at least 32 bytes, and its own cluster address:

```sh
export WORKERD_CLUSTER_BUCKET=s3://BUCKET/PREFIX
export WORKERD_CLUSTER_KEY=...
npx workerd serve --experimental . --cluster-addr 10.0.0.1:7000
```

For R2 or S3, also set `AWS_ENDPOINT_URL`, `AWS_ACCESS_KEY_ID`, and `AWS_SECRET_ACCESS_KEY`; refer to the [cluster guide ↗︎](https://workerd.dev/docs/cluster/#settings).

A cluster is meant to run a single application whose code you trust. `workerd` is not a hardened sandbox. For details, refer to [security ↗︎](https://workerd.dev/docs/security/).

We're just getting started with `workerd` clustering; the purpose of this experimental release is to gather feedback. Please open issues in [github.com/cloudflare/workerd ↗︎](https://github.com/cloudflare/workerd/issues) as you encounter them.

![](https://developers.cloudflare.com/icons/agents/claude/light.svg)![](https://developers.cloudflare.com/icons/agents/claude/dark.svg)![](https://developers.cloudflare.com/icons/agents/codex/light.svg)![](https://developers.cloudflare.com/icons/agents/codex/dark.svg)![](https://developers.cloudflare.com/icons/agents/cursor/light.svg)![](https://developers.cloudflare.com/icons/agents/cursor/dark.svg)![](https://developers.cloudflare.com/icons/agents/opencode/light.svg)![](https://developers.cloudflare.com/icons/agents/opencode/dark.svg)Copy promptPrompt copied!

For more information, refer to the [workerd documentation ↗︎](https://workerd.dev/docs/), including the [cluster guide ↗︎](https://workerd.dev/docs/cluster/), [Cloudflare compatibility ↗︎](https://workerd.dev/docs/cloudflare-compat/), [guarantees ↗︎](https://workerd.dev/docs/guarantees/), and [limitations ↗︎](https://workerd.dev/docs/limitations/).

Dec 2, 2026

[<h2>Route requests to any provider that offers a model with multi-provider routing</h2>](https://developers.cloudflare.com/changelog/post/2026-12-02-multi-provider-routing/)

[AI Gateway](https://developers.cloudflare.com/ai-gateway/)

AI Gateway now supports multi-provider routing. When it is on, a request for a model can go to any provider that serves that model. For example, a request for a Claude model can go to Anthropic or to Google Vertex AI.

Starting December 9, 2026, multi-provider routing is on by default for new gateways. Gateways created before then keep using the providers they use today until you turn the setting on.

To turn on multi-provider routing for an existing gateway, go to your gateway's **Settings** and turn on **Multi-Provider Routing**. To use the API, set `multiprovider_enabled` to `true` in the request body of a [`PUT` request to update the gateway](https://developers.cloudflare.com/api/resources/ai_gateway/methods/update/):

```json
{
	"multiprovider_enabled": true
}
```

When the setting is off, you can still choose a provider for a single request. Name the provider in the `cf-aig-allowed-providers` header. [Model aliases](https://developers.cloudflare.com/ai-gateway/features/routing/model-aliases/) can use every provider whether the setting is on or off.

With this release, more models are available from alternate providers on gateways with multi-provider routing:

- [`openai/gpt-oss-20b` ↗︎](https://dash.cloudflare.com/?to=/:account/ai/models/openai/gpt-oss-20b) and [`alibaba/qwen3.8-27b` ↗︎](https://dash.cloudflare.com/?to=/:account/ai/models/alibaba/qwen3.8-27b) on Groq.
- [Anthropic Claude models ↗︎](https://dash.cloudflare.com/?to=/:account/ai/models&authors=anthropic) on Google Vertex AI.
- [Google Gemini models ↗︎](https://dash.cloudflare.com/?to=/:account/ai/models&authors=google) on Google AI Studio.
- [`moonshotai/kimi-k3` ↗︎](https://dash.cloudflare.com/?to=/:account/ai/models/moonshotai/kimi-k3) and [`deepseek-ai/deepseek-v4.1-flash-1017` ↗︎](https://dash.cloudflare.com/?to=/:account/ai/models/deepseek-ai/deepseek-v4.1-flash-1017) on Fireworks.

More models and providers are on the way.

#### Set the provider order

You can also control which provider AI Gateway tries first for a model. Set the `cf-aig-provider-order` header to list the providers to try first. Set the `cf-aig-provider-sort` header to `price` to order the remaining providers by their input and output token price.

For example, [`anthropic/claude-haiku-5.5` ↗︎](https://dash.cloudflare.com/?to=/:account/ai/models/anthropic/claude-haiku-5.5) is available from Anthropic and Google Vertex AI. On a gateway with multi-provider routing on, this request tries Google Vertex AI first, and falls back to Anthropic:

```bash
curl "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/ai/v1/messages" \
  --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  --header "Content-Type: application/json" \
  --header "cf-aig-provider-order: google-vertex-ai" \
  --data '{
    "model": "anthropic/claude-haiku-5.5",
    "messages": [{ "role": "user", "content": "Reply with a short greeting." }],
    "max_tokens": 128
  }'
```

The provider order is a preference. It does not remove providers from the pool, and it does not add providers that the gateway does not allow. AI Gateway can still choose a different provider if the preferred one is unhealthy.

For more information, refer to [Multi-provider routing](https://developers.cloudflare.com/ai-gateway/features/routing/multi-provider-routing/).

Dec 2, 2026

[<h2>Cloud Workload Security supports Google Cloud</h2>](https://developers.cloudflare.com/changelog/post/2026-12-02-google-cloud-support/)

[Cloud Workload Security](https://developers.cloudflare.com/cloudflare-one/cloud-workload-security/)

[Cloud Workload Security (CWS)](https://developers.cloudflare.com/cloudflare-one/cloud-workload-security/) now supports Google Cloud, in addition to Cloudflare and Amazon Web Services (AWS). Route Google Cloud API requests through the CWS proxy to apply policy guardrails before requests reach Google Cloud.

You can use workload filters and policies to allow approved operations and, when enforcement is enabled, block requests that violate your rules. For example, apply stricter controls to production projects than to development projects.

Use `application.name == "GCP"` in workload and policy filters to select Google Cloud requests. Target projects and locations with the `application.gcp.project_id`, `application.gcp.project_number`, and `application.gcp.location` fields. The proxy evaluates each part of a Google Cloud batch request as its own request.

Google Cloud support requires version 0.2.0 or later of the CWS proxy. Upgrade your proxies before you use the new fields in filters.

Starting in this version, the systemd service installed by the proxy's Linux packages writes logs to `/var/log/cws-proxy/` with daily rotation.

For field descriptions and request handling, refer to [Supported cloud providers](https://developers.cloudflare.com/cloudflare-one/cloud-workload-security/platform/#supported-cloud-providers).

Dec 2, 2026

[<h2>Control static route redistribution to BGP peers</h2>](https://developers.cloudflare.com/changelog/post/2026-12-02-static-route-redistribution/)

[Cloudflare WAN](https://developers.cloudflare.com/cloudflare-wan/) [Magic Transit](https://developers.cloudflare.com/magic-transit/) [Cloudflare One](https://developers.cloudflare.com/cloudflare-one/)

Cloudflare WAN and Magic Transit accounts can now control whether Cloudflare advertises static WAN routes to BGP peers over IPsec and GRE tunnels.

Static route redistribution is on by default, so existing BGP sessions keep their current behavior. When you turn it off, your BGP peers still receive routes learned from your other BGP peers and the prefixes in each tunnel's **Additional Advertised prefix list**.

The setting applies to every BGP session over IPsec and GRE tunnels in your account. Changes apply without resetting BGP sessions.

You can change the setting in the dashboard, under **Routes** > **BGP settings**, or through the API. The **BGP settings** tab replaces the **WAN configuration** tab and also contains the **CF Account ASN** setting.

For configuration details, refer to:

- [Configure route redistribution for Cloudflare WAN](https://developers.cloudflare.com/cloudflare-wan/configuration/how-to/configure-routes/#configure-route-redistribution)
- [Configure route redistribution for Magic Transit](https://developers.cloudflare.com/magic-transit/how-to/configure-routes/#configure-route-redistribution)

Dec 2, 2026

[<h2>Clip videos, get caption files, and customize signed tokens with the Stream binding</h2>](https://developers.cloudflare.com/changelog/post/2026-12-02-stream-binding-clips-captions-tokens/)

[Stream](https://developers.cloudflare.com/stream/)

The [Stream binding for Workers](https://developers.cloudflare.com/stream/manage-video-library/bindings/) now supports clipping videos, customizing signed URL tokens, and fetching caption files.

**Clip a video** into a new video from a time range of an existing one:

```js
const clip = await env.STREAM.clip("VIDEO_ID", {
	startTimeSeconds: 10,
	endTimeSeconds: 40,
});
```

```ts
const clip = await env.STREAM.clip("VIDEO_ID", {
	startTimeSeconds: 10,
	endTimeSeconds: 40,
});
```

**Customize signed URL tokens** with an expiry, download access, IP and country access rules, or your own signing key, without making an API call:

```js
const token = await env.STREAM.video("VIDEO_ID").generateToken({
	expiresAt: new Date(Date.now() + 30 * 60 * 1000),
	downloadable: true,
	accessRules: [
		{ type: "ip.geoip.country", action: "allow", country: ["US"] },
		{ type: "any", action: "block" },
	],
});
```

```ts
const token = await env.STREAM.video("VIDEO_ID").generateToken({
	expiresAt: new Date(Date.now() + 30 * 60 * 1000),
	downloadable: true,
	accessRules: [
		{ type: "ip.geoip.country", action: "allow", country: ["US"] },
		{ type: "any", action: "block" },
	],
});
```

**Fetch a caption file** as a WebVTT stream:

```js
const vtt = await env.STREAM.video("VIDEO_ID").captions.get("en");
const response = new Response(vtt, {
	headers: { "Content-Type": "text/vtt" },
});
```

```ts
const vtt = await env.STREAM.video("VIDEO_ID").captions.get("en");
const response = new Response(vtt, {
	headers: { "Content-Type": "text/vtt" },
});
```

These methods also work in the binding's local simulation during local development. Refer to [Local development](https://developers.cloudflare.com/stream/manage-video-library/bindings/#local-development) for what the local simulation does not support.

Dec 2, 2026

[<h2>Turnstile in China</h2>](https://developers.cloudflare.com/changelog/post/2026-12-02-turnstile-in-china/)

[Turnstile](https://developers.cloudflare.com/turnstile/)

Turnstile in China is now available. Challenges and token validation use endpoints within Mainland China, eliminating cross-border network calls and making Turnstile 10x faster. For businesses serving customers in China, that means less waiting during signups, logins, and other protected interactions.

Turnstile in China is included with the [Turnstile Enterprise plan](https://developers.cloudflare.com/turnstile/plans/). To get Turnstile Enterprise, contact your account team. A China Network subscription is not required.

When creating a widget, select **China** as its region via the [dashboard](https://developers.cloudflare.com/turnstile/get-started/widget-management/dashboard/), [API](https://developers.cloudflare.com/turnstile/get-started/widget-management/api/), or [Terraform](https://developers.cloudflare.com/turnstile/get-started/widget-management/terraform/). You cannot change the region after creating the widget.

For example, select **China** for your **Widget region** in the dashboard:

![Widget region options in the dashboard and a warning that the region cannot be changed after creation](https://developers.cloudflare.com/cdn-cgi/image/onerror=redirect,width=622,height=325,format=webp/_astro/china-widget-region.l_ACJ1Fx.png)

Or set `region` to `china` if using the API:

```json
{
	"name": "Widget for China Domains",
	"domains": ["example.cn"],
	"mode": "managed",
	"region": "china"
}
```

During implementation, use the China-hosted script for client-side rendering and the China Siteverify endpoint on the same domain for server-side token validation.

*China client-side scripthtml*

```html
<script
	src="https://challenges.cloudflare-cn.com/turnstile/v0/api.js"
	async
	defer
></script>
```

*China Siteverify requestshell*

```shell
curl https://challenges.cloudflare-cn.com/turnstile/v0/siteverify \
  --request POST \
  --data-urlencode "secret=YOUR_SECRET_KEY" \
  --data-urlencode "response=TOKEN_FROM_WIDGET"
```

For implementation guidance, refer to [Turnstile in China](https://developers.cloudflare.com/turnstile/get-started/turnstile-in-china/).

Dec 1, 2026

[<h2>Cloudflare One Client for Windows (version 2026.9.4083.0)</h2>](https://developers.cloudflare.com/changelog/post/2026-12-01-warp-windows-ga/)

[Cloudflare One Client](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/)

A new GA release for the Windows Cloudflare One Client is now available on the [stable releases downloads page](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/download/).

This hotfix resolves a regression specific to client versions 2026.7.1343.0 - 2026.9.3927.0 on Windows, where the in-app captive portal login window did not appear after a captive portal was detected, and selecting Open login page had no effect.

Dec 1, 2026

[<h2>Rate limiting supported in Unified Routing</h2>](https://developers.cloudflare.com/changelog/post/2026-12-01-unified-routing-rate-limiting/)

[Cloudflare Network Firewall](https://developers.cloudflare.com/cloudflare-network-firewall/) [Magic Transit](https://developers.cloudflare.com/magic-transit/) [Cloudflare WAN](https://developers.cloudflare.com/cloudflare-wan/)

[Cloudflare Advanced Network Firewall](https://developers.cloudflare.com/cloudflare-network-firewall/) rate limiting is now supported for accounts using [Unified Routing](https://developers.cloudflare.com/cloudflare-wan/reference/traffic-steering/#unified-routing) mode. This feature requires a Cloudflare Advanced Network Firewall subscription.

For the full list of current beta limitations, refer to [Traffic steering beta limitations](https://developers.cloudflare.com/cloudflare-wan/reference/traffic-steering/#check-feature-availability-before-upgrading).

Dec 1, 2026

[<h2>R2 default bandwidth limit</h2>](https://developers.cloudflare.com/changelog/post/2026-12-01-r2-bandwidth-limit/)

[R2](https://developers.cloudflare.com/r2/)

Each Cloudflare account now has a default [R2](https://developers.cloudflare.com/r2/) bandwidth limit of up to 100 Gbps. Upload and download bandwidth are separate limits, so your account can upload at up to 100 Gbps and download at up to 100 Gbps at the same time.

Cloudflare has raised the limit for some accounts based on their historical R2 traffic. To find your account's current bandwidth limit, go to the R2 **Metrics** page in the Cloudflare dashboard.

[Go to **R2 Metrics** ↗](https://dash.cloudflare.com/?to=/:account/r2/metrics) ![R2 Metrics page showing the account bandwidth limit above the bandwidth charts](https://developers.cloudflare.com/cdn-cgi/image/onerror=redirect,width=2706,height=1260,format=webp/_astro/r2-bandwidth-limit.C7TPMDU6.png)

If your account exceeds its bandwidth limit, R2 throttles requests, which can increase request latency. Requests that are already in progress are not rejected, but new requests can receive a `429 Too Many Requests` response if your account has so many concurrent requests that a new one would not get enough bandwidth to make progress. For more information, refer to [R2 limits](https://developers.cloudflare.com/r2/platform/limits/#bandwidth).

If your workload needs more bandwidth than your current limit, complete the [Limit Increase Request Form ↗︎](https://forms.gle/eX6pXvit1wBv77Yw5) to request a higher limit.

Dec 1, 2026

[<h2>WAF Release - 2026-12-01</h2>](https://developers.cloudflare.com/changelog/post/2026-12-01-waf-release/)

[WAF](https://developers.cloudflare.com/waf/)

This release introduces new detections and updates to existing production rules (both beta and older production rules).

| Ruleset | Rule ID | Legacy Rule ID | Description | Previous Action | New Action | Comments |
| --- | --- | --- | --- | --- | --- | --- |
| Cloudflare Managed Ruleset | ...1e7aed1e | N/A | Drupal - Anomaly:Header:X-Forwarded-For - CVE: [CVE-2018-14774 ↗︎](https://radar.cloudflare.com/zero-wire/cves/CVE-2018-14774) | Block | Disabled | This rule is being deprecated. |
| Cloudflare Managed Ruleset | ...fd1bf420 | N/A | Generic Rules - Remote Code Execution | Block | Block | This rule description is being updated to "Next.js - Remote Code Execution in Image Optimization" |
| Cloudflare Managed Ruleset | ...5ea9966d | N/A | Broken Access Control - Directory Traversal (Beta) | Log | Disabled | This rule is merged into the original rule "Broken Access Control - Directory Traversal" (ID: ...cb14ded8). |
| Cloudflare Managed Ruleset | ...7178209b | N/A | Next.js - Dangerous File Upload - CVE: [CVE-2026-119347 ↗︎](https://radar.cloudflare.com/zero-wire/cves/CVE-2026-119347) | Log | Disabled | This is a new detection. |
| Cloudflare Managed Ruleset | ...8c710a44 | N/A | Magento - Template Injection - CVE: [CVE-2026-103849 ↗︎](https://radar.cloudflare.com/zero-wire/cves/CVE-2026-103849) | Log | Block | This is a new detection. |
| Cloudflare Managed Ruleset | ...ba332ed3 | N/A | PHP - Code Injection #3 | Log | Disabled | This is a new detection. |

Dec 1, 2026

[<h2>WAF Release - Scheduled changes for 2026-12-08</h2>](https://developers.cloudflare.com/changelog/post/scheduled-waf-release/)

[WAF](https://developers.cloudflare.com/waf/)

| Announcement Date | Release Date | Release Behavior | Legacy Rule ID | Rule ID | Description | Comments |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-01 | 2026-12-08 | Log | N/A | ...c85ea8a1 | Microsoft ASP.NET - Deserialization - CVE: [CVE-2026-131914 ↗︎](https://radar.cloudflare.com/zero-wire/cves/CVE-2026-131914) | This is a new detection. |
| 2026-12-01 | 2026-12-08 | Log | N/A | ...6f1885f2 | Atlassian - Arbitrary File Access - CVE: [CVE-2026-21589 ↗︎](https://radar.cloudflare.com/zero-wire/cves/CVE-2026-21589) - Beta | This rule will be merged into the original rule "Atlassian - Arbitrary File Access - CVE: [CVE-2026-21589 ↗︎](https://radar.cloudflare.com/zero-wire/cves/CVE-2026-21589)" (ID: ...e919cd31). |

Dec 1, 2026

[<h2>The Temporal API is now available in Workers</h2>](https://developers.cloudflare.com/changelog/post/2026-12-01-temporal-api/)

[Workers](https://developers.cloudflare.com/workers/)

Workers now support the [Temporal API ↗︎](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Temporal), the modern JavaScript standard for dates and times. You can convert between time zones, do calendar-correct date arithmetic, and work with plain dates and times, without bundling a date library such as Moment.js, Luxon, or date-fns.

Temporal will be turned on for Workers with a [compatibility date](https://developers.cloudflare.com/workers/configuration/compatibility-dates/) of `2026-12-01` or later. To use it with an earlier compatibility date, add the [`temporal`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#enable-the-temporal-api) compatibility flag:

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "compatibility_flags": [
    "temporal"
  ]
}
```

```toml
compatibility_flags = ["temporal"]
```

This example shows the time a meeting starts in the visitor's time zone, using the time zone Cloudflare detects for the request:

*src/index.jsjs*

```js
export default {
	async fetch(request) {
		const timeZone = request.cf?.timezone ?? "UTC";

		const meeting = Temporal.ZonedDateTime.from(
			"2026-12-15T09:30[America/New_York]",
		);
		const local = meeting.withTimeZone(timeZone);

		return new Response(
			`The meeting starts at ${local.toPlainTime()} on ${local.toPlainDate()} (${timeZone}).`,
		);
	},
};
```

*src/index.tsts*

```ts
export default {
	async fetch(request): Promise<Response> {
		const timeZone = request.cf?.timezone ?? "UTC";

		const meeting = Temporal.ZonedDateTime.from(
			"2026-12-15T09:30[America/New_York]",
		);
		const local = meeting.withTimeZone(timeZone);

		return new Response(
			`The meeting starts at ${local.toPlainTime()} on ${local.toPlainDate()} (${timeZone}).`,
		);
	},
} satisfies ExportedHandler;
```

For the full API, refer to the [Temporal documentation on MDN ↗︎](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Temporal).

Nov 30, 2026

[<h2>Cloudflare One Client for Linux (version 2026.9.3927.0)</h2>](https://developers.cloudflare.com/changelog/post/2026-11-30-warp-linux-ga/)

[Cloudflare One Client](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/)

A new GA release for the Linux Cloudflare One Client is now available on the [stable releases downloads page](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/download/).

This release includes the following highlights:

- Added automatic endpoint selection for Global Acceleration. When Global Acceleration is enabled for an organization, the client connects to the Global Acceleration endpoints while the device is in the acceleration region and to the standard anycast endpoints otherwise, and reconnects when a network change moves the device between them without requiring action from the user. The Connectivity page shows which tunnel and API endpoints are in use, and users who are allowed to override the selection can choose endpoints in Settings.
- Added a Diagnostics page to the client that shows the connection status and health, live tunnel and device metrics, network details and the results of DEX tests in one place. Users can run a speed test from the page that compares performance inside and outside the tunnel while the client is connected using single-connection saturation (just like [our speed test](https://speed.cloudflare.com) page does). The Troubleshooting tools button collects a full warp-diag bundle, or runs a captive portal test that briefly reconnects Wi-Fi, and saves the result to the Desktop, so users no longer need to run warp-diag from a terminal.
- The client now shows a banner when the network limits the tunnel MTU to a degraded or critically low value. The banner clears when the MTU recovers or the client disconnects.

**Additional changes and improvements**

- The client now applies tunnel MTUs between 1147 and 1199 bytes measured by Path MTU Discovery. Previously the client ignored these values and kept a larger MTU, which could drop larger packets on networks such as mobile hotspots while the client showed as connected. See [Path MTU Discovery](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/deployment/mdm-deployment/path-mtu-discovery/).
- When Path MTU Discovery is enabled, the client now accepts larger packets from Cloudflare instead of limiting them to the size it uses for its own outbound packets.
- When Path MTU Discovery measures an IPv6 path MTU below 1280 bytes, the client now reconnects over IPv4 and keeps preferring IPv4 until the network changes. Previously the client could stay on a smaller tunnel MTU over IPv6 on networks where IPv4 supports larger packets.
- Access reauthentication requests now trust certificates in the operating system's certificate store, so reauthentication works on networks that perform TLS inspection.
- For Zero Trust deployments, the client now records a traceroute of the network path outside the tunnel when the tunnel degrades or fails to connect. warp-diag includes the same trace.
- Added the MDM parameters managed\_network\_probe\_interval\_secs (30–300, default 30) and managed\_network\_probe\_count (0 disables probing, 1–10, or -1 to keep probing until a managed network is found; default 1). After a registration or network change finds no managed network, the client now rechecks, so a device doesn't stay on the default profile because of a transient connection failure. Set the count to 0 to keep the previous behavior. See [Managed networks](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/managed-networks/) and [`managed_network_probe_count`](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/deployment/mdm-deployment/parameters/#managed_network_probe_count).
- Added the `multicast` network policy and MDM setting ( `allow` or `drop`, default `drop`). When set to `allow`, the client sends traffic for multicast addresses through the tunnel instead of dropping it, for legacy products and networks that use multicast ranges for other traffic.
- In proxy mode for Zero Trust, the client now sends hostnames from HTTP/HTTPS and SOCKS5 requests to Cloudflare for resolution, instead of resolving them on the device. See [Local proxy mode](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/modes/#local-proxy-mode).
- The Connectivity page now shows the IPv4 and IPv6 addresses assigned to the tunnel while the client is connected.
- The Profile tab now shows the device's registration ID and, for Zero Trust, its device profile ID, which users can copy when contacting support. The connection type and interface IP previously shown there are available on the Diagnostics page.
- When the app cannot reach the client service, the home screen now says why (service not running, not accepting connections, not responding, or connection dropped and reconnecting). It shows an error code and a Learn more link instead of "IPC error".
- The client now shows a notification when an administrator removes the user's selected virtual network, and shows a specific message when the user selects a virtual network that is no longer available. See [VNET availability](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/settings/#vnet-availability).
- The virtual network list in the client now picks up virtual networks that an administrator adds, renames or removes the next time the client window is opened. Running `warp-cli vnet` shows the current list.
- Added Swahili (sw-KE) to the client's supported languages.
- The consumer client home screen now shows when the connection is post-quantum encrypted.
- `warp-cli target list` now accepts `--hostname` to filter targets by one or more comma-separated hostnames.
- DEX HTTP tests now send a default User-Agent that identifies the Cloudflare One Client when the test does not configure one.
- Reduced the client UI's memory usage on the home screen.
- Fixed the tunnel losing its IPv6 addresses and routes for the rest of the session after Path MTU Discovery lowered the tunnel MTU below 1280 bytes. While the MTU is below 1280 bytes, IPv6 traffic for the tunnel is no longer sent outside it, and the client reconnects with IPv6 restored once the MTU rises again.
- Fixed the client continuing to use the previous tunnel protocol after a key rotation for a protocol change failed. The client now retries the rotation the next time it connects.
- Fixed service token enrollment failing when it ran shortly after the service token was created. The client now retries while the new token becomes available.
- Fixed the client reconnecting repeatedly when Global Acceleration automatic endpoint selection was enabled on devices in the acceleration region, including devices using Exclude split tunnel mode, and fixed the client keeping its previous data center after the selected endpoints changed.
- Fixed the client service failing to start when a split tunnel address in mdm.xml had no prefix length. A bare IP address is now treated as a single host.
- Fixed the client applying no settings from mdm.xml when the file contained a single malformed element. The client now skips the malformed element with a warning and applies the rest of the file. The copy of mdm.xml in warp-diag now shows the file exactly as written, so it matches what the client parsed.
- Fixed a hostname-based split tunnel entry not taking effect until the next reconnect after its firewall rule failed to apply.
- Fixed `warp-cli dns fallback add` accepting an empty domain, which sent all DNS queries to the local resolver instead of Gateway. Fallback domain and split tunnel entries are now normalized, so removing an entry matches regardless of case or a trailing dot.
- Fixed the DNS proxy caching answers for longer than the TTL of a CNAME record in the chain.
- Fixed `warp-cli registration license` reporting an error on slow networks even though the license was applied, which left the client registered to a WARP+ account it did not recognize.
- Fixed Digital Experience Monitoring (DEX) results being reported with timestamps offset from the actual time after the system clock was corrected.

**Known issues**

- When in DNS Only mode, the client may send DNS queries for names that are configured for Local Domain Fallback to the encrypted DNS server instead of falling back to the system configuration. Local Domain Fallback works as expected in other client modes. See [Local Domain Fallback](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/route-traffic/local-domains/).

For Zero Trust documentation, see: https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/  
 For Consumer documentation, see: https://developers.cloudflare.com/warp-client/

Nov 30, 2026

[<h2>Cloudflare One Client for Windows (version 2026.9.3927.0)</h2>](https://developers.cloudflare.com/changelog/post/2026-11-30-warp-windows-ga/)

[Cloudflare One Client](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/)

A new GA release for the Windows Cloudflare One Client is now available on the [stable releases downloads page](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/download/).

This release includes the following highlights:

- Added automatic endpoint selection for Global Acceleration. When Global Acceleration is enabled for an organization, the client connects to the Global Acceleration endpoints while the device is in the acceleration region and to the standard anycast endpoints otherwise, and reconnects when a network change moves the device between them without requiring action from the user. The Connectivity page shows which tunnel and API endpoints are in use, and users who are allowed to override the selection can choose endpoints in Settings.
- Added protection against unauthorized modification or uninstallation of the Cloudflare One Client. When enabled, the user will be asked to provide an administrator-generated code when trying to uninstall the client, which will otherwise be blocked. When uninstall protection is enabled, users, including local device administrators, can no longer stop the client service. Rejected attempts to authorize an uninstall with a code or token are urgently reported to Cloudflare (accepted attempts are logged opportunistically without blocking what may be an urgent break-glass uninstallation). See [Uninstall protection](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/settings/uninstall-protection/).
- Added a Diagnostics page to the client that shows the connection status and health, live tunnel and device metrics, network details, and the results of DEX tests in one place. Users can run a speed test from the page that compares performance inside and outside the tunnel while the client is connected using single-connection saturation (just like [our speed test](https://speed.cloudflare.com) page does). The Troubleshooting tools button collects a full warp-diag bundle, or runs a captive portal test that briefly reconnects Wi-Fi, and saves the result to the Desktop, so users no longer need to run warp-diag from a terminal.
- The client now shows a banner when the network limits the tunnel MTU to a degraded or critically low value. The banner clears when the MTU recovers or the client disconnects.

**Additional changes and improvements**

- The client now applies tunnel MTUs between 1147 and 1199 bytes measured by Path MTU Discovery. Previously the client ignored these values and kept a larger MTU, which could drop larger packets on networks such as mobile hotspots while the client showed as connected. See [Path MTU Discovery](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/deployment/mdm-deployment/path-mtu-discovery/).
- When Path MTU Discovery is enabled, the client now accepts larger packets from Cloudflare instead of limiting them to the size it uses for its own outbound packets.
- When Path MTU Discovery measures an IPv6 path MTU below 1280 bytes, the client now reconnects over IPv4 and keeps preferring IPv4 until the network changes. Previously the client could stay on a smaller tunnel MTU over IPv6 on networks where IPv4 supports larger packets.
- Access reauthentication requests now trust certificates in the operating system's certificate store, so reauthentication works on networks that perform TLS inspection.
- For Zero Trust deployments, the client now records a traceroute of the network path outside the tunnel when the tunnel degrades or fails to connect. warp-diag includes the same trace.
- warp-diag now includes redacted copies of the deployed MDM files and the names, but not the values, of stored registration secrets. It reports a QUIC path MTU only when one was measured.
- Added the MDM parameters mdm\_file\_debounce\_secs (1–60) and mdm\_file\_unavailable\_debounce\_secs (0–300), which set how long the client waits before applying a changed MDM file and before acting on a missing or unreadable one. See [Parameters](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/deployment/mdm-deployment/parameters/#mdm_file_debounce_secs).
- Added the MDM parameters managed\_network\_probe\_interval\_secs (30–300, default 30) and managed\_network\_probe\_count (0 disables probing, 1–10, or -1 to keep probing until a managed network is found; default 1). After a registration or network change finds no managed network, the client now rechecks, so a device doesn't stay on the default profile because of a transient connection failure. Set the count to 0 to keep the previous behavior. See [Managed networks](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/managed-networks/) and [`managed_network_probe_count`](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/deployment/mdm-deployment/parameters/#managed_network_probe_count).
- Added the `multicast` network policy and MDM setting ( `allow` or `drop`, default `drop`). When set to `allow`, the client sends traffic for multicast addresses through the tunnel instead of dropping it, for legacy products and networks that use multicast ranges for other traffic.
- Added the MDM parameter `persistent_tunnel_device` ( `true` or `false`, default `false`). When set to `true`, the client keeps its tunnel adapter and routes between connections instead of recreating them, which reduces CPU usage by the Windows network services WcmSvc and netprofm on devices with large split tunnel configurations.
- Increased the buffer size on the client’s network interface to significantly increase throughput in most cases.
- In proxy mode for Zero Trust, the client now sends hostnames from HTTP/HTTPS and SOCKS5 requests to Cloudflare for resolution instead of resolving them on the device. See [Local proxy mode](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/modes/#local-proxy-mode).
- The Connectivity page now shows the IPv4 and IPv6 addresses assigned to the tunnel while the client is connected.
- The Profile tab now shows the device's registration ID and, for Zero Trust, its device profile ID, which users can copy when contacting support. The connection type and interface IP previously shown there are available on the Diagnostics page.
- When the app cannot reach the client service, the home screen now says why (service not running, not accepting connections, not responding, or connection dropped and reconnecting). It shows an error code and a Learn more link instead of "IPC error".
- The client now shows a notification when an administrator removes the user's selected virtual network, and shows a specific message when the user selects a virtual network that is no longer available. See [VNET availability](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/settings/#vnet-availability).
- The virtual network list in the client now picks up virtual networks that an administrator adds, renames, or removes the next time the client window is opened. Running `warp-cli vnet` shows the current list.
- Added Swahili (sw-KE) to the client's supported languages.
- The consumer client home screen now shows when the connection is post-quantum encrypted.
- `warp-cli target list` now accepts `--hostname` to filter targets by one or more comma-separated hostnames.
- DEX HTTP tests now send a default User-Agent that identifies the Cloudflare One Client when the test does not configure one.
- Reduced CPU usage by the Windows Capability Access Manager service (camsvc) caused by the client's Wi-Fi queries.
- Reduced the client UI's memory usage.
- The client UI no longer starts WMIC or PowerShell processes to collect memory information for crash reports.
- Fixed installs failing with error 1603 on devices with Windows App Control (WDAC) policies, because some files inside the installer's custom actions were not signed. All components of the installer are now signed.
- Fixed the installer asking the user to close running applications during an upgrade, downgrade or uninstall because other programs loaded the client's Visual C++ runtime libraries through the system PATH. The client now loads these libraries from a private folder so that closing other applications is unnecessary.
- Fixed reinstalling the same version of the client from its MSI removing the updater service, which stopped the client from updating.
- Fixed the client window appearing blank or white after an upgrade, at sign-in, after waking from sleep, or after a display change.
- Fixed the client UI freezing and no longer showing status updates after the device woke from sleep.
- Fixed the client UI looking for one of its libraries in a directory that standard users can create before looking in the installation directory.
- Fixed a local user being able to crash the client service by sending a crafted query to the local DNS resolver.
- Fixed the client service restarting when a firewall update for captive portal detection stalled while the device was asleep.
- Fixed the client service leaking handles to processes after they exited, which could leave those processes listed as running.
- Fixed the client failing to connect when IPv6 was disabled on the tunnel adapter, for example by a script that removes the IPv6 binding from every network adapter. The client now connects over IPv4 only when IPv6 is disabled on the tunnel adapter (which isn’t recommended).
- Fixed the client getting stuck in a disconnected state on Windows on Arm devices because leftover tunnel adapters were not removed.
- Fixed Windows resetting the Wi-Fi adapter after sign-in or a Wi-Fi restart when the client's firewall rules in Exclude split tunnel mode blocked Windows network connectivity checks. The client now allows those checks.
- Fixed the client missing some network configuration changes after the first change was detected.
- Fixed the client being unable to connect after an upgrade, downgrade, and upgrade that switched between consumer and Zero Trust registrations. The client now clears the mismatched registration so the user can register again.
- Fixed the client continuing to use the previous tunnel protocol after a key rotation for a protocol change failed. The client now retries the rotation the next time it connects.
- Fixed service token enrollment failing when it ran shortly after the service token was created. The client now retries while the new token becomes available.
- Fixed the client reconnecting repeatedly when Global Acceleration automatic endpoint selection was enabled on devices in the acceleration region, including devices using Exclude split tunnel mode, and fixed the client keeping its previous data center after the selected endpoints changed.
- Fixed a hostname-based split tunnel entry not taking effect until the next reconnect after its firewall rule failed to apply.
- Fixed the client service failing to start when a split tunnel address in mdm.xml had no prefix length. A bare IP address is now treated as a single host.
- Fixed the client applying no settings from mdm.xml when the file contained a single malformed element. The client now skips the malformed element with a warning and applies the rest of the file. The copy of mdm.xml in warp-diag now shows the file exactly as written, so it matches what the client parsed.
- Fixed `warp-cli dns fallback add` accepting an empty domain, which sent all DNS queries to the local resolver instead of Gateway. Fallback domain and split tunnel entries are now normalized, so removing an entry matches regardless of case or a trailing dot.
- Fixed the DNS proxy caching answers for longer than the TTL of a CNAME record in the chain.
- Fixed `warp-cli registration license` reporting an error on slow networks even though the license was applied, which left the client registered to a WARP+ account it did not recognize.
- Fixed `warp-cli debug network` showing an all-zero interface GUID.
- Fixed the client reconnecting repeatedly on devices connected to more than one network when a change in Wi-Fi link speed changed the interface's metric. The client ranked network interfaces by interface metric alone, so the change looked like a new primary interface even though Windows kept using the same one. The client now ranks interfaces by the default route metric plus the interface metric, the same values Windows uses to pick a route.
- Fixed Digital Experience Monitoring (DEX) results being reported with timestamps offset from the actual time after the system clock was corrected.

**Known issues**

- A Windows DNS client regression may cause connectivity check failures on systems containing large hosts files. While our client includes a mitigation for this issue, users may still experience reduced DNS performance and connectivity check failures.

For Zero Trust documentation, see: https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/  
 For Consumer documentation, see: https://developers.cloudflare.com/warp-client/

Nov 30, 2026

[<h2>Cloudflare One Client for macOS (version 2026.9.3927.0)</h2>](https://developers.cloudflare.com/changelog/post/2026-11-30-warp-macos-ga/)

[Cloudflare One Client](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/)

A new GA release for the macOS Cloudflare One Client is now available on the [stable releases downloads page](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/download/).

This release includes the following highlights:

- macOS 15.0 is now the minimum supported version. This release does not run on macOS 14.
- Added automatic endpoint selection for Global Acceleration. When Global Acceleration is enabled for an organization, the client connects to the Global Acceleration endpoints while the device is in the acceleration region and to the standard anycast endpoints otherwise, and reconnects when a network change moves the device between them without requiring action from the user. The Connectivity page shows which tunnel and API endpoints are in use, and users who are allowed to override the selection can choose endpoints in Settings.
- Added a Diagnostics page to the client that shows the connection status and health, live tunnel and device metrics, network details and the results of DEX tests in one place. Users can run a speed test from the page that compares performance inside and outside the tunnel while the client is connected using single-connection saturation (just like [our speed test](https://speed.cloudflare.com) page does). The Troubleshooting tools button collects a full warp-diag bundle, or runs a captive portal test that briefly reconnects Wi-Fi, and saves the result to the Desktop, so users no longer need to run warp-diag from a terminal.
- The client now shows a banner when the network limits the tunnel MTU to a degraded or critically low value. The banner clears when the MTU recovers or the client disconnects.
- Added a new option for the client to establish tunnel connectivity using Apple’s NetworkExtension framework. This modernizes the client’s integration with Apple platforms without sacrificing existing split tunneling, local domain fallback, or other features affecting what traffic goes into the tunnel. This generally requires user approval; read more about how to do a silent rollout in our [docs](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/deployment/mdm-deployment/macos-network-extension/).

**Additional changes and improvements**

- The client now applies tunnel MTUs between 1147 and 1199 bytes measured by Path MTU Discovery. Previously the client ignored these values and kept a larger MTU, which could drop larger packets on networks such as mobile hotspots while the client showed as connected. See [Path MTU Discovery](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/deployment/mdm-deployment/path-mtu-discovery/).
- When Path MTU Discovery is enabled, the client now accepts larger packets from Cloudflare instead of limiting them to the size it uses for its own outbound packets.
- When Path MTU Discovery measures an IPv6 path MTU below 1280 bytes, the client now reconnects over IPv4 and keeps preferring IPv4 until the network changes. Previously the client could stay on a smaller tunnel MTU over IPv6 on networks where IPv4 supports larger packets.
- warp-diag now includes the rules and counters of every pf anchor and two samples of pf statistics taken five seconds apart, and the client logs how long each firewall update takes.
- Access reauthentication requests now trust certificates in the operating system's certificate store, so reauthentication works on networks that perform TLS inspection.
- For Zero Trust deployments, the client now records a traceroute of the network path outside the tunnel when the tunnel degrades or fails to connect. warp-diag includes the same trace.
- warp-diag now includes redacted copies of the deployed MDM files and reports a QUIC path MTU only when one was measured.
- Added the MDM parameters managed\_network\_probe\_interval\_secs (30–300, default 30) and managed\_network\_probe\_count (0 disables probing, 1–10, or -1 to keep probing until a managed network is found; default 1). After a registration or network change finds no managed network, the client now rechecks, so a device doesn't stay on the default profile because of a transient connection failure. Set the count to 0 to keep the previous behavior. See [Managed networks](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/managed-networks/) and [`managed_network_probe_count`](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/deployment/mdm-deployment/parameters/#managed_network_probe_count).
- Added the `multicast` network policy and MDM setting ( `allow` or `drop`, default `drop`). When set to `allow`, the client sends traffic for multicast addresses through the tunnel instead of dropping it, for legacy products and networks that use multicast ranges for other traffic.
- In proxy mode for Zero Trust, the client now sends hostnames from HTTP/HTTPS and SOCKS5 requests to Cloudflare for resolution, instead of resolving them on the device. See [Local proxy mode](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/modes/#local-proxy-mode).
- The Connectivity page now shows the IPv4 and IPv6 addresses assigned to the tunnel while the client is connected.
- The Profile tab now shows the device's registration ID and, for Zero Trust, its device profile ID, which users can copy when contacting support. The connection type and interface IP previously shown there are available on the Diagnostics page.
- When the app cannot reach the client service, the home screen now says why (service not running, not accepting connections, not responding, or connection dropped and reconnecting). It shows an error code and a Learn more link instead of "IPC error".
- The client now shows a notification when an administrator removes the user's selected virtual network, and shows a specific message when the user selects a virtual network that is no longer available. See [VNET availability](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/settings/#vnet-availability).
- The virtual network list in the client now picks up virtual networks that an administrator adds, renames or removes the next time the client window is opened. Running `warp-cli vnet` shows the current list.
- Added Swahili (sw-KE) to the client's supported languages.
- The consumer client home screen now shows when the connection is post-quantum encrypted.
- `warp-cli target list` now accepts `--hostname` to filter targets by one or more comma-separated hostnames.
- DEX HTTP tests now send a default User-Agent that identifies the Cloudflare One Client when the test does not configure one.
- The client's background services now start only when their binaries are signed by Cloudflare, so replacing the application bundle cannot run other code with the services' privileges.
- Reduced the client UI's memory usage on the home screen.
- Fixed a managed registration being removed when the MDM configuration file was briefly missing or unreadable. The client now keeps the last applied policy for 20 seconds after the file becomes unavailable. The new MDM parameters mdm\_file\_debounce\_secs (1–60) and mdm\_file\_unavailable\_debounce\_secs (0–300) change how long the client waits before applying a changed file and before acting on a missing one. See [Parameters](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/deployment/mdm-deployment/parameters/#mdm_file_debounce_secs).
- Fixed an upgrade sometimes leaving the client without a running service when the previous service was slow to stop. The installer now waits up to 10 seconds for the old service to be removed before starting the new one.
- Fixed the client UI not showing onboarding on first launch while a notification permission request was pending.
- Fixed the client UI crashing when the Mac woke from sleep or a display configuration changed.
- Fixed the client UI freezing and no longer showing status updates after the Mac woke from sleep.
- Fixed DNS queries failing for a short time after the Mac woke from sleep. The client now replaces stale connections to the DNS resolver during its wake connectivity check.
- Fixed the client continuing to use the previous tunnel protocol after a key rotation for a protocol change failed. The client now retries the rotation the next time it connects.
- Fixed service token enrollment failing when it ran shortly after the service token was created. The client now retries while the new token becomes available.
- Fixed the client reconnecting repeatedly when Global Acceleration automatic endpoint selection was enabled on devices in the acceleration region, including devices using Exclude split tunnel mode, and fixed the client keeping its previous data center after the selected endpoints changed.
- Fixed a hostname-based split tunnel entry not taking effect until the next reconnect after its firewall rule failed to apply.
- Fixed split tunnel updates for hostname-based entries failing when the client tried to remove a route that macOS had not installed.
- Fixed `warp-cli dns fallback add` accepting an empty domain, which sent all DNS queries to the local resolver instead of Gateway. Fallback domain and split tunnel entries are now normalized, so removing an entry matches regardless of case or a trailing dot.
- Fixed the DNS proxy caching answers for longer than the TTL of a CNAME record in the chain.
- Fixed `warp-cli registration license` reporting an error on slow networks even though the license was applied, which left the client registered to a WARP+ account it did not recognize.
- Fixed Digital Experience Monitoring (DEX) results being reported with timestamps offset from the actual time after the system clock was corrected.
- Fixed the OS version detail stored for a device keeping an outdated value, including the text "Usage: sw\_vers…" reported by client versions 2023.5.587.1 through 2024.12.760.0. The client now clears the value the next time it connects.

**Known issues**

- None

For Zero Trust documentation, see: https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/  
 For Consumer documentation, see: https://developers.cloudflare.com/warp-client/

Nov 30, 2026

[<h2>Send up to 10 custom metadata entries per request</h2>](https://developers.cloudflare.com/changelog/post/2026-11-30-custom-metadata-limit/)

[AI Gateway](https://developers.cloudflare.com/ai-gateway/)

AI Gateway now saves up to 10 [custom metadata](https://developers.cloudflare.com/ai-gateway/observability/custom-metadata/) entries per request, up from five. You can use the extra entries in log filtering, spend limits and dynamic routing conditions.

Metadata that AI Gateway adds, such as the Access user ID [`cf.user_id`](https://developers.cloudflare.com/ai-gateway/observability/custom-metadata/#reserved-metadata), no longer counts toward the limit and no longer replaces your last entry.

Custom metadata can be up to 12,288 bytes (12 KB) per request. If it is larger, AI Gateway removes entries from the end until the rest fit.

```bash
--header 'cf-aig-metadata: {"team": "AI", "user": 12345, "project": "chat", "cost_center": "cc-42", "env": "prod", "region": "us", "tier": "pro"}'
```

For details, refer to [Custom metadata](https://developers.cloudflare.com/ai-gateway/observability/custom-metadata/).

Nov 30, 2026

[<h2>Bring your own ASN with BYOIP</h2>](https://developers.cloudflare.com/changelog/post/2026-11-30-bring-your-own-asn/)

[BYOIP](https://developers.cloudflare.com/byoip/)

[Bring Your Own IP (BYOIP)](https://developers.cloudflare.com/byoip/) now supports self-service onboarding with your own autonomous system number (ASN). You can use your ASN as the origin for your prefixes instead of Cloudflare's AS13335, retaining your routing identity while using Cloudflare's services.

To get started, select your ASN when adding a prefix and verify ownership by publishing your validation token in the ASN's `aut-num` record. ASN verification is reused for additional prefixes in the same Cloudflare account. Self-service ASN verification supports AFRINIC, APNIC, ARIN, and RIPE. For a LACNIC-registered ASN, contact your account team.

BYOIP also validates Autonomous System Provider Authorization (ASPA) data for your ASN. Publishing an ASPA is optional. If you publish one, its provider list must include AS13335. You can keep other authorized providers.

Follow the [BYOIP onboarding guide](https://developers.cloudflare.com/byoip/get-started/) to configure your prefix and verify ownership. For help interpreting validation results, refer to [Troubleshoot prefix validation](https://developers.cloudflare.com/byoip/troubleshooting/prefix-validation/).

```json
{"@context":"https://schema.org","@type":"BlogPosting","@id":"https://developers.cloudflare.com/changelog/#page","headline":"Changelogs","url":"https://developers.cloudflare.com/changelog/","inLanguage":"en","image":"https://developers.cloudflare.com/og-changelog.png","publisher":{"@type":"Organization","name":"Cloudflare","description":"One platform for your apps, agents, and workforce. Build, secure, and scale without managing infrastructure","url":"https://www.cloudflare.com/","sameAs":["https://github.com/cloudflare","https://www.linkedin.com/company/cloudflare","https://x.com/cloudflare"],"logo":{"@type":"ImageObject","url":"https://developers.cloudflare.com/logo.svg"},"address":{"@type":"PostalAddress","streetAddress":"101 Townsend St","addressLocality":"San Francisco","addressRegion":"CA","postalCode":"94107","addressCountry":"US"},"contactPoint":[{"@type":"ContactPoint","contactType":"Customer Support","url":"https://support.cloudflare.com/","availableLanguage":["English"]},{"@type":"ContactPoint","contactType":"Sales","url":"https://www.cloudflare.com/contact/","availableLanguage":["English"]}]},"isPartOf":{"@type":"WebSite","@id":"https://developers.cloudflare.com/#website","name":"Cloudflare Docs","url":"https://developers.cloudflare.com/"}}
```
