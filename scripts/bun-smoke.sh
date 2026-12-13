#!/bin/sh
# Packs FlarePlan as `npm publish` would, installs the tarball with Bun into an empty project and runs the installed CLI
# on Bun's runtime (`bun --bun`, as `bunx --bun flareplan` does) on a copy of a fixture. The README's Bun line rests on
# this script. Needs Bun, Node (for `npm pack`) and network access to install the dependencies.
# Exits 1 on the first problem it reports.
set -eu
REPO=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
die() { echo "bun-smoke: $*" >&2; exit 1; }

command -v bun > /dev/null || die "bun is not installed"
# npm runs `prepack` (the build) before it packs.
(cd "$REPO" && npm pack --pack-destination "$T" --silent) > "$T/name.txt" || die "npm pack failed"
tgz="$T/$(tail -n 1 "$T/name.txt")"
[ -f "$tgz" ] || die "no tarball at $tgz"

mkdir "$T/app"
printf '{ "name": "bun-smoke", "private": true }\n' > "$T/app/package.json"
(cd "$T/app" && bun add --ignore-scripts "$tgz") > "$T/add.log" 2>&1 || die "bun add failed"
cli="$T/app/node_modules/flareplan/dist/cli.js"
[ -f "$cli" ] || die "bun add did not install $cli"
fp() { bun --bun "$cli" "$@"; }

version=$(node -p 'require(process.argv[1]).version' "$REPO/package.json")
got=$(fp --version) || die "flareplan --version failed on Bun"
[ "$got" = "{\"flareplan\":\"$version\"}" ] || die "flareplan --version printed $got on Bun"

export FLAREPLAN_HOME="$T/home"
cp -R "$REPO/fixtures/workers/booking-kv" "$T/project"
fp init --repo "$T/project" --json > "$T/init.json" || die "init failed on Bun: $(cat "$T/init.json")"
set +e
fp check --repo "$T/project" --json > "$T/check.json"
code=$?
set -e
[ "$code" -eq 4 ] || die "check exited $code on Bun, expected 4 (Actions remain)"
# kv.atomic-requirement comes from the code scan, which parses in a child process with the native parser: its result
# shows that the scanner ran on Bun, not only the config reader.
node -e '
  const e = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (e.state !== "needs_input" || !e.results.some((r) => r.rule === "kv.atomic-requirement" && r.status === "fail")) process.exit(1);
' "$T/check.json" || die "check on Bun did not return needs_input with a failing kv.atomic-requirement result"

mkdir "$T/mcp"
(cd "$T/app" && bun run --bun flareplan-plugin "$T/local plugins") || die "Bun plugin preparation failed"
bun --bun "$REPO/scripts/mcp-pack-smoke.mjs" "$T/local plugins/plugin/mcp.json" "$T/mcp" "$version" \
  "$T/app/node_modules/flareplan/dist/mcp.js" || die "the installed Bun MCP server failed"

echo "bun-smoke: ok (Bun $(bun --version), flareplan $version)"
