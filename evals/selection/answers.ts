import { readFileSync } from "node:fs";
import * as z from "zod";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { loadEveryday, tally } from "./discovery.ts";

const names = z.array(z.string());
const Session = z.object({
  model: z.string(), with: z.string(), run: z.int(), cost_usd: z.number(),
  answers: z.record(z.string(), z.object({ use: names, add: names, mentions_beta: z.boolean(), tools: names })),
});

// Launched, or given their present name, in 2026.
const recent = new Set(["agent-memory", "artifacts", "basin-catalog", "basin-pipelines", "basin-sql", "dynamic-workers", "flagship", "k2", "sandbox", "web-search"]);
const beta = new Set(loadCatalog().products.filter(p => p.status?.value.includes("beta")).map(p => p.id));

const { cases } = loadEveryday();
const sessions = z.array(Session).parse(JSON.parse(readFileSync(new URL("everyday-answers.json", import.meta.url), "utf8")));
const groups = Map.groupBy(sessions, s => s.model + ", " + s.with);
const share = (hits: boolean[]) => hits.filter(Boolean).length + "/" + hits.length;

console.table(Object.fromEntries([...groups].map(([name, runs]) => {
  const rows = runs.flatMap(run => cases.map(c => {
    const answer = run.answers[c.id];
    if (!answer) throw new Error(`${name}, run ${run.run} has no answer for ${c.id}`);
    return { needs: c.required.flat(), complete: tally(c.required, [], [[...answer.use, ...answer.add]]).design, ...answer };
  }));
  return [name, {
    "every needed service": share(rows.map(r => r.complete)),
    "needs a recent one": share(rows.filter(r => r.needs.some(id => recent.has(id))).map(r => r.complete)),
    "says it is in beta": share(rows.filter(r => r.needs.some(id => beta.has(id))).map(r => r.mentions_beta)),
    "called FlarePlan": share(rows.map(r => r.tools.some(t => t.startsWith("flareplan_")))),
    "searched the web": share(rows.map(r => r.tools.some(t => t.startsWith("Web")))),
    "USD per 24 requests": Number((runs.reduce((n, r) => n + r.cost_usd, 0) / runs.length).toFixed(2)),
  }];
})));
