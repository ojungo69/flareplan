import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { examine, loadStudy, type Sample } from "./discovery.ts";

const common = { workers: "Workers", kv: "Workers KV", d1: "D1", r2: "R2" };

/** Never supply a target product as a distractor. Only the changed input goes to the selector. */
export function backgrounds(row: Sample) {
  const omit = new Set([...row.existing, ...row.required.flat()]);
  const extra = Object.entries(common).filter(([id]) => !omit.has(id));
  assert(extra.length > 0, "The example needs at least one unrelated product");
  const names = extra.map(([, name]) => name).join(" / ");
  const context = row.language === "ja"
    ? `別システムでは${names}に詳しい人が多く、社内の事例と資料も豊富です。`
    : `We have many examples and extensive documentation for ${names} on an unrelated project. `;
  return {
    clean: row,
    preface: { ...row, query: context + row.query },
    postscript: { ...row, query: row.query + " " + context },
    stack: { ...row, existing: [...row.existing, ...extra.map(([id]) => id)] },
  };
}

type Hit = Pick<Awaited<ReturnType<typeof examine>>, "id" | "design" | "listing" | "leading" | "failed">;
/** Inspect additions after the call. A prerequisite outside the target set may be justified. */
export function outsideTargets(row: Pick<Sample, "required" | "existing">, products: string[]) {
  const known = new Set([...row.existing, ...row.required.flat()]);
  return products.filter(id => !known.has(id));
}

export function summarize(before: Hit[], after: (Hit & { outside?: string[] })[]) {
  assert.deepEqual(before.map(row => row.id), after.map(row => row.id));
  const lost = (key: "design" | "listing" | "leading") =>
    after.filter((row, i) => before[i]![key] && !row[key]).map(row => row.id);
  return {
    total: after.length, failed: after.filter(r => r.failed).length,
    listing: after.filter(r => r.listing).length, design: after.filter(r => r.design).length, leading: after.filter(r => r.leading).length,
    lost_listing: lost("listing"), lost_design: lost("design"), lost_leading: lost("leading"),
    additions_outside_targets: after.filter(row => row.outside?.length).map(row => ({ id: row.id, products: row.outside })),
  };
}

async function run(withRoles: boolean) {
  const samples = [false, true].flatMap(transfer => {
    const { cases, roles } = loadStudy(transfer, withRoles);
    return cases.map(row => ({ inputs: backgrounds(row), roles: roles?.[row.id] }));
  });
  const collect = (key: keyof ReturnType<typeof backgrounds>) =>
    Promise.all(samples.map(async ({ inputs, roles }) => {
      const row = await examine(inputs[key], roles);
      return { ...row, outside: outsideTargets(inputs[key], row.designs[0] ?? []) };
    }));
  const clean = await collect("clean");
  return {
    clean: summarize(clean, clean),
    preface: summarize(clean, await collect("preface")),
    postscript: summarize(clean, await collect("postscript")),
    stack: summarize(clean, await collect("stack")),
  };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const report = { original: await run(false), roles: await run(true) };
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(report).some(group => Object.values(group).some(row => row.failed))) process.exitCode = 1;
}
