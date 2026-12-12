# False positives on official Cloudflare templates (spec §15.2)

Measured on 2026-12-07 with `scripts/clean-corpus.sh`, first after the commit "fix(code): an ack in the loop that
calls unfollowed code counts as per-message", then again after the IF-B2 follow-up was merged ("merge: IF-B2
follow-up"), which made the code scanner stricter (52 results: 29 unknown, 20 pass, 3 not applicable). Re-measured on
2026-12-08 after fixing `binding.declared-vs-used` so environments whose entrypoint was not examined (zero `env.use`
facts because `saas-admin-template`'s unbuilt `main: "./dist/index.js"` does not exist yet) no longer receive `pass`
results: `fail` (0), `critical` (0), `unknown` (29) and `not_applicable` (3) stayed the same, while `pass` dropped
from 20 to 17 (49 results total). Re-measured on 2026-12-09 after updating `binding.declared-vs-used` so an
unexamined literal entrypoint (`saas-admin-template`'s unbuilt `main: "./dist/index.js"`, which was skipped before)
is reported as `unknown` (`default.main`) instead of staying silent: `fail` (0), `critical` (0), `pass` (17) and
`not_applicable` (3) stayed the same, while `unknown` rose from 29 to 30 (50 results total).

Re-measured on 2026-12-12 after following environment arguments across module boundaries. Four templates
now report an unresolved binding read. In `durable-chat-template`, a copy of the environment reaches
`routePartykitRequest`. In `to-do-list-kv-template`, the environment passes through `getLoadContext` to a
Remix handler. Both `openauth-template` and `r2-explorer-template` pass the environment to the fetch method
of an object returned by a factory. The scanner cannot establish all the reads in those four handlers.
The last two gained one shared finding each. R2 Explorer also lost two unused-binding passes.
Each check now explains what to inspect.

## Method

- Corpus: the 12 official Workers templates in `fixtures/clean-corpus/templates/` (cloudflare/templates at
  `9674298`, MIT; see `fixtures/clean-corpus/NOTICE.md`). They cover D1 (4), Durable Objects (3), KV (2), R2,
  Queues and Workflows (2).
- For each template, a copy gets `flareplan init` and `flareplan check --json`, with the state kept outside the copy.
  No account snapshot is taken and no requirement is written, so this is what an agent sees on first contact.
- A `fail` or a `critical` result on a template counts as a false positive unless a person confirms a real defect.

## Result

**fail: 0 of 50 results. critical (fail or unknown): 0 of 50.** No result needed adjudication.

| Template | fail | critical | unknown | pass | not applicable |
|---|---|---|---|---|---|
| chanfana-openapi-template | 0 | 0 | 2 | 1 | 0 |
| d1-starter-sessions-api-template | 0 | 0 | 2 | 1 | 0 |
| d1-template | 0 | 0 | 2 | 1 | 0 |
| durable-chat-template | 0 | 0 | 3 | 1 | 1 |
| email-routing-template | 0 | 0 | 1 | 4 | 0 |
| hello-world-do-template | 0 | 0 | 2 | 1 | 1 |
| openauth-template | 0 | 0 | 4 | 2 | 0 |
| r2-explorer-template | 0 | 0 | 4 | 0 | 0 |
| saas-admin-template | 0 | 0 | 3 | 0 | 0 |
| to-do-list-kv-template | 0 | 0 | 3 | 0 | 0 |
| workers-builds-notifications-template | 0 | 0 | 6 | 0 | 0 |
| workflows-starter-template | 0 | 0 | 2 | 2 | 1 |
| **Total** | **0** | **0** | **34** | **13** | **3** |

The 34 unknown results, by rule (each carries an Action):

| Rule | Count | Why it is unknown |
|---|---|---|
| `snapshot.coverage` | 24 | No account snapshot was taken; the Action is `flareplan inspect --account`. |
| `binding.declared-vs-used` | 8 | Three names the code uses appear only in `.dev.vars.example`, so they may be secrets set outside the config (spec §9.2 ③), and one entrypoint (`default.main` in `saas-admin-template`) could not be examined. In four templates other modules may read bindings that the scanner cannot trace. |
| `queues.idempotency` | 1 | Queues deliver at least once and the consumer's effects sit in helpers the scanner did not follow. |
| `queues.consumer-dlq` (draft) | 1 | The consumer has no dead letter queue, so messages past `max_retries` are deleted. |

## Fixed while measuring

The first runs on this corpus showed three wrong unknowns, now fixed (each with a test):

- An `assets` block without a binding name was read as an unreadable entry (commit "fix: two false unknowns found on
  the official templates").
- `queues.batch-redelivery` fired on a consumer that acks inside its message loop (same commit).
- An ack in a loop that calls helpers the scanner could not follow was not counted as per-message (commit
  "fix(code): an ack in the loop that calls unfollowed code counts as per-message").

## Limits

- n = 12 templates and 50 results. This shows the absence of false fails on these templates, not a precision rate.
- The templates carry no requirements, so the requirement-linked paths of the heuristic rules (`kv.atomic-requirement`,
  the fail path of `d1.check-then-act`, `kv.flag-propagation` with a stated maximum) cannot fire here. The dev cases
  and unit tests cover those paths; this corpus says nothing about their false positives.
- No account was read, so `account.resource-exists` is not exercised here. The dogfood run on a real project and a
  live account (docs/eval/dogfood-sync-hub.md) covers that.
