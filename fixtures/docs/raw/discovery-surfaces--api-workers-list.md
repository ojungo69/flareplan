---
agent:
  instructions: "Use this search API to find relevant content across this site with keywords or natural-language queries, instead of crawling individual pages. Results are returned in Markdown."
  endpoint: "https://developers.cloudflare.com/.well-known/search?q={query}"
  method: "GET"
  documentation: "https://developers.cloudflare.com/ai-search/how-to/search-for-agents/"
title: List Workers
---

[Skip to content](#_top)

[API Reference](https://developers.cloudflare.com/api)

[Workers](https://developers.cloudflare.com/api/resources/workers)

[Beta](https://developers.cloudflare.com/api/resources/workers/subresources/beta)

[Workers](https://developers.cloudflare.com/api/resources/workers/subresources/beta/subresources/workers)

Copy Markdown

Open in **Claude**Open in **ChatGPT**Open in **Cursor**

---

**Copy MarkdownView as Markdown**

# List Workers

GET/accounts/{account\_id}/workers/workers

List all Workers for an account.

##### Security

<details>

<summary>API Token</summary>



The preferred authorization scheme for interacting with the Cloudflare API. <a href="https://developers.cloudflare.com/fundamentals/api/get-started/create-token/">Create a token</a>.

**Example:**<code>Authorization: Bearer Sn3lZJTBX6kkg7OdcBUAxOO963GEIyGQqnFTOFYY</code>

</details>

<details>

<summary>API Email + API Key</summary>



The previous authorization scheme for interacting with the Cloudflare API, used in conjunction with a Global API key.

**Example:**<code>X-Auth-Email: user@example.com</code>

The previous authorization scheme for interacting with the Cloudflare API. When possible, use API tokens instead of Global API keys.

**Example:**<code>X-Auth-Key: 144c9defac04969c7bfad8efaa8ea194</code>

</details>

##### Accepted Permissions (at least one required)

`Workers Tail Read` `Workers Scripts Write` `Workers Scripts Read` `Workers Admin` `Workers Editor` `Workers Content Read-Only` `Workers Metadata Read-Only` `Individual Workers Admin` `Individual Workers Editor` `Individual Workers Content Read-Only` `Individual Workers Metadata Read-Only`

##### P ath ParametersExpand Collapse

account\_id: string

Identifier.

maxLength32

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20account_id%20%3E%20(schema)>)

##### Q uery ParametersExpand Collapse

<details>

<summary>

order: optional "asc" or "desc"

Sort direction.

</summary>

One of the following:

"asc"

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20order%20%3E%20(schema)%20%3E%20(member)%200">Link to this property</a>

"desc"

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20order%20%3E%20(schema)%20%3E%20(member)%201">Link to this property</a>

</details>

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20order%20%3E%20(schema)>)

<details>

<summary>

order\_by: optional "deployed\_on" or "updated\_on" or "created\_on" or "name"

Property to sort results by.

</summary>

One of the following:

"deployed\_on"

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20order_by%20%3E%20(schema)%20%3E%20(member)%200">Link to this property</a>

"updated\_on"

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20order_by%20%3E%20(schema)%20%3E%20(member)%201">Link to this property</a>

"created\_on"

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20order_by%20%3E%20(schema)%20%3E%20(member)%202">Link to this property</a>

"name"

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20order_by%20%3E%20(schema)%20%3E%20(member)%203">Link to this property</a>

</details>

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20order_by%20%3E%20(schema)>)

page: optional number

Current page.

minimum1

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20page%20%3E%20(schema)>)

per\_page: optional number

Items per-page.

maximum100

minimum1

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(params)%20default%20%3E%20(param)%20per_page%20%3E%20(schema)>)

##### ReturnsExpand Collapse

<details>

<summary>

errors: array of object { code, message, documentation\_url, source }

</summary>

code: number

minimum1000

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20errors%20%3E%20(items)%20%3E%20(property)%20code">Link to this property</a>

message: string

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20errors%20%3E%20(items)%20%3E%20(property)%20message">Link to this property</a>

documentation\_url: optional string

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20errors%20%3E%20(items)%20%3E%20(property)%20documentation_url">Link to this property</a>

<details>

<summary>

source: optional object { pointer }

</summary>

pointer: optional string

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20errors%20%3E%20(items)%20%3E%20(property)%20source%20%3E%20(property)%20pointer">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20errors%20%3E%20(items)%20%3E%20(property)%20source">Link to this property</a>

</details>

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20errors>)

<details>

<summary>

messages: array of object { code, message, documentation\_url, source }

</summary>

code: number

minimum1000

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20messages%20%3E%20(items)%20%3E%20(property)%20code">Link to this property</a>

message: string

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20messages%20%3E%20(items)%20%3E%20(property)%20message">Link to this property</a>

documentation\_url: optional string

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20messages%20%3E%20(items)%20%3E%20(property)%20documentation_url">Link to this property</a>

<details>

<summary>

source: optional object { pointer }

</summary>

pointer: optional string

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20messages%20%3E%20(items)%20%3E%20(property)%20source%20%3E%20(property)%20pointer">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20messages%20%3E%20(items)%20%3E%20(property)%20source">Link to this property</a>

</details>

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20messages>)

<details>

<summary>

result: array of <a href="https://developers.cloudflare.com/api/resources/workers#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)">Worker</a> { id, created\_on, logpush, 9 more }

</summary>

id: string

Immutable ID of the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20id">Link to this property</a>

created\_on: string

When the Worker was created.

formatdate-time

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20created_on">Link to this property</a>

logpush: boolean

Whether logpush is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20logpush">Link to this property</a>

name: string

Name of the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20name">Link to this property</a>

<details>

<summary>

observability: object { agents, enabled, head\_sampling\_rate, 4 more }

Observability settings for the Worker.

</summary>

<details>

<summary>

agents: optional object { enabled, head\_sampling\_rate, persist }

Agents observability settings for the Worker.

</summary>

enabled: optional boolean

Whether Agents observability is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20agents%20%3E%20(property)%20enabled">Link to this property</a>

head\_sampling\_rate: optional number

The sampling rate for Agents observability. From 0 to 1 (1 = 100%, 0.1 = 10%).

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20agents%20%3E%20(property)%20head_sampling_rate">Link to this property</a>

persist: optional boolean

Whether Agents observability data is persisted for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20agents%20%3E%20(property)%20persist">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20agents">Link to this property</a>

enabled: optional boolean

Whether observability is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20enabled">Link to this property</a>

head\_sampling\_rate: optional number

The sampling rate for observability. From 0 to 1 (1 = 100%, 0.1 = 10%).

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20head_sampling_rate">Link to this property</a>

<details>

<summary>

issues: optional object { enabled }

Real-time Issues settings for the Worker.

</summary>

enabled: optional boolean

Whether real-time Issues are enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20issues%20%3E%20(property)%20enabled">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20issues">Link to this property</a>

<details>

<summary>

logs: optional object { destinations, enabled, head\_sampling\_rate, 2 more }

Log settings for the Worker.

</summary>

destinations: optional array of string

A list of destinations where logs will be exported to.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20destinations">Link to this property</a>

enabled: optional boolean

Whether logs are enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20enabled">Link to this property</a>

head\_sampling\_rate: optional number

The sampling rate for logs. From 0 to 1 (1 = 100%, 0.1 = 10%).

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20head_sampling_rate">Link to this property</a>

invocation\_logs: optional boolean

Whether <a href="https://developers.cloudflare.com/workers/observability/logs/workers-logs/#invocation-logs">invocation logs</a> are enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20invocation_logs">Link to this property</a>

persist: optional boolean

Whether log persistence is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20persist">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20logs">Link to this property</a>

redact\_query\_string: optional boolean

Whether query strings are removed from request URLs in logs and traces.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20redact_query_string">Link to this property</a>

<details>

<summary>

traces: optional object { destinations, enabled, head\_sampling\_rate, 2 more }

Trace settings for the Worker.

</summary>

destinations: optional array of string

A list of destinations where traces will be exported to.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20destinations">Link to this property</a>

enabled: optional boolean

Whether traces are enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20enabled">Link to this property</a>

head\_sampling\_rate: optional number

The sampling rate for traces. From 0 to 1 (1 = 100%, 0.1 = 10%).

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20head_sampling_rate">Link to this property</a>

persist: optional boolean

Whether trace persistence is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20persist">Link to this property</a>

<details>

<summary>

propagation\_policy: optional "authenticated" or "accept"

Controls how inbound trace context (traceparent/tracestate) headers on incoming requests are handled. “authenticated” honors inbound trace context only when accompanied by a valid trace auth token. “accept” unconditionally accepts inbound trace context. Requires the trace propagation feature to be enabled. Returns null when the trace propagation feature is not enabled for the account.

</summary>

One of the following:

"authenticated"

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20propagation_policy%20%3E%20(member)%200">Link to this property</a>

"accept"

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20propagation_policy%20%3E%20(member)%201">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20propagation_policy">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability%20%3E%20(property)%20traces">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20observability">Link to this property</a>

<details>

<summary>

references: object { dispatch\_namespace\_outbounds, domains, durable\_objects, 2 more }

Other resources that reference the Worker and depend on it existing.

</summary>

<details>

<summary>

dispatch\_namespace\_outbounds: array of object { namespace\_id, namespace\_name, worker\_id, worker\_name }

Other Workers that reference the Worker as an outbound for a dispatch namespace.

</summary>

namespace\_id: string

ID of the dispatch namespace.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20dispatch_namespace_outbounds%20%3E%20(items)%20%3E%20(property)%20namespace_id">Link to this property</a>

namespace\_name: string

Name of the dispatch namespace.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20dispatch_namespace_outbounds%20%3E%20(items)%20%3E%20(property)%20namespace_name">Link to this property</a>

worker\_id: string

ID of the Worker using the dispatch namespace.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20dispatch_namespace_outbounds%20%3E%20(items)%20%3E%20(property)%20worker_id">Link to this property</a>

worker\_name: string

Name of the Worker using the dispatch namespace.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20dispatch_namespace_outbounds%20%3E%20(items)%20%3E%20(property)%20worker_name">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20dispatch_namespace_outbounds">Link to this property</a>

<details>

<summary>

domains: array of object { id, certificate\_id, hostname, 2 more }

Custom domains connected to the Worker.

</summary>

id: string

ID of the custom domain.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20domains%20%3E%20(items)%20%3E%20(property)%20id">Link to this property</a>

certificate\_id: string

ID of the TLS certificate issued for the custom domain.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20domains%20%3E%20(items)%20%3E%20(property)%20certificate_id">Link to this property</a>

hostname: string

Full hostname of the custom domain, including the zone name.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20domains%20%3E%20(items)%20%3E%20(property)%20hostname">Link to this property</a>

zone\_id: string

ID of the zone.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20domains%20%3E%20(items)%20%3E%20(property)%20zone_id">Link to this property</a>

zone\_name: string

Name of the zone.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20domains%20%3E%20(items)%20%3E%20(property)%20zone_name">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20domains">Link to this property</a>

<details>

<summary>

durable\_objects: array of object { namespace\_id, namespace\_name, worker\_id, worker\_name }

Other Workers that reference Durable Object classes implemented by the Worker.

</summary>

namespace\_id: string

ID of the Durable Object namespace being used.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20durable_objects%20%3E%20(items)%20%3E%20(property)%20namespace_id">Link to this property</a>

namespace\_name: string

Name of the Durable Object namespace being used.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20durable_objects%20%3E%20(items)%20%3E%20(property)%20namespace_name">Link to this property</a>

worker\_id: string

ID of the Worker using the Durable Object implementation.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20durable_objects%20%3E%20(items)%20%3E%20(property)%20worker_id">Link to this property</a>

worker\_name: string

Name of the Worker using the Durable Object implementation.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20durable_objects%20%3E%20(items)%20%3E%20(property)%20worker_name">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20durable_objects">Link to this property</a>

<details>

<summary>

queues: array of object { queue\_consumer\_id, queue\_id, queue\_name }

Queues that send messages to the Worker.

</summary>

queue\_consumer\_id: string

ID of the queue consumer configuration.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20queues%20%3E%20(items)%20%3E%20(property)%20queue_consumer_id">Link to this property</a>

queue\_id: string

ID of the queue.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20queues%20%3E%20(items)%20%3E%20(property)%20queue_id">Link to this property</a>

queue\_name: string

Name of the queue.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20queues%20%3E%20(items)%20%3E%20(property)%20queue_name">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20queues">Link to this property</a>

<details>

<summary>

workers: array of object { id, name }

Other Workers that reference the Worker using <a href="https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/">service bindings</a>.

</summary>

id: string

ID of the referencing Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20workers%20%3E%20(items)%20%3E%20(property)%20id">Link to this property</a>

name: string

Name of the referencing Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20workers%20%3E%20(items)%20%3E%20(property)%20name">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references%20%3E%20(property)%20workers">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20references">Link to this property</a>

<details>

<summary>

subdomain: object { enabled, preview\_url\_suffix, previews\_enabled, url }

Subdomain settings for the Worker.

</summary>

enabled: optional boolean

Whether the \*.workers.dev subdomain is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20subdomain%20%3E%20(property)%20enabled">Link to this property</a>

preview\_url\_suffix: optional string

Prepend a version or preview prefix to this host suffix to form the \*.workers.dev <a href="https://developers.cloudflare.com/workers/configuration/previews/">preview URL</a> the Worker would serve on once previews are enabled, e.g. <code>https://&lt;prefix&gt;-my-worker.my-subdomain.workers.dev</code>. Present whenever the account owns a workers.dev subdomain, regardless of whether <code>previews_enabled</code> is true, so presence does not imply preview URLs are currently live. Absent only when the account owns no workers.dev subdomain.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20subdomain%20%3E%20(property)%20preview_url_suffix">Link to this property</a>

previews\_enabled: optional boolean

Whether <a href="https://developers.cloudflare.com/workers/configuration/previews/">preview URLs</a> are enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20subdomain%20%3E%20(property)%20previews_enabled">Link to this property</a>

url: optional string

The address the Worker would serve on once its \*.workers.dev subdomain is enabled. Present whenever the account owns a workers.dev subdomain, regardless of whether <code>enabled</code> is true, so presence does not imply the Worker is currently live at this URL. Absent only when the account owns no workers.dev subdomain.

formaturi

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20subdomain%20%3E%20(property)%20url">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20subdomain">Link to this property</a>

tags: array of string

Tags associated with the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20tags">Link to this property</a>

<details>

<summary>

tail\_consumers: array of object { name }

Other Workers that should consume logs from the Worker.

</summary>

name: string

Name of the consumer Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20tail_consumers%20%3E%20(items)%20%3E%20(property)%20name">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20tail_consumers">Link to this property</a>

updated\_on: string

When the Worker was most recently updated.

formatdate-time

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20updated_on">Link to this property</a>

deployed\_on: optional string

When the Worker’s most recent deployment was created. <code>null</code> if the Worker has never been deployed.

formatdate-time

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20deployed_on">Link to this property</a>

<details>

<summary>

previews\_base\_config: optional object { cache\_options, env, limits, 4 more }

Template configuration used when creating new Previews for this Worker.

</summary>

<details>

<summary>

cache\_options: optional object { enabled, cross\_version\_cache }

Cache options used when creating new Previews.

</summary>

enabled: boolean

Whether caching is enabled for this Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20cache_options%20%3E%20(property)%20enabled">Link to this property</a>

cross\_version\_cache: optional boolean

Whether cached responses are shared across Worker version uploads. This is independent of <code>enabled</code>. It can stay true while caching is off, so the preference survives turning caching off and back on.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20cache_options%20%3E%20(property)%20cross_version_cache">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20cache_options">Link to this property</a>

<details>

<summary>

env: optional map\[object { type } ]

Bindings used when creating new Previews, keyed by binding name.

</summary>

type: string

The kind of resource that the binding provides.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20env%20%3E%20(items)%20%3E%20(property)%20type">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20env">Link to this property</a>

<details>

<summary>

limits: optional object { cpu\_ms, subrequests }

Resource limits enforced at runtime for newly created Previews.

</summary>

cpu\_ms: optional number

The amount of CPU time this Worker can use in milliseconds.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20limits%20%3E%20(property)%20cpu_ms">Link to this property</a>

subrequests: optional number

The number of subrequests this Worker can make per request.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20limits%20%3E%20(property)%20subrequests">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20limits">Link to this property</a>

logpush: optional boolean

Whether logpush is enabled when creating new Previews.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20logpush">Link to this property</a>

<details>

<summary>

observability: optional object { agents, enabled, head\_sampling\_rate, 4 more }

Observability settings used when creating new Previews.

</summary>

<details>

<summary>

agents: optional object { enabled, head\_sampling\_rate, persist }

Agents observability settings for the Worker.

</summary>

enabled: optional boolean

Whether Agents observability is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20agents%20%3E%20(property)%20enabled">Link to this property</a>

head\_sampling\_rate: optional number

The sampling rate for Agents observability. From 0 to 1 (1 = 100%, 0.1 = 10%).

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20agents%20%3E%20(property)%20head_sampling_rate">Link to this property</a>

persist: optional boolean

Whether Agents observability data is persisted for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20agents%20%3E%20(property)%20persist">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20agents">Link to this property</a>

enabled: optional boolean

Whether observability is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20enabled">Link to this property</a>

head\_sampling\_rate: optional number

The sampling rate for observability. From 0 to 1 (1 = 100%, 0.1 = 10%).

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20head_sampling_rate">Link to this property</a>

<details>

<summary>

issues: optional object { enabled }

Real-time Issues settings for the Worker.

</summary>

enabled: optional boolean

Whether real-time Issues are enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20issues%20%3E%20(property)%20enabled">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20issues">Link to this property</a>

<details>

<summary>

logs: optional object { destinations, enabled, head\_sampling\_rate, 2 more }

Log settings for the Worker.

</summary>

destinations: optional array of string

A list of destinations where logs will be exported to.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20destinations">Link to this property</a>

enabled: optional boolean

Whether logs are enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20enabled">Link to this property</a>

head\_sampling\_rate: optional number

The sampling rate for logs. From 0 to 1 (1 = 100%, 0.1 = 10%).

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20head_sampling_rate">Link to this property</a>

invocation\_logs: optional boolean

Whether <a href="https://developers.cloudflare.com/workers/observability/logs/workers-logs/#invocation-logs">invocation logs</a> are enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20invocation_logs">Link to this property</a>

persist: optional boolean

Whether log persistence is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20logs%20%3E%20(property)%20persist">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20logs">Link to this property</a>

redact\_query\_string: optional boolean

Whether query strings are removed from request URLs in logs and traces.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20redact_query_string">Link to this property</a>

<details>

<summary>

traces: optional object { destinations, enabled, head\_sampling\_rate, 2 more }

Trace settings for the Worker.

</summary>

destinations: optional array of string

A list of destinations where traces will be exported to.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20destinations">Link to this property</a>

enabled: optional boolean

Whether traces are enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20enabled">Link to this property</a>

head\_sampling\_rate: optional number

The sampling rate for traces. From 0 to 1 (1 = 100%, 0.1 = 10%).

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20head_sampling_rate">Link to this property</a>

persist: optional boolean

Whether trace persistence is enabled for the Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20persist">Link to this property</a>

<details>

<summary>

propagation\_policy: optional "authenticated" or "accept"

Controls how inbound trace context (traceparent/tracestate) headers on incoming requests are handled. “authenticated” honors inbound trace context only when accompanied by a valid trace auth token. “accept” unconditionally accepts inbound trace context. Requires the trace propagation feature to be enabled. Returns null when the trace propagation feature is not enabled for the account.

</summary>

One of the following:

"authenticated"

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20propagation_policy%20%3E%20(member)%200">Link to this property</a>

"accept"

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20propagation_policy%20%3E%20(member)%201">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20traces%20%3E%20(property)%20propagation_policy">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability%20%3E%20(property)%20traces">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20observability">Link to this property</a>

<details>

<summary>

placement: optional object { mode } or object { region } or object { hostname } or 5 more

Placement configuration used when creating new Previews.

</summary>

One of the following:

<details>

<summary>

Mode object { mode }

</summary>

mode: "smart"

Enables <a href="https://developers.cloudflare.com/workers/configuration/smart-placement">Smart Placement</a>.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%200%20%3E%20(property)%20mode">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%200">Link to this property</a>

<details>

<summary>

Region object { region }

</summary>

region: string

Cloud region for targeted placement in format ‘provider:region’.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%201%20%3E%20(property)%20region">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%201">Link to this property</a>

<details>

<summary>

Hostname object { hostname }

</summary>

hostname: string

HTTP hostname for targeted placement.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%202%20%3E%20(property)%20hostname">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%202">Link to this property</a>

<details>

<summary>

Host object { host }

</summary>

host: string

TCP host and port for targeted placement.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%203%20%3E%20(property)%20host">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%203">Link to this property</a>

<details>

<summary>

object { mode, region }

</summary>

mode: "targeted"

Targeted placement mode.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%204%20%3E%20(property)%20mode">Link to this property</a>

region: string

Cloud region for targeted placement in format ‘provider:region’.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%204%20%3E%20(property)%20region">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%204">Link to this property</a>

<details>

<summary>

object { hostname, mode }

</summary>

hostname: string

HTTP hostname for targeted placement.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%205%20%3E%20(property)%20hostname">Link to this property</a>

mode: "targeted"

Targeted placement mode.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%205%20%3E%20(property)%20mode">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%205">Link to this property</a>

<details>

<summary>

object { host, mode }

</summary>

host: string

TCP host and port for targeted placement.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%206%20%3E%20(property)%20host">Link to this property</a>

mode: "targeted"

Targeted placement mode.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%206%20%3E%20(property)%20mode">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%206">Link to this property</a>

<details>

<summary>

object { mode, target }

</summary>

mode: "targeted"

Targeted placement mode.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%207%20%3E%20(property)%20mode">Link to this property</a>

<details>

<summary>

target: array of object { region } or object { hostname } or object { host }

Array of placement targets (currently limited to single target).

</summary>

One of the following:

<details>

<summary>

Region object { region }

</summary>

region: string

Cloud region in format ‘provider:region’.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%207%20%3E%20(property)%20target%20%3E%20(items)%20%3E%20(variant)%200%20%3E%20(property)%20region">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%207%20%3E%20(property)%20target%20%3E%20(items)%20%3E%20(variant)%200">Link to this property</a>

<details>

<summary>

Hostname object { hostname }

</summary>

hostname: string

HTTP hostname for targeted placement.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%207%20%3E%20(property)%20target%20%3E%20(items)%20%3E%20(variant)%201%20%3E%20(property)%20hostname">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%207%20%3E%20(property)%20target%20%3E%20(items)%20%3E%20(variant)%201">Link to this property</a>

<details>

<summary>

Host object { host }

</summary>

host: string

TCP host:port for targeted placement.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%207%20%3E%20(property)%20target%20%3E%20(items)%20%3E%20(variant)%202%20%3E%20(property)%20host">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%207%20%3E%20(property)%20target%20%3E%20(items)%20%3E%20(variant)%202">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%207%20%3E%20(property)%20target">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement%20%3E%20(variant)%207">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20placement">Link to this property</a>

<details>

<summary>

tail\_consumers: optional array of object { name }

Other Workers that should consume logs from newly created Previews.

</summary>

name: string

Name of the consumer Worker.

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20tail_consumers%20%3E%20(items)%20%3E%20(property)%20name">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config%20%3E%20(property)%20tail_consumers">Link to this property</a>

</details>

<a href="#(resource)%20workers.beta.workers%20%3E%20(model)%20worker%20%3E%20(schema)%20%3E%20(property)%20previews_base_config">Link to this property</a>

</details>

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20result>)

success: true

Whether the API call was successful.

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20success>)

<details>

<summary>

result\_info: optional object { count, page, per\_page, 2 more }

</summary>

count: optional number

Total number of results for the requested service.

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20result_info%20%3E%20(property)%20count">Link to this property</a>

page: optional number

Current page within paginated list of results.

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20result_info%20%3E%20(property)%20page">Link to this property</a>

per\_page: optional number

Number of results per page of results.

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20result_info%20%3E%20(property)%20per_page">Link to this property</a>

total\_count: optional number

Total results available without any search parameters.

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20result_info%20%3E%20(property)%20total_count">Link to this property</a>

total\_pages: optional number

The number of total pages in the entire result set.

<a href="#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20result_info%20%3E%20(property)%20total_pages">Link to this property</a>

</details>

[Link to this property](<#(resource)%20workers.beta.workers%20%3E%20(method)%20list%20%3E%20(network%20schema)%20%3E%20(property)%20result_info>)

### List Workers

HTTP

HTTPTypeScriptPythonGoTerraform

```
curl https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/workers \
    -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
```

200 example

```
{
  "errors": [
    {
      "code": 1000,
      "message": "message",
      "documentation_url": "documentation_url",
      "source": {
        "pointer": "pointer"
      }
    }
  ],
  "messages": [
    {
      "code": 1000,
      "message": "message",
      "documentation_url": "documentation_url",
      "source": {
        "pointer": "pointer"
      }
    }
  ],
  "result": [
    {
      "id": "e8f70fdbc8b1fb0b8ddb1af166186758",
      "created_on": "2019-12-27T18:11:19.117Z",
      "logpush": true,
      "name": "my-worker",
      "observability": {
        "agents": {
          "enabled": true,
          "head_sampling_rate": 1,
          "persist": true
        },
        "enabled": true,
        "head_sampling_rate": 1,
        "issues": {
          "enabled": true
        },
        "logs": {
          "destinations": [
            "string"
          ],
          "enabled": true,
          "head_sampling_rate": 1,
          "invocation_logs": true,
          "persist": true
        },
        "redact_query_string": true,
        "traces": {
          "destinations": [
            "string"
          ],
          "enabled": true,
          "head_sampling_rate": 1,
          "persist": true,
          "propagation_policy": "authenticated"
        }
      },
      "references": {
        "dispatch_namespace_outbounds": [
          {
            "namespace_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "namespace_name": "my-dispatch-namespace",
            "worker_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "worker_name": "my-worker"
          }
        ],
        "domains": [
          {
            "id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "certificate_id": "certificate_id",
            "hostname": "my-worker.example.com",
            "zone_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "zone_name": "example.com"
          }
        ],
        "durable_objects": [
          {
            "namespace_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "namespace_name": "my-durable-object-namespace",
            "worker_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "worker_name": "my-worker"
          }
        ],
        "queues": [
          {
            "queue_consumer_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "queue_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "queue_name": "my-queue"
          }
        ],
        "workers": [
          {
            "id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "name": "my-worker"
          }
        ]
      },
      "subdomain": {
        "enabled": true,
        "preview_url_suffix": "-my-worker.my-subdomain.workers.dev",
        "previews_enabled": true,
        "url": "https://my-worker.my-subdomain.workers.dev"
      },
      "tags": [
        "my-team",
        "my-public-api"
      ],
      "tail_consumers": [
        {
          "name": "my-tail-consumer"
        }
      ],
      "updated_on": "2019-12-27T18:11:19.117Z",
      "deployed_on": "2019-12-27T18:11:19.117Z",
      "previews_base_config": {
        "cache_options": {
          "enabled": true,
          "cross_version_cache": true
        },
        "env": {
          "MY_ENV_VAR": {
            "type": "plain_text"
          }
        },
        "limits": {
          "cpu_ms": 50,
          "subrequests": 1000
        },
        "logpush": true,
        "observability": {
          "agents": {
            "enabled": true,
            "head_sampling_rate": 1,
            "persist": true
          },
          "enabled": true,
          "head_sampling_rate": 1,
          "issues": {
            "enabled": true
          },
          "logs": {
            "destinations": [
              "string"
            ],
            "enabled": true,
            "head_sampling_rate": 1,
            "invocation_logs": true,
            "persist": true
          },
          "redact_query_string": true,
          "traces": {
            "destinations": [
              "string"
            ],
            "enabled": true,
            "head_sampling_rate": 1,
            "persist": true,
            "propagation_policy": "authenticated"
          }
        },
        "placement": {
          "mode": "smart"
        },
        "tail_consumers": [
          {
            "name": "my-tail-consumer"
          }
        ]
      }
    }
  ],
  "success": true,
  "result_info": {
    "count": 1,
    "page": 1,
    "per_page": 20,
    "total_count": 2000,
    "total_pages": 100
  }
}
```

##### Returns Examples

200 example

```
{
  "errors": [
    {
      "code": 1000,
      "message": "message",
      "documentation_url": "documentation_url",
      "source": {
        "pointer": "pointer"
      }
    }
  ],
  "messages": [
    {
      "code": 1000,
      "message": "message",
      "documentation_url": "documentation_url",
      "source": {
        "pointer": "pointer"
      }
    }
  ],
  "result": [
    {
      "id": "e8f70fdbc8b1fb0b8ddb1af166186758",
      "created_on": "2019-12-27T18:11:19.117Z",
      "logpush": true,
      "name": "my-worker",
      "observability": {
        "agents": {
          "enabled": true,
          "head_sampling_rate": 1,
          "persist": true
        },
        "enabled": true,
        "head_sampling_rate": 1,
        "issues": {
          "enabled": true
        },
        "logs": {
          "destinations": [
            "string"
          ],
          "enabled": true,
          "head_sampling_rate": 1,
          "invocation_logs": true,
          "persist": true
        },
        "redact_query_string": true,
        "traces": {
          "destinations": [
            "string"
          ],
          "enabled": true,
          "head_sampling_rate": 1,
          "persist": true,
          "propagation_policy": "authenticated"
        }
      },
      "references": {
        "dispatch_namespace_outbounds": [
          {
            "namespace_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "namespace_name": "my-dispatch-namespace",
            "worker_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "worker_name": "my-worker"
          }
        ],
        "domains": [
          {
            "id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "certificate_id": "certificate_id",
            "hostname": "my-worker.example.com",
            "zone_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "zone_name": "example.com"
          }
        ],
        "durable_objects": [
          {
            "namespace_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "namespace_name": "my-durable-object-namespace",
            "worker_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "worker_name": "my-worker"
          }
        ],
        "queues": [
          {
            "queue_consumer_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "queue_id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "queue_name": "my-queue"
          }
        ],
        "workers": [
          {
            "id": "e8f70fdbc8b1fb0b8ddb1af166186758",
            "name": "my-worker"
          }
        ]
      },
      "subdomain": {
        "enabled": true,
        "preview_url_suffix": "-my-worker.my-subdomain.workers.dev",
        "previews_enabled": true,
        "url": "https://my-worker.my-subdomain.workers.dev"
      },
      "tags": [
        "my-team",
        "my-public-api"
      ],
      "tail_consumers": [
        {
          "name": "my-tail-consumer"
        }
      ],
      "updated_on": "2019-12-27T18:11:19.117Z",
      "deployed_on": "2019-12-27T18:11:19.117Z",
      "previews_base_config": {
        "cache_options": {
          "enabled": true,
          "cross_version_cache": true
        },
        "env": {
          "MY_ENV_VAR": {
            "type": "plain_text"
          }
        },
        "limits": {
          "cpu_ms": 50,
          "subrequests": 1000
        },
        "logpush": true,
        "observability": {
          "agents": {
            "enabled": true,
            "head_sampling_rate": 1,
            "persist": true
          },
          "enabled": true,
          "head_sampling_rate": 1,
          "issues": {
            "enabled": true
          },
          "logs": {
            "destinations": [
              "string"
            ],
            "enabled": true,
            "head_sampling_rate": 1,
            "invocation_logs": true,
            "persist": true
          },
          "redact_query_string": true,
          "traces": {
            "destinations": [
              "string"
            ],
            "enabled": true,
            "head_sampling_rate": 1,
            "persist": true,
            "propagation_policy": "authenticated"
          }
        },
        "placement": {
          "mode": "smart"
        },
        "tail_consumers": [
          {
            "name": "my-tail-consumer"
          }
        ]
      }
    }
  ],
  "success": true,
  "result_info": {
    "count": 1,
    "page": 1,
    "per_page": 20,
    "total_count": 2000,
    "total_pages": 100
  }
}
```