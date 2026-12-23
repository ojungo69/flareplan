#!/bin/sh
# Check the exact public server in isolation and exercise the compiled CLI without the source tree.
set -eu
die() { echo "pack-smoke: $*" >&2; exit 1; }
out=
if [ "$#" -ne 0 ]; then
  if [ "$#" -ne 2 ] || [ "$1" != --release ] || [ -z "$2" ]; then
    echo "Usage: sh scripts/pack-smoke.sh [--release NEW_DIRECTORY]" >&2
    exit 2
  fi
  case "$2" in
    -*) die "choose a new release directory" ;;
    *) out=$2 ;;
  esac
  if [ -e "$out" ] || [ -L "$out" ]; then die "choose a new release directory"; fi
fi
REPO=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT

# The server embeds catalog JSON and clients copy the plugin tree. Reject even ignored local files.
git -C "$REPO" ls-files --others -- plugin catalog .claude-plugin .omp-plugin .agents/plugins > "$T/extra"
[ ! -s "$T/extra" ] || die "untracked files in the catalog or plugin distribution"
version=$(node -p 'require(process.argv[1]).version' "$REPO/package.json")
server="flareplan-$version.mjs"
mkdir "$T/public" "$T/mcp"
set --
if [ -n "$out" ]; then set -- --check "$REPO/plugin/release.txt"; fi
digest=$(node "$REPO/scripts/build-plugin.mjs" "$T/public/$server" "$@")
node "$REPO/scripts/mcp-pack-smoke.mjs" "$T/public/$server" "$T/mcp" "$version"

# Install only locked production dependencies from the store filled by the frozen checkout install.
(cd "$REPO" && pnpm build)
pkg="$T/compiled"
mkdir -p "$pkg/.agents"
cp -R "$REPO"/dist "$REPO"/catalog "$REPO"/plugin "$REPO"/.claude-plugin "$REPO"/.omp-plugin "$pkg/"
cp -R "$REPO"/.agents/plugins "$pkg/.agents/"
cp "$REPO"/package.json "$REPO"/pnpm-lock.yaml "$pkg/"
(cd "$pkg" && pnpm install --offline --prod --frozen-lockfile --ignore-scripts)
for f in dist/cli.js dist/mcp.js dist/hooks/run.js dist/collect/code/parse-worker.js dist/protocol/run-inputs-worker.js \
  .agents/plugins/marketplace.json .claude-plugin/marketplace.json .omp-plugin/marketplace.json \
  plugin/plugin.json plugin/.claude-plugin/plugin.json \
  plugin/.antigravity-plugin/plugin.json plugin/.mcp.json plugin/mcp.json plugin/mcp_config.json plugin/prepare.mjs \
  plugin/release.txt plugin/scripts/start-mcp plugin/assets/logo.png plugin/skills/flareplan/references/project.md \
  plugin/skills/flareplan/SKILL.md plugin/hooks/claude.json plugin/scripts/flareplan plugin/scripts/flareplan-hook plugin/scripts/flareplan-mcp; do
  [ -f "$pkg/$f" ] || die "missing $f"
done

bin="$pkg/plugin/scripts/flareplan"
want="{\"flareplan\":\"$version\"}"
[ "$(node "$pkg/dist/cli.js" --version)" = "$want" ] || die "compiled CLI version mismatch"
[ "$("$bin" --version)" = "$want" ] || die "launcher version mismatch"
for mcp in "$pkg/dist/mcp.js" "$pkg/plugin/scripts/flareplan-mcp"; do
  node "$REPO/scripts/mcp-pack-smoke.mjs" "$mcp" "$T/mcp" "$version"
done
node "$pkg/plugin/prepare.mjs" "$T/local plugins" --claude-hooks
[ ! -e "$T/local plugins/.omp-plugin" ] || die "the public OMP catalog would override this prepared copy"
node "$REPO/scripts/mcp-pack-smoke.mjs" "$T/local plugins/plugin/mcp.json" "$T/mcp" "$version" "$pkg/dist/mcp.js"

export FLAREPLAN_HOME="$T/home"
cp -R "$REPO/fixtures/workers/booking-kv" "$T/project"
"$bin" init --repo "$T/project" --json > "$T/init.json" || die "init failed: $(cat "$T/init.json")"
set +e
"$bin" check --repo "$T/project" --json > "$T/check.json"
code=$?
set -e
[ "$code" -eq 4 ] || die "check exited $code, expected 4 (Actions remain)"
# This fixture must fail the rule. An incomplete child-process scan can also return the rule as unknown.
node -e '
  const e = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (e.state !== "needs_input" || !e.results.some((r) => r.rule === "kv.atomic-requirement" && r.status === "fail")) process.exit(1);
' "$T/check.json" || die "expected needs_input with a failing kv.atomic-requirement finding"

# The hooks: run.js directly first (plugin/scripts/flareplan-hook hides every failure by design). In an untrusted
# repository it prints nothing; once trusted it gives Claude the open items, and the launcher finds it in the compiled copy.
# trustRepo is the function behind the person-only `flareplan trust`, called here on the temporary FLAREPLAN_HOME.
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
cmp -s "$T/hook.out" "$T/hook-launcher.out" || die "plugin/scripts/flareplan-hook did not run the compiled hook"

# The generated hook config must point at this build and preserve the same trusted output.
printf '%s' "$payload" | node -e '
  const { spawnSync } = require("node:child_process");
  const { readFileSync } = require("node:fs");
  const { hooks } = JSON.parse(readFileSync(process.argv[1], "utf8"));
  const [launch] = hooks.SessionStart[0].hooks;
  const result = spawnSync(launch.command, launch.args, { input: readFileSync(0) });
  if (result.status !== 0 || result.stderr.length || !result.stdout.equals(readFileSync(process.argv[2]))) process.exit(1);
' "$T/local plugins/plugin/hooks/claude.json" "$T/hook.out" || die "the prepared hook did not match the trusted result"

if [ -n "$out" ]; then
  mkdir "$out"
  cp "$T/public/$server" "$out/"
  printf '%s  %s\n' "$digest" "$server" > "$out/SHA256SUMS"
  if command -v sha256sum >/dev/null; then
    (cd "$out" && sha256sum -c SHA256SUMS)
  else
    (cd "$out" && shasum -a 256 -c SHA256SUMS)
  fi
fi
echo "pack-smoke: ok (standalone server and local tools $version)"
