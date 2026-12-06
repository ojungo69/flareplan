# Dogfood: a real Worker project and a real account (read-only)

Plan Task 19, spec §16.1–16.2. Run on 2026-12-07 against one of the user's own Worker projects (a sync service;
its name, IDs, URLs and paths are kept out of this repository) and the Cloudflare account the `cf` CLI's default
profile reaches.

## How it was run

- Read-only. FlarePlan's state was kept outside the project with `--state-dir`, so nothing was written into it.
  The project repository's `git status --porcelain` was hashed before and after every run and never changed.
- Static: `init`, then `check`. Account: `inspect --account` (cf, allowlisted read-only operations, run from an
  empty directory with a minimal environment), then `check --full`.
- Outputs shown here are counts and rule results; the account is identified only by FlarePlan's hash, and no
  account ID, name or email appears in FlarePlan's output or its records.

## Expected findings (spec §16.1) and what FlarePlan reported

| Expected | Reported | Verdict |
|---|---|---|
| KV used as a kill switch: changes take 60 s or more to propagate, plus the code's own cache (30 s by default) | `kv.flag-propagation`: unknown, medium, inferred, on both functions that read the flag. The message cites the documented propagation delay and the missing documented maximum, and says a requirement limit cannot be confirmed without measuring. | Found. On the first run FlarePlan missed the cache-time variable because the code reads it in a helper; fixed ("find a KV flag's cache time in a same-file helper it calls"). It now finds the variable and says its value could not be resolved: the value comes from the environment, and the 30 s default in the code is not read. |
| A Durable Object declared the `exports` way | `do.class-declaration` returned nothing: the class is declared in `exports` and exists in the code, and the rule reported only problems. | Checked, but invisibly at the time; fixed since (see below). |
| Secret names checked against the config | `binding.declared-vs-used`: three values the code reads are declared nowhere in the config and appear only in an example secrets file: unknown, high, "it may be a secret set outside the config". | Found, and stated correctly: FlarePlan cannot see secrets set with `wrangler secret put`, so it does not call them missing. |

The other 18 `binding.declared-vs-used` results were `pass` (observed).

## Account (read-only)

- `inspect --account` ran 7 listing operations: 6 listed completely; `workers.settings` is reported as
  unsupported by this `cf` version, not as empty. 72 resources: 21 Workers, 13 queues, 12 KV namespaces, 11 R2
  buckets, 10 D1 databases, 5 Durable Object namespaces.
- `check --full`: 27 results, 21 `pass`, 6 `unknown`, 0 `fail`. The three `snapshot.coverage` results moved from
  unknown (no snapshot) to `pass` (listed completely).
- `account.resource-exists`: unknown, high: "Which account the default environment uses is not confirmed to be the
  snapshot's account (account unresolved); no resource was compared." This is right. The project's config names no
  account, and the account the default profile reaches has no Worker with this project's name in its complete
  Worker listing, so the project probably runs on a different account. FlarePlan did not guess; comparing the
  resources needs a person to say which account the project uses.

## Problems this run found

1. Fixed: the KV kill switch's cache-time variable was missed when a helper reads it (above).
2. Fixed: `do.class-declaration` now reports a correctly declared class as `not_applicable`, severity info, "nothing
   to report", so "checked and fine" no longer looks like "not checked" (a heuristic rule cannot report `pass`).
3. Fixed: the Action attached to the unresolved account said to run `flareplan inspect --account`, which does not
   resolve it. It now names what does: map the environment to an account label in `flareplan.yaml`
   (`environments.<env>.account` with `deployed`, `accounts.<label>.cf_profile`), then a person runs
   `flareplan inspect --account --confirm-label <label>` in a terminal.
4. Open: the kill-switch message could quote the code's default cache time when the variable has one.

## Not done

- The account comparison itself: it needs the user to say which account the project runs on.
- Requirements and decisions for the project: this run checked config, code and account only.
