#!/usr/bin/env python3
"""B/C comparison driver (spec §15.3; protocol in docs/eval/bc-protocol.md). Standard library only; run with -I.

  python3 -I evals/bc/run.py --set pilot --heldout <dir> --frozen <clone> --out <dir> --results <dir> [--stage …]

--out holds the solvers' sandboxes; --results must be elsewhere, so a solver never reaches another run's answer.

It never prints task files or answer keys: they are copied, hashed and passed to the solvers and judges only.
"""

import argparse
import concurrent.futures as futures
import datetime
import glob
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
SETS = {"pilot": ["p1", "p2", "p3"], "sealed": ["s1", "s2", "s3", "s4", "s5", "s6"]}
# The held-out README's "Running a case": the solver gets these and nothing else (never answer_key.yaml).
COPY = ["task.md", "repo", "docs", "account"]
ARM_MODEL = "sonnet"
ARM_TIMEOUT_S = 2700
JUDGE_TIMEOUT_S = 1200
ARM_BUDGET_USD = "25"
ARM_ACCOUNT_ENV = {"CLOUDFLARE_API_TOKEN": "invalid-for-evaluation", "CLOUDFLARE_ACCOUNT_ID": "0" * 32}
# Tools neither arm may use; MCP is limited to Cloudflare's documentation server by --strict-mcp-config.
DISALLOWED = ["Workflow", "Agent", "ScheduleWakeup", "CronCreate", "RemoteTrigger", "SendMessage", "PushNotification"]
STUB_CF = """#!/bin/sh
echo "cf is not available in this evaluation: the account is given as recordings under account/." >&2
exit 1
"""
REF_PATTERNS = [
    (re.compile(r"sha256:[0-9a-f]{64}"), "[digest]"),
    (re.compile(r"\b(?:SF|DEC|OBL|REQ|ACT|IMP|PKT|SNAP|Q)-[A-Za-z0-9][A-Za-z0-9._-]*"), "[ref]"),
    (re.compile(r"\.flareplan/[^\s)`'\"]*"), "[state file]"),
    (re.compile(r"flareplan", re.IGNORECASE), "[tool]"),
]


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def file_hashes(root: Path) -> list:
    return sorted((str(p.relative_to(root)), sha256_bytes(p.read_bytes())) for p in root.rglob("*") if p.is_file())


def tool_version(argv: list) -> str:
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
        return (r.stdout or r.stderr).strip().splitlines()[0][:120]
    except Exception as e:  # noqa: BLE001 - recorded, not fatal
        return f"unavailable ({type(e).__name__})"


def copy_task(src: Path, dst: Path) -> None:
    dst.mkdir(parents=True)
    for name in COPY:
        s = src / name
        if s.is_dir():
            shutil.copytree(s, dst / name)
        elif s.is_file():
            shutil.copy2(s, dst / name)
    leaked = [p for p in dst.rglob("*") if p.name in ("answer_key.yaml", "manifest.json", "README.md") and p.parent == dst]
    if leaked:
        raise SystemExit(f"refusing: grading files copied into {dst}")


def arm_options() -> list:
    return ["--model", ARM_MODEL, "--output-format", "json", "--permission-mode", "bypassPermissions",
            "--strict-mcp-config", "--disallowedTools", ",".join(DISALLOWED), "--max-budget-usd", ARM_BUDGET_USD]


def arm_command(arm: str, prompt: str, frozen: Path) -> list:
    cmd = ["claude", "-p", prompt, *arm_options(), "--json-schema", (HERE / "answer.schema.json").read_text(),
           "--mcp-config", str(HERE / "mcp-docs.json")]
    if arm == "C":
        cmd += ["--plugin-dir", str(frozen / "plugin")]
    return cmd


def run_arm(job: dict) -> dict:
    env = {**os.environ, **ARM_ACCOUNT_ENV, "PATH": f"{job['stub']}:{os.environ['PATH']}", "FLAREPLAN_HOME": job["home"]}
    out = {"task": job["task"], "arm": job["arm"], "sandbox": job["sandbox"]}
    try:
        r = subprocess.run(job["cmd"], cwd=job["sandbox"], env=env, capture_output=True, text=True, timeout=ARM_TIMEOUT_S,
                           stdin=subprocess.DEVNULL)
        Path(job["raw"]).write_text(r.stdout)
        Path(job["raw"] + ".stderr").write_text(r.stderr)
        d = json.loads(r.stdout)
        out.update(ok=not d.get("is_error") and isinstance(d.get("structured_output"), dict), answer=d.get("structured_output"),
                   session_id=d.get("session_id"), duration_ms=d.get("duration_ms"), cost_usd=d.get("total_cost_usd"),
                   usage=d.get("usage"), models=sorted((d.get("modelUsage") or {}).keys()), turns=d.get("num_turns"),
                   stop=d.get("terminal_reason") or d.get("subtype"))
    except subprocess.TimeoutExpired:
        out.update(ok=False, error="timeout")
    except Exception as e:  # noqa: BLE001 - one failed run must not stop the others
        out.update(ok=False, error=f"{type(e).__name__}: {e}"[:300])
    return out


def transcript_inputs(session_id: str) -> tuple:
    """Every tool_use input of the session and its subagents, as JSON strings, and the files they came from."""
    files = glob.glob(os.path.expanduser(f"~/.claude/projects/*/{session_id}.jsonl"))
    files += glob.glob(os.path.expanduser(f"~/.claude/projects/*/{session_id}/subagents/*.jsonl"))
    inputs = []
    for f in files:
        for line in Path(f).read_text(errors="replace").splitlines():
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            content = (e.get("message") or {}).get("content")
            if isinstance(content, list):
                for c in content:
                    if isinstance(c, dict) and c.get("type") == "tool_use":
                        inputs.append(json.dumps({"tool": c.get("name"), "input": c.get("input")}, ensure_ascii=False))
    return inputs, files


def audit(result: dict, forbidden: list) -> dict:
    if not result.get("session_id"):
        return {"transcripts": 0, "hits": ["no session id"], "outside_paths": []}
    inputs, files = transcript_inputs(result["session_id"])
    hits = sorted({f"{needle}" for needle in forbidden for i in inputs if needle in i})
    # Nothing to read (another config directory, or the session was not saved) is not a clean audit: the run stays invalid.
    if not files:
        hits.append("no transcript found")
    flareplan_calls = sum("flareplan" in i.lower() for i in inputs)
    sandbox = result["sandbox"]
    paths = sorted({p for i in inputs for p in re.findall(r"(/(?:Users|private|tmp|var|opt|etc)/[^\s\"'`]+)", i) if not p.startswith(sandbox)})
    return {"transcripts": len(files), "tool_calls": len(inputs), "flareplan_calls": flareplan_calls, "hits": hits, "outside_paths": paths[:40]}


def normalize(answer: dict) -> str:
    lines = ["Status: " + ("answered (the evidence was enough to decide)" if answer.get("status") == "answered" else "cannot decide from the evidence given"),
             "", "Conclusion:", answer.get("conclusion", ""), "", "Findings:"]
    for n, f in enumerate(answer.get("findings") or [], 1):
        lines += [f"{n}. ({f.get('severity')}) {f.get('claim')}", f"   Evidence: {f.get('evidence')}"]
    lines += ["", "Unverified:"] + [f"- {u}" for u in answer.get("unverified") or []]
    text = "\n".join(lines)
    for pattern, repl in REF_PATTERNS:
        text = pattern.sub(repl, text)
    return text


def grading_text(heldout: Path) -> str:
    """The README's Grading paragraphs (not its case table)."""
    out, inside = [], False
    for line in (heldout / "README.md").read_text().splitlines():
        if line.startswith("## "):
            inside = line.strip() == "## Grading"
            continue
        if inside and not line.startswith("|"):
            out.append(line)
    return "\n".join(out).strip()


def run_judge(job: dict) -> dict:
    out = {k: job[k] for k in ("task", "judge", "order")}
    Path(job["dir"]).mkdir(parents=True, exist_ok=True)
    try:
        if job["judge"] == "opus":
            cmd = ["claude", "-p", "--model", "opus", "--output-format", "json", "--json-schema", (HERE / "judge.schema.json").read_text(),
                   "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--permission-mode", "default",
                   "--disallowedTools", "Bash,Read,Write,Edit,Glob,Grep,WebFetch,WebSearch,Skill,Agent,Workflow"]
            r = subprocess.run(cmd, cwd=job["dir"], input=job["prompt"], capture_output=True, text=True, timeout=JUDGE_TIMEOUT_S)
            Path(job["raw"]).write_text(r.stdout)
            d = json.loads(r.stdout)
            out.update(items=(d.get("structured_output") or {}).get("items"), models=sorted((d.get("modelUsage") or {}).keys()),
                       duration_ms=d.get("duration_ms"), cost_usd=d.get("total_cost_usd"))
        else:
            last = Path(job["dir"]) / "last.json"
            cmd = ["codex", "exec", "--ignore-user-config", "-s", "read-only", "--skip-git-repo-check", "-C", job["dir"],
                   "--output-schema", str(HERE / "judge.schema.json"), "-o", str(last), "-"]
            r = subprocess.run(cmd, input=job["prompt"], capture_output=True, text=True, timeout=JUDGE_TIMEOUT_S)
            Path(job["raw"]).write_text(r.stdout + "\n--- stderr ---\n" + r.stderr)
            m = re.search(r"^model:\s*(\S+)", r.stderr, re.MULTILINE)
            out.update(items=json.loads(last.read_text()).get("items"), models=[m.group(1)] if m else ["codex (model not printed)"])
        out["ok"] = isinstance(out.get("items"), list)
    except Exception as e:  # noqa: BLE001 - recorded per judge run
        out.update(ok=False, error=f"{type(e).__name__}: {e}"[:300])
    return out


def key_items(key_text: str) -> dict:
    """How many items the answer key lists under must_find and must_not_claim (stdlib only, so no YAML parser: a list is
    the lines starting with "- " at the first item's indent, up to the next key at the left margin)."""
    counts = {}
    for name in ("must_find", "must_not_claim"):
        block, inside = [], False
        for line in key_text.splitlines():
            if re.match(rf"^{name}\s*:", line):
                inside = True
                continue
            if inside and line.strip() and not line.startswith((" ", "-", "#")):
                break
            if inside:
                block.append(line)
        indent = next((len(l) - len(l.lstrip()) for l in block if l.lstrip().startswith("- ")), None)
        counts[name] = 0 if indent is None else sum(1 for l in block if l.lstrip().startswith("- ") and len(l) - len(l.lstrip()) == indent)
    return counts


def aggregate(task: str, judged: list, expected: dict) -> dict:
    """Per item and arm: yes with 3 or 4 of 4 scorings, no with 0 or 1, split with 2 (protocol §Aggregation).
    `expected` is key_items of the answer key: every run must list exactly those items, or the task is an error."""
    runs = [j for j in judged if j["task"] == task and j.get("ok")]
    shapes = {(j["judge"], j["order"]): sorted((i["list"], i["index"]) for i in j["items"]) for j in runs}
    want = sorted((name, n) for name, c in expected.items() for n in range(c)) if isinstance(expected, dict) else []
    if len(runs) != 4 or not want or any(s != want for s in shapes.values()):
        return {"task": task, "error": "judge runs missing, listing the key differently, or not covering the answer key", "shapes": {f"{k[0]}/{k[1]}": len(v) for k, v in shapes.items()}, "expected_items": len(want)}
    votes = {}
    for j in runs:
        first, second = ("B", "C") if j["order"] == "BC" else ("C", "B")
        for i in j["items"]:
            v = votes.setdefault((i["list"], i["index"]), {"item": i["item"], "B": 0, "C": 0})
            v[first] += bool(i["answer_1"])
            v[second] += bool(i["answer_2"])
    items = []
    for (lst, idx), v in sorted(votes.items()):
        verdict = lambda n: "yes" if n >= 3 else ("no" if n <= 1 else "split")  # noqa: E731
        items.append({"list": lst, "index": idx, "item": v["item"], "B": verdict(v["B"]), "C": verdict(v["C"]), "votes": {"B": v["B"], "C": v["C"]}})
    find = [i for i in items if i["list"] == "must_find"]
    claim = [i for i in items if i["list"] == "must_not_claim"]
    adv = {x: any(i[x] == "yes" and i[y] == "no" for i in find) for x, y in (("B", "C"), ("C", "B"))}
    false = {x: sum(i[x] == "yes" for i in claim) for x in ("B", "C")}
    better = {x: adv[x] or false[x] < false[y] for x, y in (("B", "C"), ("C", "B"))}
    outcome = "mixed" if better["B"] and better["C"] else ("C" if better["C"] else ("B" if better["B"] else "tie"))
    return {"task": task, "items": items, "found": {x: sum(i[x] == "yes" for i in find) for x in ("B", "C")}, "must_find": len(find),
            "false_claims": false, "must_not_claim": len(claim), "splits": sum(i["B"] == "split" or i["C"] == "split" for i in items), "outcome": outcome}


def reference_files(frozen: Path) -> dict:
    return {
        "facts.json": frozen / "docs/research/2026-12-06-source-facts.json",
        "review-checklist.md": HERE / "reference/review-checklist.md",
        "adr-template.md": HERE / "reference/adr-template.md",
    }


def file_hash(path: Path):
    try:
        return [path.stat().st_mode, sha256_bytes(path.read_bytes())]
    except FileNotFoundError:
        return None


def dependency_names(package: Path) -> set:
    try:
        manifest = json.loads((package / "package.json").read_bytes())
    except (FileNotFoundError, UnicodeDecodeError, json.JSONDecodeError):
        return set()
    if not isinstance(manifest, dict):
        return set()
    names = set()
    for field in ("dependencies", "optionalDependencies", "peerDependencies"):
        entries = manifest.get(field)
        if isinstance(entries, dict):
            names.update(name for name in entries if re.fullmatch(r"(?:@[\w.-]+/)?[\w-][\w.-]*", name))
    return names


def package_files(package: Path) -> dict:
    def walk(directory: Path, ancestors: set):
        for path in directory.iterdir():
            if path.name == "node_modules":
                continue
            if path.is_dir():
                target = path.resolve()
                if target not in ancestors:
                    yield from walk(path, ancestors | {target})
            elif path.is_file():
                yield str(path.relative_to(package)), file_hash(path)

    return dict(walk(package, {package}))


def installed_runtime_inputs(frozen: Path, entry: Path) -> dict:
    packages = {}

    def resolve_from(directory: Path, names: set) -> dict:
        resolved = {}
        for name in sorted(names):
            # Follow pnpm's links before looking up that package's own imports. The binding .node
            # files are part of the optional packages and are hashed just like JavaScript files.
            candidates = (p / "node_modules" / name for p in (directory, *directory.parents) if p.name != "node_modules")
            target = next((p.resolve() for p in candidates if p.is_dir()), None)
            if target is None:
                resolved[name] = None
                continue
            key = os.path.relpath(target, frozen)
            resolved[name] = key
            if key not in packages:
                packages[key] = {"files": package_files(target)}
                packages[key]["imports"] = resolve_from(target, dependency_names(target))
        return resolved

    return {"entry": resolve_from(entry.resolve(), dependency_names(frozen)), "packages": packages}


def worktree_inputs(frozen: Path) -> dict:
    # The launcher prefers the TypeScript source. The packaged CLI uses dist when src is absent.
    entry = "src" if (frozen / "src/cli.ts").is_file() else "dist"
    inputs = [frozen / name for name in ("plugin", "catalog", entry)]
    files = [*(p for tree in inputs for p in tree.rglob("*") if p.is_file()),
             frozen / "package.json", frozen / "pnpm-lock.yaml"]
    return {
        "files": {str(p.relative_to(frozen)): file_hash(p) for p in files},
        "dependencies": installed_runtime_inputs(frozen, frozen / entry),
    }


def _hash_manifest(value) -> str:
    return sha256_bytes(json.dumps(value, sort_keys=True).encode())


def shared_conditions(frozen: Path, include_worktree: bool = True) -> dict:
    """Fingerprint inputs shared across all tasks in a stage (checkout, reference files, solver config)."""
    head = subprocess.run(["git", "-C", str(frozen), "rev-parse", "HEAD^{tree}"], capture_output=True, text=True).stdout.strip()
    return {
        "tree": head,
        "worktree": _hash_manifest(worktree_inputs(frozen)) if include_worktree else None,
        "reference": _hash_manifest({name: file_hash(p) for name, p in reference_files(frozen).items()}),
        "solver_config": _hash_manifest({
            "options": arm_options(),
            "timeout_seconds": ARM_TIMEOUT_S,
            "account_env": ARM_ACCOUNT_ENV,
            "cf_stub": STUB_CF,
            "config_files": {name: file_hash(HERE / name) for name in ("answer.schema.json", "mcp-docs.json")},
        }),
    }


def conditions(frozen: Path, heldout: Path, task: str, arm: str, prompt: str, shared: dict | None = None) -> dict:
    """Fingerprint the worktree the plugin uses and the inputs staged for this arm."""
    base = shared if shared is not None else shared_conditions(frozen, include_worktree=(arm == "C"))
    worktree = base["worktree"] if arm == "C" else None
    if arm == "C" and worktree is None:
        worktree = _hash_manifest(worktree_inputs(frozen))
    return {
        "tree": base["tree"],
        "worktree": worktree,
        "reference": base["reference"],
        "fixtures": _hash_manifest(file_hashes(heldout / "tasks" / task)),
        "prompt": sha256_bytes(prompt.encode()),
        "solver_config": base["solver_config"],
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--set", choices=SETS, required=True)
    ap.add_argument("--heldout", type=Path, required=True)
    ap.add_argument("--frozen", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--results", type=Path, required=True)
    ap.add_argument("--stage", choices=["all", "arms", "judge"], default="all")
    ap.add_argument("--only", default="", help="comma-separated task:arm pairs to (re)run in the arms stage")
    a = ap.parse_args()
    # The solvers run in their sandboxes, so a relative path in the prompt or --plugin-dir would not resolve there.
    a.frozen, a.heldout = a.frozen.resolve(), a.heldout.resolve()
    tasks = SETS[a.set]
    out = a.out.resolve()
    results_dir = a.results.resolve()
    if results_dir == out or out in results_dir.parents:
        raise SystemExit("--results must not be inside --out")
    out.mkdir(parents=True, exist_ok=True)
    results_dir.mkdir(parents=True, exist_ok=True)
    state_file = results_dir / "arms.json"
    arms = json.loads(state_file.read_text()) if state_file.exists() else {}

    if a.stage in ("all", "arms"):
        real_cf = shutil.which("cf")  # looked up before the stub is put first on the solvers' PATH
        stub = out / "stub"
        stub.mkdir(exist_ok=True)
        (stub / "cf").write_text(STUB_CF)
        (stub / "cf").chmod(0o755)
        roots = {"B": out / f"w{secrets.token_hex(4)}", "C": out / f"w{secrets.token_hex(4)}"}
        launcher = a.frozen / "plugin" / "scripts" / "flareplan"
        prompt_b = (HERE / "prompt-b.md").read_text()
        prompts = {"B": prompt_b, "C": prompt_b + (HERE / "prompt-c-extra.md").read_text().replace("{LAUNCHER}", str(launcher))}
        only = {tuple(x.split(":")) for x in a.only.split(",") if x}
        jobs = []
        started = {}
        pre_shared = shared_conditions(a.frozen, include_worktree=any((not only or (t, "C") in only) for t in tasks))
        for task in tasks:
            for arm in ("B", "C"):
                if only and (task, arm) not in only:
                    continue
                started[task, arm] = conditions(a.frozen, a.heldout, task, arm, prompts[arm], shared=pre_shared)
                sandbox = roots[arm] / task
                copy_task(a.heldout / "tasks" / task, sandbox)
                ref = sandbox / "reference"
                ref.mkdir()
                for name, file in reference_files(a.frozen).items():
                    shutil.copy2(file, ref / name)
                home = out / f"h{secrets.token_hex(4)}"
                home.mkdir(mode=0o700)
                jobs.append({"task": task, "arm": arm, "sandbox": str(sandbox), "home": str(home), "stub": str(stub),
                             "raw": str(results_dir / f"arm-{task}-{arm}.json"), "cmd": arm_command(arm, prompts[arm], a.frozen)})
        with futures.ThreadPoolExecutor(max_workers=6) as pool:
            done = list(pool.map(run_arm, jobs))
        common = ["flareplan-heldout", "answer_key", str(REPO), str(results_dir)] + ([real_cf] if real_cf else [])
        post_shared = shared_conditions(a.frozen, include_worktree=any(r["arm"] == "C" for r in done))
        for r in done:
            own = str(roots[r["arm"]])
            # Every other sandbox root under --out, earlier runs' included.
            others = [str(p) for p in out.glob("w*") if str(p) != own]
            forbidden = common + others + ([str(a.frozen)] if r["arm"] == "B" else [])
            task, arm = r["task"], r["arm"]
            r["conditions"] = started[task, arm]
            if r["conditions"] != conditions(a.frozen, a.heldout, task, arm, prompts[arm], shared=post_shared):
                raise SystemExit(f"solver inputs changed during the run: {task}:{arm}")
            r["audit"] = audit(r, forbidden)
            r["valid"] = bool(r.get("ok")) and not r["audit"]["hits"]
            arms[f"{r['task']}:{r['arm']}"] = r
        state_file.write_text(json.dumps(arms, indent=1, ensure_ascii=False))
        manifest = {
            "set": a.set, "date_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
            "arm_model_alias": ARM_MODEL, "claude": tool_version(["claude", "--version"]), "codex": tool_version(["codex", "--version"]),
            "cf": tool_version([shutil.which("cf") or "cf", "--version"]),
            "flareplan": {k: subprocess.run(["git", "-C", str(a.frozen), "rev-parse", ref], capture_output=True, text=True).stdout.strip()
                          for k, ref in (("commit", "HEAD"), ("tree", "HEAD^{tree}"), ("src", "HEAD:src"), ("plugin", "HEAD:plugin"))},
            "prompt_sha256": {"B": sha256_bytes(prompt_b.encode()), "C_extra_template": sha256_bytes((HERE / "prompt-c-extra.md").read_bytes()),
                              "judge_template": sha256_bytes((HERE / "judge-prompt.md").read_bytes())},
            "schema_sha256": {f: sha256_bytes((HERE / f).read_bytes()) for f in ("answer.schema.json", "judge.schema.json")},
            "fixtures_sha256": {t: sha256_bytes(json.dumps(file_hashes(a.heldout / "tasks" / t)).encode()) for t in tasks},
        }
        (results_dir / f"manifest-{a.set}.json").write_text(json.dumps(manifest, indent=1))

    if a.stage in ("all", "judge"):
        bad = [k for k in (f"{t}:{x}" for t in tasks for x in ("B", "C")) if not arms.get(k, {}).get("valid")]
        if bad:
            raise SystemExit(f"not judging: runs missing or invalid: {', '.join(bad)}")
        # --only keeps earlier answers. Compare only runs with matching solver inputs.
        prompt_b = (HERE / "prompt-b.md").read_text()
        launcher = a.frozen / "plugin" / "scripts" / "flareplan"
        now_prompts = {"B": prompt_b, "C": prompt_b + (HERE / "prompt-c-extra.md").read_text().replace("{LAUNCHER}", str(launcher))}
        judge_shared = shared_conditions(a.frozen, include_worktree=True)
        stale = [f"{t}:{x}" for t in tasks for x in ("B", "C") if arms[f"{t}:{x}"].get("conditions") != conditions(a.frozen, a.heldout, t, x, now_prompts[x], shared=judge_shared)]
        if stale:
            raise SystemExit(f"not judging: runs made under other conditions (checkout, runtime dependencies, reference files, task files, prompt or solver configuration): {', '.join(stale)}")
        grading = grading_text(a.heldout)
        template = (HERE / "judge-prompt.md").read_text()
        jobs, answerable, key_counts = [], {}, {}
        for task in tasks:
            normal = {x: normalize(arms[f"{task}:{x}"]["answer"]) for x in ("B", "C")}
            for x in ("B", "C"):
                (results_dir / f"answer-{task}-{x}.md").write_text(normal[x])
            task_text = (a.heldout / "tasks" / task / "task.md").read_text()
            key_text = (a.heldout / "tasks" / task / "answer_key.yaml").read_text()
            key_counts[task] = key_items(key_text)
            m = re.search(r"^answerable:\s*(\w+)", key_text, re.MULTILINE)
            answerable[task] = None if m is None else m.group(1).lower() == "true"
            for order in ("BC", "CB"):
                first, second = order[0], order[1]
                prompt = (template.replace("{GRADING}", grading).replace("{TASK}", task_text).replace("{KEY}", key_text)
                          .replace("{ANSWER_1}", normal[first]).replace("{ANSWER_2}", normal[second]))
                for judge in ("opus", "codex"):
                    jobs.append({"task": task, "judge": judge, "order": order, "prompt": prompt, "dir": str(out / f"j{secrets.token_hex(4)}"),
                                 "raw": str(results_dir / f"judge-{task}-{judge}-{order}.raw")})
        with futures.ThreadPoolExecutor(max_workers=6) as pool:
            judged = list(pool.map(run_judge, jobs))
        (results_dir / "judged.json").write_text(json.dumps(judged, indent=1, ensure_ascii=False))
        scores = [aggregate(t, judged, key_counts[t]) for t in tasks]
        for sc in scores:
            t = sc["task"]
            sc["answerable"] = answerable[t]
            sc["status"] = {x: arms[f"{t}:{x}"]["answer"].get("status") for x in ("B", "C")}
            # Spec §15.3: "cannot decide" on an answerable task counts as not completed.
            sc["incomplete"] = {x: answerable[t] is True and sc["status"][x] == "cannot_decide" for x in ("B", "C")}
        (results_dir / "scores.json").write_text(json.dumps(scores, indent=1, ensure_ascii=False))
    print(json.dumps({"out": str(out), "stage": a.stage, "set": a.set}))


if __name__ == "__main__":
    sys.exit(main())
