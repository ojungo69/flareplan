# attest fixtures

`runner-output/*.txt` is the real stdout of vitest 5.1.2 (`vitest run <file>`) and Node 26.14.0 (`node --test <file>`)
for small test files: passing, failing, empty, skipped, throwing on import, and printing a fake summary (vitest; and
a node test printing a vitest one, `node-fake-vitest.txt`).
They were recorded with `NO_COLOR=1` and a minimal environment; the temp directory path is replaced with
`/tmp/example-repo`. `test/protocol/attest.test.ts` replays them through a fake `ExecFn`, so tests never run a runner.

Re-record them when a runner's summary format changes: `readSummary` fails closed on a format it does not know.
