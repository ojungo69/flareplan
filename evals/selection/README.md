# Reproduce the selection checks

Use the repository's pinned pnpm version and Node.js 22.18 or newer. Run from the repository root after
`pnpm install --frozen-lockfile`.

```sh
pnpm eval:selection
pnpm eval:discovery
pnpm eval:discovery --roles
pnpm eval:discovery --transfer
pnpm eval:discovery --transfer --roles
pnpm eval:discovery --everyday
pnpm eval:discovery --everyday --described
pnpm eval:discovery --everyday --named
pnpm eval:familiarity
pnpm eval:answers
```

These commands run without network access or Cloudflare credentials. The first checks the saved answer spans
and recomputes points. The next seven run the current CLI on public synthetic requests against the packaged
snapshot. The familiarity check adds background about unrelated products to the same requests. The last command counts
what Claude Code recommended with and without FlarePlan. See the
[results and limits](../../docs/eval/service-selection.md).

## Paired agent pilot

A separate author created [scenarios.json](scenarios.json) and [rubric.json](rubric.json) before running
either condition. The SHA-256 digests of those UTF-8 files at that point were
`b90400f94aa51f5a4fc2c586d30dfd9d5a3f416a4aab9ba8a4e9ffb432a01119` and
`309a64961f0da510c713b98cab3b407c5a23033cfe5769acdd4fce8f202ecd6c`.
Neither the scenarios nor the rubric came from a private project.

Each fresh session received one original request and the same task. Give one leading product, a decision
to keep, add, qualify or only partially satisfy the request, the component roles, alternatives, prerequisites,
risks, plan constraints and direct official links. Consider recent releases and combinations. Prefer a
small design that meets the constraints. State what could change the choice. Do not provision anything.
Aim for at most 220 words plus links. Do not name the research tools in the response.

Both conditions used Cloudflare's official skill, Docs MCP and an isolated invocation of the official public
CLI documentation search. No project directories or credentials were supplied. The assisted condition also
received a FlarePlan report. The release candidate ran once per case with the original `query`, `--archive`,
`--current` when the input identified a service, and `--workers-plan` only for known plans.
This pre-release implementation preceded the multi-role improvements. We do not distribute the fetched
web archives or claim that a fresh agent run will reproduce these answers.

[pairs.json](pairs.json) contains the recorded answers and the assignment. The first and second readings
used separate agents and the same randomly assigned A/B labels, balanced across the twelve requests.
The reviewers saw the request, the criteria, citations and answers without the assignment. The three primary
reviewers each extracted four pairs. Two further reviewers independently read six pairs each. See
[judgments.json](judgments.json) and [second-reading.json](second-reading.json).

- The primary choice earns three points for a member of the frozen accepted set, using only the listed aliases.
- The decision earns one point. A conditional answer identifies an entitlement that needs verifying.
  A partial answer states an unmet requirement.
- Fit and risk earn two points each. Plan and evidence earn one each. Each requires all elements of its criterion.
  Evidence must cover the choice and a material constraint. One direct source can support both.
- A listed unsupported claim caps the result at four points. Discussing an option to reject it does not
  trigger the cap. Optional components add no points. An unanswered request would receive zero.
- Each nonempty array of answer spans records a positive judgment or an unsupported claim. The script checks
  that those words or URLs occur in the corresponding answer. Reviewing their meaning requires judgment.

## Offline discovery

[discovery.json](discovery.json) was the first additional set. [transfer.json](transfer.json) was collected
after the first set informed improvements. Each question has required groups of canonical documentation
slugs. Any one ID in a group suffices, and all groups must be represented. The selector sees only the
query, existing stack and supplied plans. The `--roles` runs additionally include the short phrases in
[roles.json](roles.json) or [transfer-roles.json](transfer-roles.json). A separate agent produced each set
of phrases without reading the target lists. The report shows product IDs and coverage outcomes for each case. Inspect the recommendation separately to check evidence gaps.

The original file digests were
`3ed18bddee84c1f09f895a88468290192b357eec482e7601254b9a9c1ec52044` and
`e078d14e94b0a91e55c2e4636914879edd734cf5122e530b5a0b945cb5f53bdb`.
See [initial-discovery.json](initial-discovery.json) for the archived first run. The earlier outputs remain
historical. The rerun uses the current implementation and may change when coverage changes.

## Everyday requests

[everyday.json](everyday.json) holds 24 requests, 12 in Japanese and 12 in English, in the words a shop owner or a
developer would use. An agent wrote them and their target groups from the 34 product names and official one-line
descriptions. It saw neither the implementation nor the capability IDs nor any earlier question. We recorded the file's
digest before the change it measures:
`7de7acb6d35cc8eb5783a3e22dbeeefe694947ad3ee3544446fd30bbd2ce70ff`.

[everyday-roles.json](everyday-roles.json) holds the jobs that two more agents read in those requests. Each got the
requests without the targets, the tool's definition and its paragraph of the skill. `described` comes from the
definition in 0.10.1, which asks for short phrases. `named` comes from the one that lists the capability IDs. The model
(Claude Sonnet) and the rest of the prompt were the same. See the
[results](../../docs/eval/service-selection.md#what-happens-on-requests-it-has-never-seen).

[everyday-answers.json](everyday-answers.json) records 264 Claude Code sessions, one per request and run, on
December 23. Each started in an empty folder without user settings, with `claude -p`, the built-in WebSearch and WebFetch
and, in the FlarePlan runs, the skill and the MCP server of version 0.10.1 or of this change. This change did not have
`excluded_products` yet, which none of the requests calls for. The prompt was the request followed by:

> Which Cloudflare services should I use for this? I already use: Workers.
> Answer with JSON only: {"use": [official names of the products that do the job, including ones I already have],
> "add": [only the ones I need to add], "why": "one or two sentences"}

Japanese requests had the same question in Japanese. The file keeps product IDs, the tools called, whether the answer
mentions a beta or preview, and the cost Claude Code reported. It leaves out the prose. A name outside the reviewed
products, such as DNS, stays as the agent wrote it. See
[what changed](../../docs/eval/service-selection.md#does-it-change-what-an-agent-picks).

## Familiarity check

`pnpm eval:familiarity` runs the 32 public requests with and without the fixed role phrases.
It runs each input unmodified, with a preface, with a postscript and with extra current products.
The [driver](familiarity.ts) draws those products from Workers, Workers KV, D1 and R2. It removes the
existing and target IDs from this pool. That choice uses the answers to prevent a distractor from
naming a target. Only the resulting request, current products, optional roles and plan fields are given
to the tool. The wording says that another project has extensive examples and documentation.

The `leading` count checks the first design only. `lost_listing`, `lost_design` and `lost_leading`
identify cases that scored a hit on the unmodified input and missed after the change. Input errors count
as misses and cause a nonzero exit. Treat these as regression checks on known questions. They cannot
measure how often a live model would adopt a less familiar product.

`additions_outside_targets` records the case and each first-design product ID outside the union of
the declared stack and the accepted product IDs. It includes cases with a missing target. The check
runs after selection. It flags items for inspection, including prerequisites and differences in ID
granularity. A missing design has no additions and still misses the coverage check.

## Workload cases

`pnpm exec vitest run test/discover/workload-evidence.test.ts` exercises the offline recommendation
path and synthetic source failures. Each [row](workload-cases.json) lists an ID, a request, short roles,
the required products, products to avoid and an optional zone plan. Each request runs twice using
Workers Paid, once with roles and once without. A hit requires all target IDs in the first option.
The test checks explicitly excluded products separately. It also checks that every supplied role in
these examples maps to a job. Every option still leaves fit unassessed.

## Complete response replay

`node evals/selection/replay.ts` checks all 296 offline requests and prints one digest of the exit codes
and complete JSON responses. Compare it across performance changes using the same catalog, package
version and inputs. See the [measurements and limitations](../../docs/eval/performance.md).
