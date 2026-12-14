# Service selection performance

The 0.7.0 candidate does less work on repeated searches. It still reads the current indexes and
announcement feeds for every online request. The comparison below uses the same catalog and
requirements on both sides. It measures computation on one Apple Silicon Mac with Node.js 26.15.0.

| Workload | Before | After | Time saved | Peak RSS before / after |
| --- | ---: | ---: | ---: | ---: |
| 296 offline recommendations with output checks | 2.543 s | 1.673 s | 34% | 245 / 244 MiB |
| 256 public familiarity checks | 2.250 s | 1.444 s | 36% | 245 / 247 MiB |
| One fresh CLI recommendation, offline | 359 ms | 308 ms | 14% | 152 / 141 MiB |
| Listing search study | 318 ms | 208 ms | 34% | 119 / 119 MiB |
| Six archive comparisons on recorded responses | 3.317 s | 2.543 s | 23% | 283 / 284 MiB |

The entries are medians from seven pairs of fresh processes after one warm-up pair. The order
alternated. All seven pairs were faster in each row. The numbers include starting Node and running
the TypeScript source. Peak RSS is the operating system's maximum resident memory for each process.
Machine load varies. The archive measurements exclude network time. A live request can spend most of
its time waiting for Cloudflare.

## What changed

- A sample of the 256 requests recorded 498,644 word-splitting calls on about 925 distinct inputs.
  Product search indexes exact public field text. It keeps at most 2,048 fields of at most 512
  characters each in memory. An edited description gets a different entry. Query text and private
  project data stay out of this index.
- The built-in English and Japanese vocabulary is prepared once per process. Supplied dictionaries
  are rebuilt so a caller can update terms. No decisions or search rankings are cached.
- The CLI loads the selected command on demand. The first nine-run comparison was too noisy to
  distinguish the gain. A 21-run check of a single offline recommendation measured 353 ms versus
  300 ms.
- The Blog reader parses a shard again if the response text changes. It keeps at most eight compact
  parse results, each no more than 262,144 UTF-16 code units, indexed by the SHA-256 of the full
  well-formed XML text. It still requests every shard in scope. The current read must succeed and
  any changed article, unavailable source or incomplete listing is evaluated on each request.

We used [Fast Anything 3.0.0](https://github.com/EL4CTEO/fast-anything/releases/tag/v3.0.0)
and [Rust Anything 5.3.1](https://github.com/erkamyaman/rust-anything/releases/tag/v5.3.1)
to examine the same workload. The Rust bridge could not directly represent the query type used
by search. Moving a tiny tokenizer across that boundary on every call would still leave the repeated
work. At the time of this benchmark, the TypeScript changes kept the same implementation on both
tested runtimes. We did not benchmark a Rust
port.

The profiler's function replay could not distinguish its planted errors. We treated that check as
inconclusive. Whole-command tests separately verified each change. The paired measurements above
also compared the complete output of the combined changes, including result order, evidence,
questions and exit codes. The repository has negative controls for stale listing terms, modified
dictionaries and changed sitemaps.

## Reproduce the offline checks

Install the pinned dependencies in a clean checkout. Run from the repository root.

```sh
pnpm install --frozen-lockfile
node evals/selection/replay.ts
node evals/selection/familiarity.ts
node evals/shortlist/run.ts
node src/cli.ts recommend --offline --allow-needs --json \
  --query "Search the public web and retrieve answers from our private knowledge base." \
  --roles "live web search,managed retrieval" --current ai-gateway --ga-only
```

The [replay](../../evals/selection/replay.ts) runs 32 requests in eight variants and 20 more
requests with and without roles. It fixes the clock and rejects unexpected external operations
or exit statuses. In the measured pair, all 296 calls returned status 4 and produced 5,960,424 bytes
of JSON. The SHA-256 of the ordered exit codes and output was
`6cdc2085acb04d3cae818a41a7b666d23798a32839a88752bce30c30670d0739` on both sides.
Node.js 22.18.0, 24.23.0, 26.15.0 and Bun 1.4.5 produced the same digest. Changes to versions,
catalog facts or output can change it.

To compare implementations, use two temporary checkouts of this version. Keep the fixtures, clock,
dependencies and benchmark driver identical. In one checkout use the preceding implementations of
`src/commands/index.ts`, `src/discover/product-search.ts`, `src/discover/lexicon.ts` and
`src/collect/sources/blog-archive.ts`. Compare exit codes and standard output before comparing elapsed
times. The archive row used a temporary capture of 168 public URLs for six requests. Those responses
are not distributed. The [archive tests](../../test/collect/sources/publication-archives.test.ts)
cover changed and unreadable responses with small local fixtures.
