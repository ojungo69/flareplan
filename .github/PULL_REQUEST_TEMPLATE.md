## What and why

<!-- What changes for a person or an agent using FlarePlan, and why. Link the issue if there is one. -->

## Evidence

<!-- The commands you ran and what they showed. Keep this current as the pull request changes. -->

- [ ] `pnpm typecheck && pnpm test && pnpm eval:dev`
- [ ] `./scripts/clean-corpus.sh`, if `src/collect/code/` or `src/rules/` changed: fail 0, critical 0, unknown count explained
- [ ] `pnpm mutation`, if a file it covers changed: every mutant killed, `docs/eval/mutation.md` committed
- [ ] `pnpm test:pack`, if what ships changed

## Honesty rules

- [ ] A test fails without this change.
- [ ] No test that asserts unknown, incomplete or refused behaviour was weakened.
- [ ] Every rule whose results change has a new `version`.
- [ ] Every new `unknown` has an Action whose `done_when` can become true.
- [ ] No secrets, account IDs, email addresses, real resource names or home paths in code, fixtures or output.
- [ ] No new runtime dependency, or the reason for it is written here.
