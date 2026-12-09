#!/bin/sh
# Packs FlarePlan as `npm publish` would, checks what the tarball holds, installs it into an empty project and runs the
# installed CLI and the plugin launcher on a copy of a fixture. Needs network access to install the dependencies.
# Exits 1 on the first problem it reports.
set -eu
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
for f in LICENSE NOTICE README.md README.ja.md package.json dist/cli.js dist/hooks/run.js \
  plugin/.claude-plugin/plugin.json plugin/skills/flareplan/SKILL.md plugin/hooks/hooks.json \
  plugin/scripts/flareplan plugin/scripts/flareplan-hook; do
  grep -qx "$f" "$T/files.txt" || { echo "pack-smoke: the tarball lacks $f" >&2; missing=1; }
done
for f in "$REPO"/catalog/*.json; do
  f="catalog/$(basename "$f")"
  grep -qx "$f" "$T/files.txt" || { echo "pack-smoke: the tarball lacks $f" >&2; missing=1; }
done
[ "$missing" -eq 0 ] || exit 1
if grep -E '^(src|test|fixtures|evals|scripts|docs|vendor|coverage|\.flareplan|\.handoff|\.claude|\.github|\.impeccable|\.serena|\.codegraph)/|^(HANDOFF|AGENTS)\.md$|\.test\.(ts|js)$' "$T/files.txt" >&2; then
  die "the files above must not ship"
fi

mkdir "$T/app"
printf '{ "name": "pack-smoke", "private": true }\n' > "$T/app/package.json"
(cd "$T/app" && npm install --no-audit --no-fund --silent "$tgz") || die "npm install of the tarball failed"

version=$(node -p 'require(process.argv[1]).version' "$REPO/package.json")
want="{\"flareplan\":\"$version\"}"
bin="$T/app/node_modules/.bin/flareplan"
launcher="$T/app/node_modules/flareplan/plugin/scripts/flareplan"
got=$("$bin" --version) || die "the installed flareplan --version failed"
[ "$got" = "$want" ] || die "the installed flareplan --version printed $got, expected $want"
got=$("$launcher" --version) || die "the plugin launcher failed"
[ "$got" = "$want" ] || die "the plugin launcher printed $got, expected $want"

export FLAREPLAN_HOME="$T/home"
cp -R "$REPO/fixtures/workers/booking-kv" "$T/project"
"$bin" init --repo "$T/project" --json > "$T/init.json" || die "init failed: $(cat "$T/init.json")"
set +e
"$bin" check --repo "$T/project" --json > "$T/check.json"
code=$?
set -e
[ "$code" -eq 4 ] || die "check exited $code, expected 4 (Actions remain)"
node -e '
  const e = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (e.state !== "needs_input" || !Array.isArray(e.results) || e.results.length === 0) process.exit(1);
' "$T/check.json" || die "check did not return needs_input with results"

echo "pack-smoke: ok ($(wc -l < "$T/files.txt" | tr -d ' ') files in $(basename "$tgz"))"
