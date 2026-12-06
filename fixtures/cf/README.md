# Recorded cf CLI outputs (sanitized)

Recorded on 2026-12-06 with `cf` 1.0.0-rc.7 by running each allowlisted read-only
command once, from an empty working directory, with `CLOUDFLARE_ACCOUNT_ID` set and
stdin closed. Every ID, name, title, script, email and timestamp was replaced with a
fake value (`000…0001`, `example-<field>-<n>`, `2026-01-01T00:00:00Z`) before saving.
No value from the real account is stored here.

Per operation: `argv.json` (arguments after `cf`), `stdout.json`, `stderr.txt`, `exit.txt`.

Observed shapes:
- List items are printed to stdout as a JSON array; R2 prints an object `{"buckets": [...]}`.
- Pagination info is printed to stderr as one text line: `result_info: {...}`.
- `workers scripts search` prints no `result_info` at all.
- D1 items use `uuid`, Queues use `queue_id` / `queue_name`, DO namespaces carry `use_sqlite`.
- There is no `cf` command for `GET /accounts/{id}/workers/scripts/{name}/settings`
  (`cf schema --list` has only the Workers for Platforms variant), so per-Worker
  bindings are `unsupported` through cf.
