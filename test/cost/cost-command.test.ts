import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { cost } from "../../src/commands/cost.ts";
import { flareplanHome } from "../../src/core/paths.ts";
import { MetricId } from "../../src/core/schema/inputs.ts";

interface Env {
  state: string;
  errors: { code: string; got?: string }[];
  actions: unknown[];
  results: { scenario: string; scope: string; base: Record<string, unknown>[]; notes: string[]; limits_exceeded: unknown[] }[];
}

const run = async (cwd: string, argv: string[]) => {
  const out: string[] = [];
  const exit = await cost([...argv, "--json"], {
    cwd,
    now: "2026-12-06T12:00:00.000Z",
    exec: async () => ({ stdout: "", stderr: "", code: 1, signal: null }),
    fetcher: async () => ({ status: 404, contentType: "text/plain", body: "", finalUrl: "https://x/" }),
    stdout: (s) => out.push(s),
  });
  return { exit, env: JSON.parse(out.join("")) as Env };
};

const usageYaml = (plan: string, req: number) => {
  const s = `{ workers.requests: ${req} }`;
  return `version: 1\nplan: ${plan}\nprovenance: estimated\nscenarios:\n  low: ${s}\n  mid: ${s}\n  high: ${s}\n`;
};

const allUsage = (omittedMid?: string) => {
  const all = Object.fromEntries(MetricId.options.map((metric) => [metric, 0]));
  const mid = Object.fromEntries(Object.entries(all).filter(([metric]) => metric !== omittedMid));
  return JSON.stringify({ version: 1, plan: "paid", provenance: "estimated", scenarios: { low: all, mid, high: all } });
};

async function repo(base: string, name: string, usage: string | null): Promise<string> {
  const dir = join(base, name);
  await mkdir(join(dir, ".flareplan", "inputs"), { recursive: true });
  if (usage) await writeFile(join(dir, ".flareplan", "inputs", "usage.yaml"), usage);
  return dir;
}

async function register(projects: { repo: string; project: string; account_label: string }[]) {
  await mkdir(flareplanHome(), { recursive: true });
  await writeFile(join(flareplanHome(), "registry.json"), JSON.stringify({ version: 1, projects, accounts: [] }));
}

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "fp-cost-"));
});

describe("cost command", () => {
  it("--account sums registered projects of one label only", async () => {
    const a = await repo(base, "a", usageYaml("paid", 6_000_000));
    const b = await repo(base, "b", usageYaml("paid", 6_000_000));
    const c = await repo(base, "c", usageYaml("paid", 99_000_000));
    await register([
      { repo: a, project: "a", account_label: "main" },
      { repo: b, project: "b", account_label: "main" },
      { repo: c, project: "c", account_label: "other" },
    ]);
    const { exit, env } = await run(a, ["--account"]);
    expect(exit).toBe(4); // Projects and unregistered Workers still have unknown usage.
    const mid = env.results.find((r) => r.scenario === "mid");
    expect(mid?.base[0]).toMatchObject({ metric: "workers.requests", usage: 12_000_000, billable: 2_000_000 });
    expect(mid?.notes.join(" ")).toContain("not registered");
  });

  it("without --account, uses this project alone and says so", async () => {
    const a = await repo(base, "a", usageYaml("paid", 6_000_000));
    const { env } = await run(a, []);
    expect(env.results[0]?.scope).toBe("project");
    expect(env.results[0]?.notes.join(" ")).toContain("alone on its account");
  });

  it("a registered project without usage.yaml is not counted as 0: it yields an action and a note", async () => {
    const a = await repo(base, "a", usageYaml("paid", 6_000_000));
    const b = await repo(base, "b", null);
    await register([
      { repo: a, project: "a", account_label: "main" },
      { repo: b, project: "b", account_label: "main" },
    ]);
    const { exit, env } = await run(a, ["--account"]);
    expect(exit).toBe(4);
    expect(env.actions).toContainEqual(expect.objectContaining({
      why: { template: "cost.usage_missing", params: { project_index: 2 } },
    }));
    expect(env.results[0]?.notes.join(" ")).toContain("no usage.yaml");
  });

  it("--account on an unregistered repository is an error, not a guess", async () => {
    const a = await repo(base, "a", usageYaml("paid", 1));
    const { exit, env } = await run(a, ["--account"]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_FOUND", got: "unregistered" });
  });

  it("rejects mixed plans and negative usage", async () => {
    const a = await repo(base, "a", usageYaml("paid", 1));
    const b = await repo(base, "b", usageYaml("free", 1));
    await register([
      { repo: a, project: "a", account_label: "main" },
      { repo: b, project: "b", account_label: "main" },
    ]);
    expect((await run(a, ["--account"])).env.errors[0]?.got).toBe("plans_differ");
    const n = await repo(base, "n", usageYaml("paid", -5));
    expect((await run(n, [])).env.errors[0]?.got).toBe("negative");
  });

  it("Free plan over the daily limit reports limits_exceeded", async () => {
    const a = await repo(base, "a", usageYaml("free", 4_000_000));
    const { env } = await run(a, []);
    expect(env.results[0]?.limits_exceeded).toEqual([{ metric: "workers.requests", period: "day" }]);
  });
});

describe("cost command: what the result states", () => {
  it("reports scenario-specific missing usage even when another project supplies that metric", async () => {
    const a = await repo(base, "a", allUsage());
    const b = await repo(base, "b", allUsage("workers.requests"));
    await writeFile(join(a, ".flareplan", "inputs", "unregistered-usage.yaml"), allUsage());
    await register([
      { repo: a, project: "a", account_label: "main" },
      { repo: b, project: "b", account_label: "main" },
    ]);
    const { exit, env } = await run(a, ["--account"]);
    expect(env.results).toMatchObject([
      { scenario: "low", total_complete: true },
      { scenario: "mid", total_complete: false, uncomputed: [] },
      { scenario: "high", total_complete: true },
    ]);
    expect(exit).toBe(4);
    expect(env.actions).toEqual(expect.arrayContaining([expect.objectContaining({
      why: { template: "cost.usage_metrics_missing", params: { project_index: 2, scenario: "mid", metrics: "workers.requests" } },
    })]));
  });

  it("cannot complete an account total until the usage of unregistered Workers is provided", async () => {
    const a = await repo(base, "a", allUsage());
    await register([{ repo: a, project: "a", account_label: "main" }]);
    const { exit, env } = await run(a, ["--account"]);
    expect(env.results).toMatchObject([{ total_complete: false }, { total_complete: false }, { total_complete: false }]);
    expect(exit).toBe(4);
    expect(env.actions).toContainEqual(expect.objectContaining({
      why: { template: "cost.unregistered_usage_missing", params: {} },
    }));
    await writeFile(join(a, ".flareplan", "inputs", "unregistered-usage.yaml"), allUsage());
    expect((await run(a, ["--account"])).env.results).toMatchObject([{ total_complete: true }, { total_complete: true }, { total_complete: true }]);
  });

  it("labels the total as covering priced metrics only, and a default plan as assumed", async () => {
    const a = await repo(base, "a", usageYaml("paid", 6_000_000));
    const r = (await run(a, [])).env.results[0] as unknown as Record<string, unknown>;
    expect(r).toMatchObject({ total_scope: "priced_metrics_only", total_complete: false, plan_basis: "usage.yaml" });
    const none = await repo(base, "none", null);
    const d = (await run(none, [])).env.results[0] as unknown as Record<string, unknown> & { notes: string[] };
    expect(d).toMatchObject({ plan: "paid", plan_basis: "assumed_paid" });
    expect(d.notes.join(" ")).toContain("plan assumed to be paid");
  });
  it("another registered project whose .flareplan is a symlink out of it is refused, not read", async () => {
    const a = await repo(base, "a", usageYaml("paid", 1));
    const outside = join(base, "outside");
    await mkdir(join(outside, "inputs"), { recursive: true });
    await writeFile(join(outside, "inputs", "usage.yaml"), usageYaml("paid", 5));
    const b = join(base, "b");
    await mkdir(b, { recursive: true });
    await symlink(outside, join(b, ".flareplan"));
    await register([
      { repo: a, project: "a", account_label: "main" },
      { repo: b, project: "b", account_label: "main" },
    ]);
    const { exit, env } = await run(a, ["--account"]);
    expect(exit).not.toBe(0);
    expect(env.errors.length).toBeGreaterThan(0);
  });
});
