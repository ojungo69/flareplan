# Contributing to FlarePlan

FlarePlan is one paragraph and one skill. A good change usually removes a sentence. Coding agents: `AGENTS.md` holds
the rules in the form agents read.

## Changing the text

1. Say what an agent did or failed to do, and how often. One surprising session is a reason to measure, not yet a
   reason to add a sentence.
2. Change `plugin/skills/flareplan/paragraph.en.md` and `paragraph.ja.md` together, and copy the text into both READMEs.
3. Measure the new wording. `docs/evidence.md` describes the tests and their limits. Numbers for an older wording do not
   carry over.
4. Run `node --test`. It needs Node.js 22 or later and no installation.

Test material that nobody has read stays private, so that later versions can be tested with it.

## Commits and pull requests

- Write plain English. Commit subjects follow the `type: summary` form (`feat:`, `fix:`, `docs:`, `test:`, `ci:`,
  `chore:`).
- Commit with your GitHub noreply address.
- The design decisions in `docs/superpowers/specs/` are written in Japanese. Keep their language when you update them.
- Fill in the pull request template, and keep its evidence current as the pull request changes.

By contributing, you agree that your contribution is licensed under the Apache License, Version 2.0, as section 5 of
the license says.

## Conduct

Be kind and constructive in issues, pull requests and reviews. To report abuse, use GitHub's "Report content" on the
comment, issue or pull request.

## Releasing (maintainers)

1. Set the same version in the three `plugin.json` files, in `.omp-plugin/marketplace.json` and in both READMEs, and add
   an entry to `CHANGELOG.md`. The tests compare them.
2. Merge, wait for CI on `main`, then tag that commit `v<version>` and push the tag.
3. Create the GitHub release from the tag. It has no files to attach.
4. Leave the tags and release files of 0.10.1 and earlier in place. Installed copies of the old program download them.
