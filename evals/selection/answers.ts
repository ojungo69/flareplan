import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as z from "zod";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { loadEveryday, tally } from "./discovery.ts";

const names = z.array(z.string());
const Session = z.object({
  model: z.string(), with: z.string(), run: z.int(), cost_usd: z.number(),
  answers: z.record(z.string(), z.object({ use: names, add: names, mentions_beta: z.boolean(), tools: names })),
});

// As of the sessions, December 23, 2026: launched or given its present name that year, and in beta for the job at hand.
const recent = new Set(["agent-memory", "artifacts", "basin-catalog", "basin-pipelines", "basin-sql", "dynamic-workers", "flagship", "k2", "sandbox", "web-search"]);
const beta = new Set(["agent-memory", "email-service", "k2", "sandbox", "web-search"]);
const reviewed = new Set(loadCatalog().products.map(p => p.id));

const { cases } = loadEveryday();
const sessions = z.array(Session).parse(JSON.parse(readFileSync(new URL("everyday-answers.json", import.meta.url), "utf8")));
const groups = Map.groupBy(sessions, s => s.model + ", " + s.with);
const share = (hits: boolean[]) => hits.filter(Boolean).length + "/" + hits.length;

console.table(Object.fromEntries([...groups].map(([name, runs]) => {
  assert.equal(new Set(runs.map(r => r.run)).size, runs.length, name + " has a run recorded twice");
  const rows = runs.flatMap(run => cases.map(c => {
    const answer = run.answers[c.id];
    assert(answer, `${name}, run ${run.run} has no answer for ${c.id}`);
    const needs = c.required.flat();
    return { needs, complete: tally(c.required, [], [[...answer.use, ...answer.add]]).design,
      // A name outside the reviewed products, such as DNS, is a setting around the job.
      other: answer.add.some(id => reviewed.has(id) && id !== "workers" && !needs.includes(id) && !c.existing.includes(id)), ...answer };
  }));
  return [name, {
    "every needed service": share(rows.map(r => r.complete)),
    "needs a recent one": share(rows.filter(r => r.needs.some(id => recent.has(id))).map(r => r.complete)),
    "mentions a beta where one is expected": share(rows.filter(r => r.needs.some(id => beta.has(id))).map(r => r.mentions_beta)),
    "adds a product we did not expect": share(rows.map(r => r.other)),
    "called FlarePlan": share(rows.map(r => r.tools.some(t => t.startsWith("flareplan_")))),
    "used the web": share(rows.map(r => r.tools.some(t => t.startsWith("Web")))),
    "USD per 24 requests": Number((runs.reduce((n, r) => n + r.cost_usd, 0) / runs.length).toFixed(2)),
  }];
})));
