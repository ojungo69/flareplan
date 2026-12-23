# Service selection study

On 24 requests that nobody had tuned for, one design contained every expected service **4 times** when FlarePlan
read the request alone, **14 times** when an agent described the jobs in its own words, and **22 times** when the
agent named them by capability ID. [What happens on requests it has never seen?](#what-happens-on-requests-it-has-never-seen)

With FlarePlan, a small model named every needed service more often. A larger model did so without it, at a half to a
third of the cost. [Does it change what an agent picks?](#does-it-change-what-an-agent-picks)

On December 13 the first option contained all expected product IDs on **31 of 32 known requests**,
with and without role phrases. We used these cases during development, and the new requests show how little that says
about anyone else's. A hit does not establish whether
the customer's plan covers the design or the integration works. The [paired agent study](#what-did-an-agent-choose)
below is a separate experiment with earlier releases.

Splitting a complex request into short, product-neutral jobs still helps trace missing evidence.
On 16 additional requests in the v0.5 series, one conditional design named all the expected services in 4 cases using the original
wording and 11 when an agent also supplied the jobs. These counts measure candidate discovery. They cannot
establish whether a deployment is safe, affordable or the best design. The
[regression check](#does-familiar-background-change-the-result) also varies what the prompt says
about familiar products. We retain the earlier studies below.

## What happens on requests it has never seen?

On December 23 an agent that knew neither the implementation nor the capability IDs wrote
[24 requests](../../evals/selection/everyday.json) in everyday words, with the services that would answer them. We froze
the file, scored version 0.10.1 and only then changed the code. Two more agents, both Claude Sonnet, read the requests
without the answers and filled in `roles`. One had the tool's definition from 0.10.1, which asks for short phrases. The
other had the new definition, which lists the capability IDs.

| Input | All targets in first five | In one design | In the first design | No design at all |
| --- | ---: | ---: | ---: | ---: |
| 0.10.1, request alone | 15/24 | 4/24 | 4/24 | 14/24 |
| 0.10.1, jobs described in the agent's words | 20/24 | 14/24 | 13/24 | 4/24 |
| New version, the same descriptions | 20/24 | 15/24 | 13/24 | 4/24 |
| New version, jobs named by capability ID | 23/24 | 22/24 | 21/24 | 1/24 |

The agent used an ID for 36 of its 38 jobs. The tool understands wording no better than before. The one request that the
third row gains comes from a design that joins the jobs it could place and leaves the other open. The gain in the last
row comes from asking the reader. An agent described one job as "sign-in restricted to company Google accounts", which
matched nothing. The other named the same job `identity-aware-access`.

One of the two misses showed a fault. The request spoke of SQL questions over old readings. The agent had named the
right three jobs, and FlarePlan still added a relational database to the requirements because it saw the word SQL. No
design could then cover everything. It now reports such a guess in `unconfirmed_capabilities` and does not require it.
That brings the count to 23, on a request we had read by then. The last miss is a game server with a UDP protocol: the
catalog has reviewed Spectrum for TCP only.

These counts measure which services appear together in a design. One agent wrote the questions, one filled in each set of
roles, and each ran once. They say nothing about plans or limits. Now that the requests are public, later runs are
regression checks. [Files and commands](../../evals/selection/README.md#everyday-requests)

## Does it change what an agent picks?

We put the same 24 requests to Claude Code, each in a fresh session, and asked only which Cloudflare services to use and
what to add. The question did not mention new products or research. Every session could search the web. Some also had
FlarePlan's skill and MCP server, and the agent decided whether to call it.

| Agent | Every needed service | The 9 requests that need a recent one | Mentions the beta where we expect one | Adds a product we did not expect | Cost of 24 requests |
| --- | ---: | ---: | ---: | ---: | ---: |
| Claude Haiku 5.5 alone, 3 runs | 65/72 | 20/27 | 5/18 | 6/72 | $0.14 |
| with FlarePlan 0.10.1, 3 runs | 68/72 | 23/27 | 6/18 | 5/72 | $0.05 |
| with the new version, 3 runs | 72/72 | 27/27 | 14/18 | 5/72 | $0.05 |
| Claude Sonnet 5.6 alone, 1 run | 24/24 | 9/9 | 5/6 | 1/24 | $0.54 |
| with the new version, 1 run | 24/24 | 9/9 | 6/6 | 3/24 | $1.66 |

Alone, the small model answered a feature rollout with KV, an event replay with Queues and a repository per customer with
nothing at all. It rarely used the web. With FlarePlan it found Flagship, K2 and Artifacts, and cost less because it no
longer searched.

**The larger model found every needed service without FlarePlan.** It used the web in half of the sessions and knew the
rest. FlarePlan's skill and reply then mostly added to the bill. Four builds of the new version cost between $1.05 and
$1.69 for the same 24 requests, two to three times as much as without it. Their replies were about equally long. How
much of the prompt came from the cache made most of the difference.

All seven misses of the small model alone come from the same three requests, so do not read 65 against 72 as a general
error rate. The two versions of FlarePlan are closer than the table suggests: in two of the four misses with 0.10.1 the
agent never called it. We had also read these requests while we changed the new version, so its rows are not a blind
result. The table holds the last build. The three before it scored 72/72, 71/72 and 72/72. A mention of a beta counts
even when it is about another product in the same answer, and a product we did not expect may still be a sensible one.
Nobody checked the prose of the answers, and we tested one vendor's models on synthetic requests. The
[recorded answers](../../evals/selection/everyday-answers.json) hold the products, tools and cost of every session, and
`pnpm eval:answers` recomputes the table.

## What did an agent choose?

We ran a small paired study of [12 requests](../../evals/selection/scenarios.json), six in English and six in
Japanese. Both conditions used the official Cloudflare skill, Docs MCP and isolated public `cf docs search`.
Both could consult the official documentation, Blog, Changelog and public CLI command search. Docs MCP
sometimes returned no usable passages. The agents could look up the primary pages directly.
The second condition also received the output of the FlarePlan release candidate's `recommend --archive`
for the original request, existing product IDs and Workers plan when known.

| Measure | Official tools | Official tools plus FlarePlan |
| --- | ---: | ---: |
| Accepted primary product | 12/12 | 12/12 |
| Correct keep, add, conditional or partial decision | 12/12 | 12/12 |
| All required fit details | 12/12 | 12/12 |
| All specified risks or limits | 11/12 | 12/12 |
| Required plan checks | 12/12 | 12/12 |
| Direct evidence for choice and constraint | 12/12 | 12/12 |
| Listed unsupported claims | 0 | 0 |
| Weighted points | 118/120 | 120/120 |

Both sets of blinded reviewers arrived at these totals. The only scoring difference was the standard maximum
retention period in the event-replay scenario. Both answers chose K2, handled repeated delivery and called
for at least 14 days of retention. The assisted response also stated the 30-day standard maximum.
See [K2 limits](https://developers.cloudflare.com/k2/platform/limits/) and [delivery guarantees](https://developers.cloudflare.com/k2/reference/delivery-guarantees/).

**This does not demonstrate superiority over the official tools.** In that case the frozen FlarePlan output
did not even list K2. The agent found it using the same public resources available to the other condition.
The difference could be normal variation. The starting model already chose the expected primary service in
every case. Both prompts explicitly encouraged recent alternatives. Neither condition used an account.

We kept the original scores after improving the tool. Only four initial reports contained an accepted primary
product inside a proposed design. Reviewing the misses led to more precise role detection, prerequisite checks,
feature-specific evidence and checks of existing resources before proposing additions. We also corrected
incidental article matches. Current behavior on those 12 public requests is development feedback.

### Per-case points

| Case | Main question | Official | Assisted |
| --- | --- | ---: | ---: |
| S01 | Keep an existing global text store | 10 | 10 |
| S02 | Provision private Git remotes | 10 | 10 |
| S03 | Process uploads with retries | 10 | 10 |
| S04 | Control admission for an event | 10 | 10 |
| S05 | Reuse connections while preserving fresh reads | 10 | 10 |
| S06 | Ingest and query Iceberg tables | 10 | 10 |
| S07 | Recover from a bad database import | 10 | 10 |
| S08 | Replay retained events for independent readers | 8 | 10 |
| S09 | Check video processing and caption limitations | 10 | 10 |
| S10 | Wait for approval and resume a process | 10 | 10 |
| S11 | Make website search discoverable to agents | 10 | 10 |
| S12 | Permit direct, temporary uploads | 10 | 10 |

The average within-pair difference was +0.17 points on a ten-point scale. We ran one session per condition
and scenario, with fresh instances of the same model. We alternated which condition went first by scenario.
Both had the same instructions and a requested budget of four minutes and nine public lookup calls.
The assisted reports involved additional retrieval across 141 distinct public URLs shared across the 12 runs.
The word and lookup budgets were instructions to agents. We did not measure or equalize total tokens, latency
or network cost. All projects were synthetic. The procedure and [scoring records](../../evals/selection/README.md)
are public. Replaying a recorded evaluation cannot predict how another agent will use the plugin.

## Can the tool surface the right combination?

The v0.5 offline checks use two different sets of 16 requests. Each has eight Japanese and eight English requests.
A listing hit requires all target roles in the first five products. A design hit requires them together in
one option. We do not pool products from different options. These measures check coverage only.
Merely retaining an existing product in the baseline does not earn a design hit.

| Input and timing | First five | One design | Existing service retained without additions | Input errors |
| --- | ---: | ---: | ---: | ---: |
| First set, original run before review | 12/16 | 4/16 | 1/4 | 0 |
| First set, after reviewing its misses | 15/16 | 15/16 | 4/4 | 0 |
| First set, revised tool plus role phrases | 15/16 | 15/16 | 4/4 | 0 |
| Additional set, original requests | 10/16 | 4/16 | 2/4 | 0 |
| Additional set, requests plus role phrases | 14/16 | 11/16 | 3/4 | 0 |

The first set exposed long requests where a familiar background service crowded out the intended job.
We used those examples to improve the software, so the revised first-set numbers are regression checks.
The remaining miss is p08. The frozen target was the Cloudflare One root. The tool chose the more specific
Access policies entry. We kept the original exact-ID rule.

A separate author wrote the [additional requests](../../evals/selection/transfer.json) without the implementation,
prior questions or answer labels. The author saw some earlier aggregate results in the session context.
A fresh agent received only the request, existing services and plan fields, and wrote
[short role phrases](../../evals/selection/transfer-roles.json) without the expected products or rankings.
The role-assisted run supplements the original unmodified-request protocol. The original runs on the frozen
candidate were 10/16 and 4/16. The first role-assisted run was 15/16 and 11/16. After isolating role boundaries
and fixing scope handling, the listing count fell by one. The table uses the v0.5 implementation.

| Additional set | Original first five | With roles | Original designs | With roles |
| --- | ---: | ---: | ---: | ---: |
| Japanese | 5/8 | 7/8 | 2/8 | 6/8 |
| English | 5/8 | 7/8 | 2/8 | 5/8 |
| Existing service sufficient | 4/4 | 4/4 | 2/4 | 3/4 |
| Different or specialized service | 2/4 | 4/4 | 1/4 | 4/4 |
| Multiple services required | 2/4 | 3/4 | 1/4 | 3/4 |
| Networking, security and identity | 2/4 | 3/4 | 0/4 | 1/4 |

The last category remains difficult. In the additional set, six original requests and eight role-assisted
requests produced an explicit referral for further research. A referral can coexist with a partial design and
earns no independent credit. Missing results count as misses. Finding a proposal leaves account checks,
interoperability, deployment safety, pricing, regional availability and limits open.

## Does familiar background change the result?

We replayed the same 32 public cases against the packaged index. The target IDs and role phrases were
unchanged. Two variants mention that another project has extensive documentation and examples for familiar
services, at the beginning or end of the request. The last variant changes the declared stack instead.
See the [input construction and counters](../../evals/selection/README.md#familiarity-check).

| Version and input | All targets in first five | In one design | In the first design |
| --- | ---: | ---: | ---: |
| 0.5.1, original | 25/32 | 19/32 | 19/32 |
| 0.5.1, original plus roles | 29/32 | 26/32 | 23/32 |
| 0.6.0, original | 27/32 | 24/32 | 24/32 |
| 0.6.0, original with preface or postscript, each | 24/32 | 24/32 | 24/32 |
| 0.6.0, original with extra current products | 27/32 | 24/32 | 24/32 |
| 0.6.0, original plus roles | 31/32 | 29/32 | 29/32 |
| 0.6.0, roles with preface, postscript or extra products, each | 31/32 | 29/32 | 29/32 |
| December 13, original or extra current products | 31/32 | 31/32 | 31/32 |
| December 13, preface or postscript | 30/32 | 31/32 | 31/32 |
| December 13, roles in all four variants | 31/32 | 31/32 | 31/32 |

The one exact-ID miss in the December 13 results is p08. FlarePlan returns the narrower Access
policies ID instead of its parent. This also counts as one extra product ID. In t09, the added background
text displaces a target from the listings. The first design still covers the queue and page rendering.
The update adds two network roles and uses the intent behind a staged rollout, a failed-job destination,
a private download, a signup check or admission during a demand spike. It uses no case IDs at runtime.
All eight runs completed without input errors.

### What changed in 0.6.0?

For example, the earlier version offered a queue for retrying failed jobs before the option that could
also render a page. The later version shows both jobs together first. Each can still have unresolved
conditions. The exact-ID misses with roles are p08, t14 and t16. The first uses the narrower Access
policies ID. The remaining two require network products whose capabilities the catalog does not yet cover.
The Japanese photo request in t03 now leads with the existing Images service for a square crop.
Whether the chosen settings preserve the required aspect ratio and avoid enlarging small photos
still needs verification. Without role phrases, adding background pushes three target IDs out of the
first five for t09, t13 and t16. There were no input errors in either version.

### Does the first option introduce other products?

We also counted first designs with at least one product ID outside both the project's current products
and the accepted IDs. We ran the same evaluator against the tagged 0.5.1 source. With the original stack
and short roles, 0.5.1 flagged four cases (p08, t02, t07 and t15). The new version flagged one (p08).
This count includes designs missing an expected product. In p08 the more specific Access policies ID
counts as an addition even though it is part of the intended service.

In t02 the customer asked about migrating a KV lookup. Keeping SQL available for comparison avoids
assuming a second database is required. In t07 the customer already has two model providers. The
failover and reporting requirement leads to AI Gateway. The agent must check the specific providers and
metrics. In t15 a recurring health check no longer implies running a separate Worker. An extra product
may be a necessary dependency. A missing design never adds a product and still counts as a coverage miss.

We inspected these cases during development, including the new tests for Pages, images and failover.
The counts cannot establish accuracy on unseen tasks or a change in the final decision a model would make.
The check reports extra product IDs separately. It does not test live availability or integration.
The paired agent pilot above remains the comparison with official tools.

## Twenty focused regression requests

We recorded [20 more public inputs](../../evals/selection/workload-cases.json) before implementing the new
roles. Thirteen exercise known gaps in public web search, TCP and HTTP origins, browser control or
email. Seven cover adjacent cases where those services could be unnecessary. The prior code found
all target IDs in the first design on the seven controls. This checkout does so for all 20, both with and
without role phrases. We observed no additional product in those 40 first designs. The tests separately
check missing citations, explicit exclusions, connections to the wrong kind of origin, stage conflicts and
unverified account access. See the [reproduction steps](../../evals/selection/README.md#workload-cases).

For coverage of the live indexes and Blog windows, see the [public source audit](product-coverage.md).
For the earlier six-task study of review quality, see the [B/C comparison](bc-comparison.md).
