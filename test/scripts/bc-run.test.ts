import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const RUN = fileURLToPath(new URL("../../evals/bc/run.py", import.meta.url));

/** Calls a function of evals/bc/run.py (stdlib only, run with -I as the script itself is) and returns its JSON result. */
function py(expr: string, data: unknown = null, env: Record<string, string> = {}): unknown {
  const code = `import importlib.util, json, sys\nspec = importlib.util.spec_from_file_location("bc_run", sys.argv[1])\nm = importlib.util.module_from_spec(spec)\nD = json.loads(sys.argv[2])\nspec.loader.exec_module(m)\nprint(json.dumps(${expr}))`;
  const r = spawnSync("python3", ["-I", "-c", code, RUN, JSON.stringify(data)], { encoding: "utf8", env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fp-bc-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const KEY = `answerable: true
must_find:
  - first
  - second: folded text
    that goes on
  - third
must_not_claim:
- one claim
alternatives:
  - not scored
`;

describe("evals/bc/run.py", () => {
  it("counts the items of the answer key's two lists", () => {
    expect(py("m.key_items(D)", KEY)).toEqual({ must_find: 3, must_not_claim: 1 });
  });

  it("does not aggregate judge runs that agree with each other but leave out the answer key's items", () => {
    const run = (judge: string, order: string, items: unknown[]) => ({ task: "p1", judge, order, ok: true, items });
    const item = (list: string, index: number) => ({ list, index, item: "x", answer_1: true, answer_2: false });
    const empty = [run("opus", "BC", []), run("opus", "CB", []), run("codex", "BC", []), run("codex", "CB", [])];
    expect(py('m.aggregate("p1", D, {"must_find": 1, "must_not_claim": 0})', empty)).toMatchObject({ error: expect.stringContaining("answer key") });
    const full = [run("opus", "BC", [item("must_find", 0)]), run("opus", "CB", [item("must_find", 0)]), run("codex", "BC", [item("must_find", 0)]), run("codex", "CB", [item("must_find", 0)])];
    expect(py('m.aggregate("p1", D, {"must_find": 1, "must_not_claim": 0})', full)).toMatchObject({ must_find: 1, items: [expect.objectContaining({ list: "must_find", index: 0 })] });
    // A key that could not be read is not a license to accept any list.
    expect(py('m.aggregate("p1", D, None)', full)).toMatchObject({ error: expect.any(String) });
  });

  it("marks a run whose transcript cannot be found as unaudited, not clean", () => {
    const out = py('m.audit({"session_id": "no-such-session", "sandbox": "/s"}, ["x"])', null, { HOME: dir }) as { transcripts: number; hits: string[] };
    expect(out.transcripts).toBe(0);
    expect(out.hits).toContain("no transcript found");
  });

  it("fingerprints the source, plugin, and facts from the checkout the solver uses", async () => {
    const frozen = join(dir, "frozen");
    const heldout = join(dir, "heldout");
    const files = ["src/cli.ts", "plugin/scripts/flareplan", "docs/research/2026-12-06-source-facts.json"];
    for (const f of files) {
      const file = join(frozen, f);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "first");
    }
    const conditions = () => py('m.conditions(m.Path(D[0]), m.Path(D[1]), "p1", "C", "prompt")', [frozen, heldout]);
    for (const f of files) {
      const before = conditions();
      await writeFile(join(frozen, f), "second");
      expect(conditions()).not.toEqual(before);
    }
  });

  it("fingerprints both reference documents staged for each arm", async () => {
    const ref = join(dir, "reference");
    await mkdir(ref);
    const files = ["review-checklist.md", "adr-template.md"];
    for (const f of files) await writeFile(join(ref, f), "first");
    const conditions = () => py('setattr(m, "HERE", m.Path(D)) or m.conditions(m.Path(D), m.Path(D), "p1", "B", "prompt")', dir);
    for (const f of files) {
      const before = conditions();
      await writeFile(join(ref, f), "second");
      expect(conditions()).not.toEqual(before);
    }
  });

  it("refuses to judge arms recorded under other conditions, and resolves a relative --frozen", async () => {
    const heldout = join(dir, "heldout");
    for (const t of ["p1", "p2", "p3"]) await mkdir(join(heldout, "tasks", t), { recursive: true });
    await writeFile(join(heldout, "README.md"), "## Grading\n\nGrade.\n");
    await mkdir(join(dir, "frozen"));
    await mkdir(join(dir, "results"));
    const arms = Object.fromEntries(["p1", "p2", "p3"].flatMap((t) => ["B", "C"].map((x) => [`${t}:${x}`, { valid: true, answer: {} }])));
    await writeFile(join(dir, "results/arms.json"), JSON.stringify(arms));
    const r = spawnSync("python3", ["-I", RUN, "--set", "pilot", "--heldout", "heldout", "--frozen", "frozen", "--out", "out", "--results", "results", "--stage", "judge"], { cwd: dir, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("made under other conditions");
  });
});
