# Clean corpus: official Cloudflare templates

The directories under `templates/` are copies of Cloudflare's official Workers templates from
https://github.com/cloudflare/templates at commit `9674298a122ac464f8d4d8d2b38c3491d6b35d18`
(fetched 2026-12-06), used under the MIT license in `templates/LICENSE`.

They are the "normal Workers" set of spec §15.2: FlarePlan runs `check` over each one, and every
`fail` and `critical` result is counted and then judged by hand as a true issue or a false positive.
They are never executed. They are data for the static scanner only.

Changes from upstream, made only to keep the repository small:
- Lock files (`package-lock.json`, `pnpm-lock.yaml`), images and fonts are left out.
- In every template except `hello-world-do-template`, `worker-configuration.d.ts` keeps only the
  generated `Env` declarations; the runtime types after `// Begin runtime types` are removed.
  `hello-world-do-template` keeps the full generated file (about 600 KB), so the corpus still
  contains one large generated declaration file.

The IDs in the templates' Wrangler configs (D1 `database_id`, KV `id`) are Cloudflare's public
template placeholders from that repository, not IDs from any account used by this project.
