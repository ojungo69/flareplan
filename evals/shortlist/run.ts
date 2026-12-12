import { readFileSync } from "node:fs";
import * as z from "zod";
import { readProductIndex } from "../../src/discover/product-index.ts";
import { localQuery, searchProducts } from "../../src/discover/product-search.ts";

const read = (file: string): unknown => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const sample = z.array(z.object({
  id: z.string(), query: z.string().min(1).max(300), expected: z.array(z.string()).min(1), reason: z.string().min(1),
}));
const development = sample.parse(read("development.json"));
const independent = sample.parse(read("independent.json"));
const topics = z.record(z.string(), z.string().min(1).max(300)).parse(read("topics.json"));
const index = await readProductIndex(async () => { throw new Error("offline evaluation"); }, { offline: true, now: "2026-12-12T00:00:00Z" });
const slugs = new Set(index.products.map(p => p.slug));

function scores(cases: z.infer<typeof sample>, rewrite = false) {
  if (new Set(cases.map(c => c.id)).size !== cases.length) throw new Error("duplicate case");
  const rows = cases.map(({ id, query, expected }) => {
    if (expected.some(key => !slugs.has(key))) throw new Error("unlisted answer for " + id);
    const phrase = rewrite ? topics[id] : query;
    if (!phrase) throw new Error("no topic for " + id);
    const results = searchProducts(index.products, localQuery(phrase));
    const rank = results.findIndex(row => expected.includes(row.slug));
    return { id, rank: rank < 0 ? null : rank + 1, top: results.slice(0, 5).map(r => r.slug) };
  });
  const hits = (k: number) => rows.filter(r => r.rank !== null && r.rank <= k).length;
  return { count: cases.length, top1: hits(1), top3: hits(3), top5: hits(5), rows };
}

console.log(JSON.stringify({
  listings: slugs.size, development: scores(development), independent: scores(independent), agent_topics: scores(independent, true),
}, null, 2));
