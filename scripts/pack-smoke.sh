#!/bin/sh
# Packs FlarePlan as `npm publish` would, checks what the tarball holds, installs it into an empty project and runs the
# installed CLI, MCP server and plugin launcher on a copy of a fixture. Needs network access to install the dependencies.
# Exits 1 on the first problem it reports.
set -eu
manager=${1-npm}
case "$manager:$#" in
  npm:0|npm:1|pnpm:1|yarn:1) ;;
  *) echo 'Usage: sh scripts/pack-smoke.sh [npm|pnpm|yarn]' >&2; exit 2 ;;
esac
REPO=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
die() { echo "pack-smoke: $*" >&2; exit 1; }

# npm runs `prepack` (the build) before it packs.
(cd "$REPO" && npm pack --pack-destination "$T" --silent) > "$T/name.txt" || die "npm pack failed"
tgz="$T/$(tail -n 1 "$T/name.txt")"
[ -f "$tgz" ] || die "no tarball at $tgz"
tar -tzf "$tgz" | sed 's#^package/##' | LC_ALL=C sort > "$T/files.txt"

missing=0
for f in LICENSE NOTICE README.md README.ja.md docs/mcp-clients.md package.json dist/cli.js dist/mcp.js dist/hooks/run.js dist/collect/code/parse-worker.js dist/protocol/run-inputs-worker.js \
  .agents/plugins/marketplace.json .claude-plugin/marketplace.json plugin/plugin.json plugin/.claude-plugin/plugin.json \
  plugin/.antigravity-plugin/plugin.json plugin/.mcp.json plugin/mcp.json plugin/mcp_config.json plugin/prepare.mjs \
  plugin/release.txt plugin/scripts/start-mcp plugin/assets/logo.png plugin/skills/flareplan/references/project.md \
  plugin/skills/flareplan/SKILL.md plugin/hooks/claude.json plugin/hooks/quiet.mjs plugin/scripts/flareplan plugin/scripts/flareplan-hook plugin/scripts/flareplan-mcp; do
  grep -Fqx "$f" "$T/files.txt" || { echo "pack-smoke: the tarball lacks $f" >&2; missing=1; }
done
for f in "$REPO"/catalog/*.json; do
  f="catalog/$(basename "$f")"
  grep -Fqx "$f" "$T/files.txt" || { echo "pack-smoke: the tarball lacks $f" >&2; missing=1; }
done
[ "$missing" -eq 0 ] || exit 1
if grep -Fxv 'docs/mcp-clients.md' "$T/files.txt" | grep -E '^(src|test|fixtures|evals|scripts|docs|vendor|coverage|\.flareplan|\.handoff|\.claude|\.github|\.impeccable|\.serena|\.codegraph)/|^(HANDOFF|AGENTS)\.md$|\.test\.(ts|js)$' >&2; then
  die "the files above must not ship"
fi
# `files` names whole directories, so npm would also pack a stray local file under them (a .flareplan/ made by running
# the CLI inside plugin/, an editor backup): only what git tracks there may ship.
git -C "$REPO" rev-parse --git-dir > /dev/null 2>&1 || die "run it from a git checkout: the tracked-files check needs git"
git -C "$REPO" -c core.quotePath=false ls-files -- plugin catalog .claude-plugin .agents/plugins | LC_ALL=C sort > "$T/tracked.txt"
grep -E '^(plugin|catalog|\.claude-plugin|\.agents)/' "$T/files.txt" | LC_ALL=C comm -23 - "$T/tracked.txt" > "$T/stray.txt"
if [ -s "$T/stray.txt" ]; then
  cat "$T/stray.txt" >&2
  die "the files above are not tracked by git and must not ship (a new file must be added with git add first)"
fi

mkdir "$T/app"
printf '{ "name": "pack-smoke", "private": true }\n' > "$T/app/package.json"
(
  cd "$T/app" || exit 1
  case "$manager" in
    npm) npm install --ignore-scripts --no-audit --no-fund --silent "$tgz" ;;
    pnpm) pnpm add --ignore-scripts "$tgz" ;;
    yarn) YARN_ENABLE_SCRIPTS=false YARN_NODE_LINKER=node-modules yarn add "flareplan@file:$tgz" ;;
    *) exit 2 ;;
  esac
) > "$T/install.log" 2>&1 || die "could not install the tarball using $manager"
echo "Installed with $manager"

version=$(node -p 'require(process.argv[1]).version' "$REPO/package.json")
want="{\"flareplan\":\"$version\"}"
bin="$T/app/node_modules/.bin/flareplan"
launcher="$T/app/node_modules/flareplan/plugin/scripts/flareplan"
got=$("$bin" --version) || die "the installed flareplan --version failed"
[ "$got" = "$want" ] || die "the installed flareplan --version printed $got, expected $want"
got=$("$launcher" --version) || die "the plugin launcher failed"
[ "$got" = "$want" ] || die "the plugin launcher printed $got, expected $want"

mcp_bin="$T/app/node_modules/.bin/flareplan-mcp"
[ -x "$mcp_bin" ] || die "the MCP binary is missing or not executable"
mkdir "$T/mcp"
node "$REPO/scripts/mcp-pack-smoke.mjs" "$mcp_bin" "$T/mcp" "$version" || die "the installed MCP stdio smoke failed"
node "$REPO/scripts/mcp-pack-smoke.mjs" "$T/app/node_modules/flareplan/plugin/scripts/flareplan-mcp" "$T/mcp" "$version" || die "the plugin runtime launcher failed"
plugin_bin="$T/app/node_modules/.bin/flareplan-plugin"
[ -x "$plugin_bin" ] || die "the plugin command is missing or not executable"
"$plugin_bin" "$T/local plugins" || die "the installed plugin preparation failed"
node "$REPO/scripts/mcp-pack-smoke.mjs" "$T/local plugins/plugin/mcp.json" "$T/mcp" "$version" \
  "$T/app/node_modules/flareplan/dist/mcp.js" || die "the prepared plugin runtime failed"

export FLAREPLAN_HOME="$T/home"
cp -R "$REPO/fixtures/workers/booking-kv" "$T/project"
"$bin" init --repo "$T/project" --json > "$T/init.json" || die "init failed: $(cat "$T/init.json")"
set +e
"$bin" check --repo "$T/project" --json > "$T/check.json"
code=$?
set -e
[ "$code" -eq 4 ] || die "check exited $code, expected 4 (Actions remain)"
# kv.atomic-requirement comes from the code scan, which parses in a child process (dist/collect/code/parse-worker.js):
# its result shows that the packaged scanner ran, not only the config reader.
node -e '
  const e = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (e.state !== "needs_input" || !e.results.some((r) => r.rule === "kv.atomic-requirement")) process.exit(1);
' "$T/check.json" || die "check did not return needs_input with a kv.atomic-requirement result"

# The hooks: run.js directly first (plugin/scripts/flareplan-hook hides every failure by design). In an untrusted
# repository it prints nothing; once trusted it gives Claude the open items, and the launcher finds it in the package.
# trustRepo is the function behind the person-only `flareplan trust`, called here on the temporary FLAREPLAN_HOME.
pkg="$T/app/node_modules/flareplan"
payload=$(node -e 'console.log(JSON.stringify({ hook_event_name: "SessionStart", cwd: process.argv[1], session_id: "pack-smoke", source: "startup" }))' "$T/project")
printf '%s' "$payload" | node "$pkg/dist/hooks/run.js" > "$T/hook.out" || die "the hook entry failed"
[ ! -s "$T/hook.out" ] || die "the hook printed output in an untrusted repository"
node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const [pkg, repo] = process.argv.slice(1);
  const { resolveStateRoot } = await import(pathToFileURL(pkg + "/dist/core/paths.js").href);
  const { trustRepo } = await import(pathToFileURL(pkg + "/dist/commands/trust.js").href);
  await trustRepo(await resolveStateRoot({ repo }));
' "$pkg" "$T/project" || die "could not trust the project"
printf '%s' "$payload" | node "$pkg/dist/hooks/run.js" > "$T/hook.out" || die "the hook entry failed in a trusted repository"
node -e '
  const o = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).hookSpecificOutput;
  if (o?.hookEventName !== "SessionStart" || typeof o.additionalContext !== "string" || !o.additionalContext.startsWith("FlarePlan next:")) process.exit(1);
' "$T/hook.out" || die "the hook gave no SessionStart context in a trusted repository"
printf '%s' "$payload" | "$pkg/plugin/scripts/flareplan-hook" > "$T/hook-launcher.out"
cmp -s "$T/hook.out" "$T/hook-launcher.out" || die "plugin/scripts/flareplan-hook did not run the packaged hook"

echo "pack-smoke: ok ($(wc -l < "$T/files.txt" | tr -d ' ') files in $(basename "$tgz"))"
