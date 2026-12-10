// Audit: an `unknown` must carry an Action whose done_when can become true (AGENTS.md, honesty rules).
// evidence.integrity once treated a cited fact that a person set aside (`facts resolve`) like any fact that is not
// current, and asked for `sources sync` until "<fact> is current". FlarePlan keeps a set-aside fact stale for good
// (src/collect/sources/facts.ts markConflicts and resolveConflict), so the sync could never make that true. The Action
// now asks to cite the kept fact through review --rebase; this follows that step and checks that it settles the result.
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { addFact, listFacts, resolveConflict, syncFacts } from "../../src/collect/sources/facts.ts";
import { fixtureFetcher } from "../../src/collect/sources/fetcher.ts";
import { type Ledger, openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { Decision } from "../../src/core/schema/records.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { codeUsing, model, seed } from "../rules/deterministic-model.ts";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");
const LIMITS_URL = "https://developers.cloudflare.com/workers/platform/limits/";
const SKILL_URL = "https://raw.githubusercontent.com/cloudflare/skills/000000000000000000000000000000000000a001/skills/cloudflare/SKILL.md";
const pages = fixtureFetcher({
  [LIMITS_URL]: read("fixtures/docs/raw/pricing-limits--workers-limits.md"),
  [SKILL_URL]: "# Cloudflare\n\n## Limits\n\n- Workers Free plan: 10,000 requests per day\n",
});
const T0 = "2026-12-06T12:00:00.000Z";
const T1 = "2026-12-06T12:01:00.000Z";
const T2 = "2026-12-06T12:02:00.000Z";
const T3 = "2026-12-06T12:03:00.000Z";

let base: string;
let ledger: Ledger;
const savedHome = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-audit-aside-")));
  process.env.FLAREPLAN_HOME = join(base, "home");
  await mkdir(join(base, "repo"));
  ledger = await openLedger(await resolveStateRoot({ repo: join(base, "repo") }));
});

afterEach(async () => {
  process.env.FLAREPLAN_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

const baseDecision = Decision.parse(JSON.parse(read("fixtures/schema/Decision.json")));
const citing = (factId: string): Decision => ({
  ...baseDecision,
  candidates: [{ ...baseDecision.candidates[0]!, claims: [{ ...baseDecision.candidates[0]!.claims[0]!, evidence: [{ fact: factId }] }] }],
  judgments: [],
});

async function evaluate(factId: string) {
  const facts = new Map(seed);
  for (const f of await listFacts(ledger)) facts.set(f.id, f);
  return evidenceIntegrity.evaluate(model({ code: codeUsing([]), facts, decisions: [citing(factId)] }))[0]!;
}

it("an unknown about a set-aside fact carries an Action that its own step can complete", async () => {
  // Dev case 09: an outdated skill page (10,000) against the docs (100,000); a person keeps the docs.
  const old = await addFact(ledger, pages, { url: SKILL_URL, key: "workers-free-daily-requests", quote: "Workers Free plan: 10,000 requests per day", claim: "10,000 per day." }, T0);
  const kept = await addFact(ledger, pages, { url: LIMITS_URL, key: "workers-free-daily-requests", quote: "Accounts on the Workers Free plan have a daily request limit of 100,000 requests", claim: "100,000 per day." }, T1);
  await resolveConflict(ledger, kept.id, "The docs are authoritative.", T2);

  const before = await evaluate(old.id);
  // Control: a decision resting on a set-aside fact is not a pass.
  expect(before.status).toBe("unknown");
  // Its Action asks to cite the kept fact through review --rebase, and not for a sync, which cannot help.
  expect(before.actions.map((a) => [a.why.template, a.do.argv.includes("review") && a.do.argv.includes("--rebase")])).toEqual([["fact_set_aside", true]]);
  expect(before.actions.filter((a) => a.do.argv.join(" ") === "flareplan sources sync")).toEqual([]);

  // Why a sync cannot help: with every page reachable and unchanged, the fact stays set aside and stale by design.
  await syncFacts(ledger, pages, T3);
  const fact = (await listFacts(ledger)).find((f) => f.id === old.id)!;
  expect([fact.freshness, Boolean(fact.set_aside)]).toEqual(["stale", true]);

  // Do what the Action says: the claim cites the kept fact. Checked again, the decision passes and nothing is asked.
  const after = await evaluate(kept.id);
  expect([after.status, after.actions]).toEqual(["pass", []]);
});
