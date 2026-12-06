# Recorded account runs (fake values)

（日本語の要約: アカウントの読み取りを、記録した cf の実行で再生するための fixture。`fixtures/cf` と同じ形で、引数が完全に一致した記録だけを返す。値はすべて偽物。403 の stderr とログインの出力の値は、形だけを合わせて作ったもの。実際の cf でまだ確かめていない形は末尾に挙げた。）

Each directory below a fixture holds one cf run in the `fixtures/cf` layout: `argv.json` (the arguments after
`cf`, exactly as FlarePlan sends them), `stdout.json`, `stderr.txt`, and `exit.txt`, or `signal.txt` instead of
`exit.txt` for a run killed by a signal. Directory names are labels only: a replay matches on `argv.json` alone,
and an unrecorded argv answers exit 1 with empty output. There is no `cf --version` recording, so the version is
null.

The listings are copied from `fixtures/cf` (cf 1.0.0-rc.7) with `--profile default` appended, because
`fixtures/workers/booking-kv/.flareplan/flareplan.yaml` names `cf_profile: default`. The queue ID
`000…000a` from `fixtures/cf` is renamed `000…c00a`, so `000…000a` names only booking-kv's `BOOKINGS` namespace.

`auth.whoami/stdout.json` follows the keys `cf auth whoami` printed when observed; every value is fake. The
account `00000000000000000000000000000001` is the canary planted in `fixtures/workers/*/wrangler.jsonc`;
account names are `example-account-N` and the email is `user@example.invalid`. None of these may appear in
FlarePlan output or in any file it writes.

| Fixture | What differs |
|---|---|
| `basic` | Every listing is complete. The first Worker is renamed `booking-api` and the first KV namespace gets booking-kv's ID `000…000a`. |
| `forbidden-kv` | The KV listing exits 1 with status 403 and API code 10000. This stderr is synthetic (no real cf 403 was recorded); its API path carries the account canary, so a leak of stderr text would show. |
| `partial-pages` | KV page 1 of 2 lists 100 namespaces, none of them booking-kv's; page 2 is killed by `SIGTERM`, as by the per-call timeout. |
| `two-accounts` | Only `cf auth whoami`, without `--profile` (no mapping in `flareplan.yaml`): accounts `000…0001` and `000…a002`. |

## Not yet confirmed against a real cf (record these when dogfooding, plan Task 19)

Each gap degrades to a non-complete status, so nothing reads as "absent", but the real output may change what
FlarePlan reports:

- **A real 403.** The `forbidden-kv` stderr is synthetic. If cf reports a 403 without an auth API code (10000,
  9109) or a `status 403` / `HTTP 403` text, the listing reads as `error` (`exit_nonzero`) instead of `denied`,
  `inspect` asks the user (`cf_call_failed`), and the missing permission is not named.
- **A second R2 page.** The `--cursor` flag name is assumed (`src/collect/account/allowlist.ts`); no recording
  has more than one page of buckets.
- **An empty listing.** No recording shows what cf prints for an account with none of a resource. If it prints
  nothing, the listing stays `unsupported` (`empty_stdout`) and `inspect` asks the user
  (`cf_output_unrecognized`) instead of reporting a complete empty list.
