#!/bin/zsh
# Runs `flareplan init` and `flareplan check --json` over a copy of each clean-corpus template (spec §15.2) and prints
# one JSON line per template. State lives in a temp FLAREPLAN_HOME outside the copies; the templates are never run.
set -u
REPO=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export FLAREPLAN_HOME="$T/home"
for d in "$REPO"/fixtures/clean-corpus/templates/*/; do
  name=$(basename "$d")
  cp -R "$d" "$T/$name"
  st="$FLAREPLAN_HOME/clean/$name"
  node "$REPO/src/cli.ts" init --repo "$T/$name" --state-dir "$st" --json > "$T/$name.init.json"
  node "$REPO/src/cli.ts" check --repo "$T/$name" --state-dir "$st" --json > "$T/$name.check.json"
  python3 -I - "$name" "$T/$name.check.json" <<'PY'
import json, sys
name, path = sys.argv[1:3]
e = json.load(open(path))
rs = e["results"]
count = lambda s: sum(1 for r in rs if r["status"] == s)
print(json.dumps({
  "name": name, "state": e["state"], "fail": count("fail"), "unknown": count("unknown"), "pass": count("pass"),
  "not_applicable": count("not_applicable"),
  "critical": sum(1 for r in rs if r["severity"] == "critical" and r["status"] in ("fail", "unknown")),
  "fails": [{"rule": r["rule"], "subject": r["subject"]} for r in rs if r["status"] == "fail"],
  "unknowns": [{"rule": r["rule"], "subject": r["subject"]} for r in rs if r["status"] == "unknown"],
}))
PY
done
