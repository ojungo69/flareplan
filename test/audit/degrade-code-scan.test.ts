// Audit: an incomplete code scan never means absent, and check never reports complete what was not established
// (AGENTS.md honesty rules). When the one file holding the KV read-then-write cannot be read or parsed, kv.atomic-
// requirement returns nothing (src/rules/kv-atomic-requirement.ts:26), so `check` reports state complete, done and
// exit 0 for a requirement it failed a moment earlier. (`next` still lists a requirement_link_unverified action.)
// The rule-level form, for d1.check-then-act and kv.flag-propagation too, is test/audit/linked-code-unexamined.test.ts.
import { chmod, cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { replayExec } from "../../src/collect/account/fixture.ts";
import { main } from "../../src/cli.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";

const FX = (p: string) => fileURLToPath(new URL(`../../fixtures/${p}`, import.meta.url));
const NOW = "2026-12-06T10:05:00.000Z";
const SYNTAX_ERROR = "\nexport const = = ;;{{\n";

let base: string;
let repo: string;
const saved = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-audit-scan-")));
  process.env.FLAREPLAN_HOME = join(base, "home");
  repo = join(base, "repo");
  await cp(FX("workers/booking-kv"), repo, { recursive: true });
});
afterEach(async () => {
  // Assigning undefined would store the string "undefined".
  if (saved === undefined) delete process.env.FLAREPLAN_HOME;
  else process.env.FLAREPLAN_HOME = saved;
  await chmod(join(repo, "src/booking.ts"), 0o644).catch(() => {});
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
  return { exit, env: Envelope.parse(JSON.parse(out)) };
}

const rulesOf = (env: Envelope) => env.results.filter((r): r is CheckResult => typeof r === "object" && r !== null && "rule" in r);
const kvResults = (env: Envelope) => rulesOf(env).filter((r) => r.rule === "kv.atomic-requirement");

/** Moves the plaintext-secret question out of the way so the verdict rests on the code rules alone. */
async function renameSecret() {
  for (const f of ["wrangler.jsonc", "src/index.ts"]) {
    const p = join(repo, f);
    await writeFile(p, (await readFile(p, "utf8")).replaceAll("API_TOKEN", "GREETING").replaceAll("FLAREPLAN_CANARY_TOKEN_0001", "hello"));
  }
}

async function scan(degrade: "syntax" | "unreadable" | null) {
  const p = join(repo, "src/booking.ts");
  if (degrade === "syntax") await writeFile(p, (await readFile(p, "utf8")) + SYNTAX_ERROR);
  if (degrade === "unreadable") await chmod(p, 0);
  const inspect = await run(["inspect", "--account", "--json"]);
  expect(inspect.exit).toBe(0);
  return run(["check", "--json"]);
}

it("control: an intact scan fails the KV read-then-write requirement and does not finish", async () => {
  await renameSecret();
  const { exit, env } = await scan(null);
  expect(kvResults(env).map((r) => r.status)).toEqual(["fail"]);
  expect(env.done).toBe(false);
  expect(exit).not.toBe(0);
});

it.each(["syntax", "unreadable"] as const)(
  "a file the scan could not read (%s) must not turn the KV requirement failure into a finished check",
  async (degrade) => {
    await renameSecret();
    const { exit, env } = await scan(degrade);
    // The scan says it skipped the one file that holds the read-then-write ...
    const gaps = rulesOf(env).flatMap((r) => r.scope.not_examined.map((n) => n.item));
    expect(gaps.some((g) => g.endsWith("src/booking.ts"))).toBe(true);
    // ... so the check may not report done / exit 0, and the requirement must still show as not established.
    expect(env.done, "done while src/booking.ts was never examined").toBe(false);
    expect(exit).not.toBe(0);
    expect(kvResults(env).map((r) => r.status)).toEqual(["unknown"]);
  },
);

it("a syntax error in the file holding the KV read-then-write must not make kv.atomic-requirement disappear", async () => {
  // API_TOKEN is left as is: that unknown keeps the envelope open, so only the missing KV result is at issue here.
  const { env } = await scan("syntax");
  expect(rulesOf(env).some((r) => r.status === "unknown" && r.rule === "config.plaintext-secret")).toBe(true);
  expect(kvResults(env).map((r) => r.status)).toEqual(["unknown"]);
});
