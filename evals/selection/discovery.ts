import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import { main } from "../../src/cli.ts";
import { Envelope } from "../../src/core/schema/actions.ts";

const word = z.string().min(1);
const sample = z.object({
  id: word, language: word, category: word, query: word, workers_plan: word, zone_plan: word,
  existing: z.array(word), required: z.array(z.array(word).min(1)).min(1),
});
const response = z.object({ products: z.array(z.object({ slug: word })), options: z.array(z.object({ products: z.array(word) })) });
const denied = async (): Promise<never> => { throw new Error("The discovery study runs offline."); };

export function tally(required: string[][], products: string[], designs: string[][]) {
  const covers = (ids: string[]) => required.every(role => role.some(id => ids.includes(id)));
  return { listing: covers(products.slice(0, 5)), design: designs.some(covers) };
}

export type Sample = z.infer<typeof sample>;
export async function responseFor(row: Pick<Sample, "query" | "workers_plan" | "zone_plan" | "existing">, roles?: string[]) {
  const { workers_plan, zone_plan, existing } = row;
  const flags = ["recommend", "--offline", "--query", row.query, "--json"];
  if (workers_plan !== "unknown") flags.push("--workers-plan", workers_plan);
  if (zone_plan !== "unknown") flags.push("--zone-plan", zone_plan);
  if (existing.length) flags.push("--current", existing.join(","));
  if (roles?.length) flags.push("--roles", roles.join(","));
  let raw = "";
  const exit = await main(flags, { cwd: ".", now: "2026-12-12T17:00:00Z", exec: denied, fetcher: denied, stdout: value => { raw += value; } });
  return { exit, raw };
}

export async function examine(row: Sample, roles?: string[]) {
  const { existing, required, id, language, category } = row;
  const { raw } = await responseFor(row, roles);
  const env = Envelope.parse(JSON.parse(raw));
  const result = env.ok && response.safeParse(env.results[0]);
  const evidence = result && result.success ? result.data : undefined;
  const first = evidence?.products.slice(0, 5).map(p => p.slug) ?? [];
  const designs = evidence?.options.map(o => o.products) ?? [];
  const retained = designs.some(path => path.every(p => existing.includes(p)) && tally(required, [], [path]).design);
  const referral = env.actions.some(a => a.why.template === "recommend.unmapped-workload");
  const leading = tally(required, [], designs.slice(0, 1)).design;
  return { id, language, category, failed: !evidence, first, designs, ...tally(required, first, designs), leading, retained, referral };
}

export function loadStudy(transfer: boolean, withRoles: boolean) {
  const file = transfer ? "transfer.json" : "discovery.json";
  const cases = z.array(sample).length(16).parse(JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")));
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  const rolesFile = transfer ? "transfer-roles.json" : "roles.json";
  const roles = withRoles ? z.record(word, z.array(word).min(1).max(4)).parse(
    JSON.parse(readFileSync(new URL(rolesFile, import.meta.url), "utf8")),
  ) : null;
  if (roles) assert.deepEqual(new Set(Object.keys(roles)), new Set(cases.map(c => c.id)));
  return { cases, roles };
}

/** Requests in everyday wording. An agent read each one and gave its jobs in its own words, or named them by capability ID. */
export function loadEveryday(jobs?: "described" | "named") {
  const read = (file: string) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
  const cases = z.array(sample).length(24).parse(read("everyday.json"));
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  const jobLists = z.record(word, z.array(word).min(1).max(4));
  const roles = jobs ? z.object({ described: jobLists, named: jobLists }).parse(read("everyday-roles.json"))[jobs] : null;
  if (roles) assert.deepEqual(new Set(Object.keys(roles)), new Set(cases.map(c => c.id)));
  return { cases, roles };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const asked = (flag: string) => process.argv.includes("--" + flag);
  const { cases, roles } = asked("everyday")
    ? loadEveryday(asked("named") ? "named" : asked("described") ? "described" : undefined)
    : loadStudy(asked("transfer"), asked("roles"));
  const results = await Promise.all(cases.map(row => examine(row, roles?.[row.id])));
  const counts = (rows: typeof results) => ({
    total: rows.length, listing: rows.filter(r => r.listing).length, design: rows.filter(r => r.design).length,
    failed: rows.filter(r => r.failed).length, retained: rows.filter(r => r.category === "keep" && r.retained).length,
    referrals: rows.filter(r => r.referral).length,
  });
  const groups = (field: "language" | "category") => Object.fromEntries(
    [...new Set(cases.map(c => c[field]))].map(key => [key, counts(results.filter(r => r[field] === key))]));
  console.log(JSON.stringify({ total: counts(results), languages: groups("language"), categories: groups("category"), results }, null, 2));
}
