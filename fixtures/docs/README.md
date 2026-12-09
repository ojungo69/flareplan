# Recorded documentation pages

Markdown copies of Cloudflare developer documentation pages, fetched on 2026-12-06
from developers.cloudflare.com with `Accept: text/markdown`, used only as offline test
fixtures (the tool never needs network access in tests). The content is © Cloudflare, Inc.,
from https://github.com/cloudflare/cloudflare-docs, used under the Creative Commons Attribution
4.0 International license (https://creativecommons.org/licenses/by/4.0/). The pages in `raw/` and
`directory.md` (the Docs directory page) are kept as served. `injected.md`, `kv-how.changed.md` and
`kv-how.quote-removed.md` are modified copies made for tests; the first line of each says what was
changed.
`raw/<topic>--<page>.md` mirrors the research collection in `docs/research/`.

One page comes from GitHub instead: `raw/official-skill-baseline--cloudflare-skill.md` is
`skills/cloudflare/SKILL.md` of https://github.com/cloudflare/skills (main, Apache-2.0),
byte-identical to the research copy (sha256 `0a1b70b5…b1061`). The page of the
`cloudflare/mcp` README facts is not recorded.
