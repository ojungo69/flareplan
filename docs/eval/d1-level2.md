# D1 Level-2 test: one winner among 20 concurrent claims on a real D1 database

Plan Task 20, spec §16.3. Run on 2026-12-07 (JST) with the user's approval to create a temporary D1 database,
test it and delete it. Brief §6.2 defines level 2 as an integration test in an isolated environment, with the
environment, billing and deletion targets limited.

## What was claimed

`fixtures/workers/booking-d1` claims a slot with one conditional statement:

```sql
UPDATE slots SET booked_by = ? WHERE id = ? AND booked_by IS NULL RETURNING id
```

The decision under test, recorded through `flareplan review` in a scratch copy of that fixture, says this
statement gives exactly one winner when many requests claim the same slot at once (fact
`SF-d1-conditional-update`, code key `d1.statement:src/booking.ts#claimSlot`).

## How it was tested

1. A temporary database `flareplan-l2-<UTC timestamp>` was created with `cf d1 create`, with one table
   (`slots (id TEXT PRIMARY KEY, booked_by TEXT)`) and one free slot. Every `cf` call ran from an empty
   directory, so no project config or `.env` was read.
2. The proof obligation (level 2, runner `node --test` registered in `$FLAREPLAN_HOME/config.json`) is
   `test/d1-single-winner.test.mjs`. It frees the slot, then starts 20 claims at once. Each claim is one
   `cf d1 query <database> --sql … --params …` call, so each is its own request to the D1 HTTP API. The test
   passes only if exactly one claim gets a row back.
3. The negative control (`L2_NAIVE=1`) replaces the claim with what the statement prevents: a `SELECT`, then an
   unconditional `UPDATE` when the slot looked free.
4. `flareplan attest OBL-d1-single-winner-9b3a` ran the test and the control and recorded the run.
5. The database was deleted with `cf d1 delete --force` and the deletion was checked twice.

The test file, with the database ID replaced by a placeholder (the real ID is not recorded anywhere):

```js
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DB = "<temporary database id>";
const N = 20;
const naive = process.env.L2_NAIVE === "1";
// cf reads cloudflare.config.ts and .env from its working directory, so it runs in an empty one.
const cwd = mkdtempSync(join(tmpdir(), "d1l2-"));

function query(sql, params = []) {
  const args = ["d1", "query", DB, "--sql", sql, ...params.flatMap((p) => ["--params", p])];
  return new Promise((resolve, reject) =>
    execFile("cf", args, { cwd, maxBuffer: 1 << 22, timeout: 120_000 }, (err, stdout) =>
      err ? reject(new Error(`cf d1 query failed (exit ${err.code})`)) : resolve(JSON.parse(stdout)),
    ),
  );
}

const rowsOf = (r) => (Array.isArray(r) ? r[0] : r).results ?? [];
const changesOf = (r) => (Array.isArray(r) ? r[0] : r).meta?.changes ?? 0;

async function claim(i) {
  const who = `client-${i}`;
  if (naive) {
    const seen = rowsOf(await query("SELECT booked_by FROM slots WHERE id = ?", ["slot-1"]));
    if (seen.length !== 1 || seen[0].booked_by !== null) return false;
    return changesOf(await query("UPDATE slots SET booked_by = ? WHERE id = ?", [who, "slot-1"])) === 1;
  }
  const rows = rowsOf(await query("UPDATE slots SET booked_by = ? WHERE id = ? AND booked_by IS NULL RETURNING id", [who, "slot-1"]));
  return rows.length === 1;
}

test("20 concurrent claims for one slot: exactly one wins", { timeout: 240_000 }, async () => {
  await query("UPDATE slots SET booked_by = NULL WHERE id = ?", ["slot-1"]);
  const wins = (await Promise.all(Array.from({ length: N }, (_, i) => claim(i)))).filter(Boolean).length;
  assert.equal(wins, 1, `${wins} of ${N} clients believe they won`);
});
```

## Results

| Run | Outcome |
|---|---|
| Test, run directly once to check the harness | pass: exactly 1 of 20 claims won (3.9 s) |
| Negative control, run directly once | fail: `20 of 20 clients believe they won` (4.5 s) |
| `flareplan attest`, first try | refused, exit 3, `E_REVISION_CONFLICT` on `test/d1-single-winner.test.mjs`: the database ID was filled into the test after the decision recorded the file's digest. The fix Action was to review the proposal again as an update (`decision.existing` with `expect_revision`). |
| `flareplan attest`, after that review | exit 0: `passed, strong; 1 tests counted; negative control failed as expected; test agent-authored, unreviewed` |
| `cf d1 delete --force` | exit 0 |
| `cf d1 list` afterwards | 10 databases on one page; neither the temporary name nor its ID is listed |
| `cf d1 query <deleted id> --sql "SELECT 1"` | exit 1: `[7404] The database <id> could not be found`, HTTP 404 |

The recorded obligation (`flareplan explain DEC-booking-write-path-de1b`): status `passed`, strength `strong`,
`tests_counted: 1`, `negative_control: failed_as_expected`, test label `agent-authored, unreviewed`. The label
stays until a person runs `flareplan decision review DEC-…` in a terminal.

## What this shows, and what it does not

- On a real D1 database, the conditional `UPDATE … RETURNING` gave one winner among 20 concurrent claims, and the
  check-then-write the statement replaces let all 20 claims believe they won. The control failing that clearly
  shows the test can fail, which is what `strong` stands for.
- n is one run of each arm. Concurrency outcomes vary between runs; one strong run is evidence, not a bound.
- The claims went through the D1 HTTP API, one request each, not through a Worker's D1 binding. The property
  tested, that one statement decides the winner, does not depend on the client path, but Worker-side retries,
  the Sessions API and read replication were not exercised.
- The test is agent-authored and no person has reviewed it.

## Problems this run found

1. **The ADR did not follow the attested decision.** After `attest` passed, `adr/<date>-booking-write-path.md`
   still showed the obligation `open` and the revision before the run, because only `review` and
   `review --judgments` rendered ADRs. Fixed in commit "fix(adr): rewrite the ADR after attest, decision review
   and waive": `attest`, `decision review` and `obligation waive` now rewrite the ADR from the new revision, in the
   language it was written in (now recorded in its front matter).
2. **attest did not ask before a level-2 test reached Cloudflare.** Its remote guard read only the Wrangler config's
   bindings. This test reaches D1 through `cf`, not a binding, so attest ran it without `--allow-remote`, and the run
   record did not say that it touched a real resource. The user had approved this test in advance, so nothing ran
   without consent here, but FlarePlan would not have stopped an agent. Fixed after this run: attest now refuses a
   level-2 or level-3 obligation unless it runs with `--allow-remote` (use the token from the refusal's Action; a
   person may type the `OBL-…` instead), which needs the user's explicit OK, and the run records what was allowed in
   `remote_allowed`. `last_run.local` is documented as "ran on this machine", which says nothing about
   what the test touched (brief §6.2 warns against reading "local" as safe).
3. **Process:** the plan said to tell the user right before creating the database. The database was created
   without that message; the user was told afterwards. It held one table and one row and was deleted a few
   minutes later.

## Reproduce

Requires a signed-in `cf` with D1 write access. Run each `cf` command from an empty directory.

```sh
cf d1 create --name flareplan-l2-$(date -u +%Y%m%d%H%M%S)            # note the uuid it prints
cf d1 query <uuid> --sql "CREATE TABLE slots (id TEXT PRIMARY KEY, booked_by TEXT); INSERT INTO slots VALUES ('slot-1', NULL);"
# put <uuid> into the test above, then in a scratch copy of fixtures/workers/booking-d1:
flareplan review .flareplan/inputs/proposals/booking-write-path.json --json   # a proposal with the level-2 obligation
flareplan attest OBL-… --json
cf d1 delete <uuid> --force
cf d1 query <uuid> --sql "SELECT 1"                                  # expect [7404] not found
```
