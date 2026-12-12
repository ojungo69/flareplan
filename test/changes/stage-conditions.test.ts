import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { changes } from "../../src/commands/changes.ts";
import { retireFact, reviewFact } from "../../src/collect/sources/facts.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { loadSeedFacts } from "../../src/discover/catalog.ts";
import { BOOKING_KV, NOW, PROPOSAL, type Sandbox, sandbox } from "../cli/helpers.ts";

vi.setConfig({ testTimeout: 30_000 });
const trigger = { product_status: { product: "artifacts", is: "generally-available" } };
const stage = loadSeedFacts().find(f => f.id === "SF-status-artifacts")!;
let box: Sandbox;
beforeEach(async () => { box = await sandbox(BOOKING_KV); });
afterEach(() => box.cleanup());

async function record(claim = false) {
  const file = join(box.repo, PROPOSAL);
  const proposal = JSON.parse(await readFile(file, "utf8"));
  proposal.not_selected[0].reconsider_when = [trigger];
  if (claim) proposal.candidates[0].claims[0].evidence.push({ fact: stage.id });
  await writeFile(file, JSON.stringify(proposal));
  expect((await box.run(["review", PROPOSAL, "--json"])).env?.ok).toBe(true);
  const ledger = await openLedger(await resolveStateRoot({ repo: box.repo }));
  const [d] = await ledger.list("Decision");
  expect(Object.hasOwn(d!.deps.facts, stage.id)).toBe(claim);
  return { ledger, id: d!.id };
}

async function refresh(page?: string) {
  let raw = "";
  const requests: string[] = [];
  await changes(["--refresh-sources", "--json"], {
    cwd: box.repo, now: NOW, stdout: chunk => { raw += chunk; },
    exec: async () => { throw new Error("unexpected account call"); },
    fetcher: async url => {
      requests.push(url.href);
      const body = url.href === stage.url ? page : undefined;
      return { status: body === undefined ? 404 : 200, body: body ?? "", contentType: "text/markdown", finalUrl: url.href };
    },
  });
  const env = Envelope.parse(JSON.parse(raw));
  expect(env.errors).toEqual([]);
  expect(requests.filter(url => url === stage.url)).toHaveLength(1);
  expect(requests).not.toContain(loadSeedFacts().find(f => f.id === "SF-status-vectorize")!.url);
  return env;
}

it.each([false, true])("a 404 blocks product_status until the citation recovers (explicit claim %s)", async (claim) => {
  const { ledger, id } = await record(claim);
  const env = await refresh();
  expect(env.results.at(-1)).toMatchObject({ source_refresh: { facts: expect.arrayContaining([
    expect.objectContaining({ id: stage.id, freshness: "unavailable", reason: "http_404" }),
  ]) } });
  expect((await ledger.list("ChangeImpact")).some(i => "product_status" in i.trigger)).toBe(false);
  const retry = env.actions.filter(a => a.blocking.includes(stage.id));
  expect(retry).toHaveLength(1);
  expect(retry[0]!.do.argv).toEqual(["flareplan", "changes", "--refresh-sources"]);
  const explain = (await box.run(["explain", id, "--json"])).env!;
  expect(explain.results[0]).toMatchObject({ reconsider_when: expect.arrayContaining([
    expect.objectContaining({ predicate: trigger, status: "not_evaluated" }),
  ]) });
  expect(explain.actions.some(a => a.blocking.includes(stage.id))).toBe(true);
  const full = (await box.run(["check", "--full", "--json"])).env!;
  expect(full.results).toContainEqual(expect.objectContaining({ rule: "check.product-status", status: "unknown", freshness: "unavailable" }));
  const recovered = await refresh(stage.context);
  expect(recovered.results).toContainEqual(expect.objectContaining({ trigger, notify: true }));
  expect((await ledger.list("ChangeImpact")).filter(i => "product_status" in i.trigger)).toHaveLength(1);
});

it("keeps a product stage open for human review when its context alone changed", async () => {
  const { ledger } = await record();
  const env = await refresh("Under a revised condition, " + stage.context);
  expect(env.results.at(-1)).toMatchObject({ source_refresh: { facts: expect.arrayContaining([
    expect.objectContaining({ id: stage.id, freshness: "current", needs_review: true }),
  ]) } });
  expect(env.results).not.toContainEqual(expect.objectContaining({ trigger }));
  expect(env.actions.filter(a => a.blocking.includes(stage.id)).map(a => a.do.argv)).toEqual([["flareplan", "facts", "review", stage.id]]);
  await reviewFact(ledger, stage.id, NOW);
  const after = await box.run(["changes", "--offline", "--json"]);
  expect(after.env!.results).toContainEqual(expect.objectContaining({ trigger }));
});

it("asks for a revised condition when the citation was retired and cannot be refreshed", async () => {
  const { ledger, id } = await record();
  await refresh();
  await retireFact(ledger, stage.id, "No replacement announcement", NOW);
  const { env } = await box.run(["changes", "--offline", "--json"]);
  expect(env!.results).not.toContainEqual(expect.objectContaining({ trigger }));
  expect(env!.actions).toContainEqual(expect.objectContaining({
    kind: "resolve_conflict", blocking: [id], do: { argv: ["flareplan", "review", "<proposal.json>"] },
  }));
});
