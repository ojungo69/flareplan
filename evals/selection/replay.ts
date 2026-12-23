// Hash complete responses, including evidence, actions, ordering and exit status. Never time a shortened or failing run.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadStudy, responseFor } from "./discovery.ts";
import { backgrounds } from "./familiarity.ts";

const digest = createHash("sha256");
let cases = 0;
let bytes = 0;
async function replay(...input: Parameters<typeof responseFor>) {
  const { exit, raw } = await responseFor(...input);
  const result = JSON.parse(raw);
  assert.equal(exit, 4);
  assert.equal(result.state, "needs_input");
  assert.equal(result.results[0].basis, "snapshot");
  assert.equal(result.results[0].fit, "not_assessed");
  digest.update(String(exit) + " " + raw);
  bytes += Buffer.byteLength(raw);
  cases++;
}

for (const roles of [false, true]) {
  for (const transfer of [false, true]) {
    const sample = loadStudy(transfer, roles);
    for (const row of sample.cases) {
      for (const variant of Object.values(backgrounds(row))) await replay(variant, sample.roles?.[row.id]);
    }
  }
}
assert.equal(cases, 256);

const workloads = JSON.parse(readFileSync(new URL("workload-cases.json", import.meta.url), "utf8")) as
  [string, string, string, string[], string[], string?][];
for (const [, query, roles, , , zone_plan = "unknown"] of workloads) {
  const request = { query, zone_plan, existing: [], workers_plan: "paid" };
  await replay(request);
  await replay(request, roles.split(","));
}
assert.equal(cases, 296);
console.log(JSON.stringify({ cases, bytes, sha256: digest.digest("hex") }));
