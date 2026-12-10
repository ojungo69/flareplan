// Audit: a partial listing never means absent (AGENTS.md honesty rules). Vars the config reader leaves unread (a
// computed part, or a name or value that holds a home path; decision 21) may hold a secret that
// config.plaintext-secret never sees, so with nothing else open `check` must not report complete.
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { replayExec } from "../../src/collect/account/fixture.ts";
import { main } from "../../src/cli.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

const FX = (p: string) => fileURLToPath(new URL(`../../fixtures/${p}`, import.meta.url));
const NOW = "2026-12-06T10:05:00.000Z";

let base: string;
let repo: string;
const saved = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-audit-vars-")));
  process.env.FLAREPLAN_HOME = join(base, "home");
  repo = join(base, "repo");
  await cp(FX("workers/booking-kv"), repo, { recursive: true });
  // Nothing else open: no requirement, no binding, and code that reads nothing off the env.
  await rm(join(repo, ".flareplan/inputs"), { recursive: true, force: true });
  await writeFile(join(repo, "src/index.ts"), "export default { fetch() { return new Response('ok'); } };\n");
  await rm(join(repo, "src/booking.ts"), { force: true });
});
afterEach(async () => {
  if (saved === undefined) delete process.env.FLAREPLAN_HOME;
  else process.env.FLAREPLAN_HOME = saved;
  await rm(base, { recursive: true, force: true });
});

async function run(argv: string[]) {
  let out = "";
  const exit = await main(argv, {
    cwd: repo,
    now: NOW,
    exec: replayExec(FX("account/basic")),
    fetcher: async () => {
      throw new Error("offline");
    },
    stdout: (s) => (out += s),
  });
  return { exit, env: Envelope.parse(JSON.parse(out)), raw: out };
}

const TOP = { name: "booking-api", main: "src/index.ts", compatibility_date: "2026-11-01", account_id: "00000000000000000000000000000001" };

async function check(config: { file: "wrangler.jsonc" | "cloudflare.config.ts"; text: string }) {
  if (config.file === "cloudflare.config.ts") {
    await rm(join(repo, "wrangler.jsonc"));
    const settings = join(repo, ".flareplan/flareplan.yaml");
    await writeFile(settings, (await readFile(settings, "utf8")).replace("config: wrangler.jsonc", "config: cloudflare.config.ts"));
  }
  await writeFile(join(repo, config.file), config.text);
  expect((await run(["inspect", "--account", "--json"])).exit).toBe(0);
  const res = await run(["check", "--json"]);
  const unread = res.env.results
    .filter((r): r is CheckResult => typeof r === "object" && r !== null && "rule" in r)
    .filter((r) => r.rule === "config.plaintext-secret" && r.subject === "default.vars");
  return { ...res, unread };
}

it("control: literal vars leave nothing open, so check is complete and asks nothing about them", async () => {
  const { exit, env, unread } = await check({ file: "wrangler.jsonc", text: JSON.stringify({ ...TOP, vars: { MODE: "on" } }) });
  expect(unread).toEqual([]);
  expect(env.actions).toEqual([]);
  expect(env.state).toBe("complete");
  expect(exit).toBe(0);
});

it("a var whose name holds a home path is not read, so check is not complete", async () => {
  const { exit, env, raw, unread } = await check({ file: "wrangler.jsonc", text: JSON.stringify({ ...TOP, vars: { MODE: "on", "/Users/x/SECRET": "s3cr3t-value-0001" } }) });
  expect(raw).not.toContain("/Users/x");
  expect(unread).toEqual([expect.objectContaining({ status: "unknown", actions: [expect.objectContaining({ actor: "user" })] })]);
  expect(unread[0]!.actions[0]!.done_when).toContain("literal names and values that hold no home-directory path");
  expect(env.state).not.toBe("complete");
  expect(exit).toBe(4);
});

it("a computed var in a cloudflare.config.ts gives the same result", async () => {
  const text = `export default { name: "booking-api", main: "src/index.ts", compatibility_date: "2026-11-01", account_id: "00000000000000000000000000000001", vars: { MODE: String(1) } };\n`;
  const { exit, env, unread } = await check({ file: "cloudflare.config.ts", text });
  expect(unread).toEqual([expect.objectContaining({ status: "unknown", actions: [expect.objectContaining({ actor: "user" })] })]);
  expect(unread[0]!.actions[0]!.done_when).toContain("written as literal names and values");
  expect(unread[0]!.actions[0]!.done_when).not.toContain("home");
  expect(env.state).not.toBe("complete");
  expect(exit).toBe(4);
});
