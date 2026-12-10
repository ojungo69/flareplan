import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import type { ChangeImpact, Decision } from "../../src/core/schema/records.ts";
import type { ReportDocument } from "../../src/report/report.ts";
import { fakeRunner, NOW, run, type Sandbox, sandbox, writeUserConfig } from "../protocol/helpers-15b.ts";

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 600_000 });

// Honesty rules: status and freshness are separate axes, and nothing is called stale that did not change. The report,
// the ADR and change impacts judge every recorded pass (every candidate, every decision) with obligationCurrent, which
// compares the registered test with the one now in the repository. When the model read only the tests of the selected
// candidates of live decisions (core/engine.ts readObligationTests), any other pass had no current test digest and
// read as stale although nothing had changed.

const PROPOSAL = ".flareplan/inputs/proposals/notify-once.json";
const KEEP = "flareplan-tests/keep-one-effect.test.ts";
const ALT = "flareplan-tests/alt-dedup-table.test.ts";
const LATER = "2026-12-08T12:00:00.000Z";

// Neither obligation uses a rule's template key or file, so no rule judges them: only the views below do.
const obligation = (key: string, file: string) => ({
  key,
  level: 1,
  statement: `${key}: a message delivered twice has one effect`,
  test: { runner: "vitest", file },
  negative_control: { env: { NOTIFY_IMPL: "no-dedup" }, expect: "fail" },
});

const PROPOSAL_JSON = {
  proposal_version: 1,
  decision: { key: "notify-once", existing: null },
  title: "Notify once",
  requirements: ["REQ-notify-once"],
  context: "The consumer sends one notice per message.",
  drivers: ["one notice per booking"],
  candidates: [
    {
      key: "status-quo",
      kind: "status-quo",
      title: "Keep the consumer, proven by a duplicate-delivery test",
      products: ["queues"],
      claims: [{ about: "REQ-notify-once", verdict: "supports", text: "Queues deliver at least once; the test covers it.", evidence: [{ fact: "SF-queues-at-least-once" }] }],
      obligations: [obligation("keep-one-effect", KEEP)],
    },
    { key: "dedup-table", kind: "minimal-change", title: "Record a dedup key in D1 first", products: ["d1"], claims: [], obligations: [obligation("alt-dedup-table", ALT)] },
  ],
  selected: "status-quo",
  not_selected: [{ candidate: "dedup-table", state: "deferred", reason: "Not needed while the test shows one effect.", reconsider_when: [{ after: "2026-12-07" }] }],
};

/** The freshness the HTML proof table shows for each obligation, and the ADR line of each. */
async function shown(s: Sandbox, d: Decision) {
  const html = ((await run(s, ["report", "--format", "html"])).env.results[0] as { report: { content: string } }).report.content;
  const adr = await run(s, ["review", "--adr", d.id]);
  expect(adr.env.errors).toEqual([]);
  const { adr: path } = (adr.env.results as { adr?: string }[]).find((x) => x.adr !== undefined)!;
  const lines = (await readFile(join((await s.root()).root, path!), "utf8")).split("\n");
  return d.obligations.map((o) => ({
    id: o.id,
    html: new RegExp(`<td>${o.id}</td>(?:<td>[^<]*</td>){3}<td>([a-z]*)</td>`).exec(html)?.[1],
    adr: lines.find((l) => l.startsWith(`- ${o.id} `)),
  }));
}

it("a strong pass of a candidate not selected, or of a rejected decision, is current while nothing changed", async () => {
  const s = await sandbox("notify-queue");
  try {
    await writeUserConfig(s);
    for (const file of [KEEP, ALT]) {
      await mkdir(join(s.repo, dirname(file)), { recursive: true });
      await writeFile(join(s.repo, file), 'import { it } from "vitest";\nit("one effect", () => {});\n');
    }
    await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
    await writeFile(join(s.repo, PROPOSAL), JSON.stringify(PROPOSAL_JSON));
    expect((await run(s, ["review", PROPOSAL])).env.errors).toEqual([]);
    for (const o of (await loadModel(await s.root(), { now: NOW })).decisions[0]!.obligations) {
      const attested = await run(s, ["attest", o.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
      expect(attested.env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "strong" } });
    }
    const d = (await loadModel(await s.root(), { now: NOW })).decisions[0]!;
    const alt = d.obligations.find((o) => o.candidate === "dedup-table")!;

    // The candidate not selected: the HTML proof table and the ADR call its pass current, as the selected one's.
    for (const o of await shown(s, d)) {
      expect(o.html, o.id).toBe("current");
      expect(o.adr, o.id).toMatch(/: passed, strong, `/);
    }
    // A change impact does not list it as a remaining concern; the deferred candidate itself stays one.
    const impacts = ((await run(s, ["changes"], undefined, LATER)).env.results as ChangeImpact[]).filter((i) => i.decision === d.id);
    expect(impacts.length).toBeGreaterThan(0);
    for (const i of impacts) {
      expect(i.remaining_concerns.join("\n")).not.toContain(alt.id);
      expect(i.remaining_concerns.join("\n")).not.toContain(d.obligations.find((o) => o.candidate === "status-quo")!.id);
    }

    // The same decision, rejected: nothing else changes, so its strong passes are still current.
    const ledger = await openLedger(await s.root());
    const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = (await ledger.read("Decision", d.id))!;
    const dead = await ledger.write("Decision", { ...content, status: "rejected" }, { expectRevision: revision, actor: "agent", now: NOW });
    const json = ((await run(s, ["report", "--format", "json"])).env.results[0] as { report: { content: ReportDocument } }).report.content;
    expect(json.decisions[0]).toMatchObject({ status: "rejected", obligations: { passed: 1, stale: 0 } });
    for (const o of await shown(s, dead)) {
      expect(o.html, o.id).toBe("current");
      expect(o.adr, o.id).toMatch(/: passed, strong, `/);
    }
  } finally {
    await s.cleanup();
  }
});
