import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openLedger } from "../../src/core/ledger.ts";
import type { CheckResult, SourceFact } from "../../src/core/schema/records.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { NOW, run, type Sandbox, sandbox, seedDecision, withTty, writeUserConfig } from "./helpers-15b.ts";

vi.setConfig({ testTimeout: 30_000 });

const SUBJECT = "d1.check-then-act:src/booking.ts#claimSlot";
const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";

const CODE_V1 = [
  "export async function claimSlot(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
  '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
  "  if (row && row.booked_by !== null) return false;",
  '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
  "  return true;",
  "}",
  "",
].join("\n");

async function prepareD1Proposal(s: Sandbox) {
  await writeFile(join(s.repo, "src/booking.ts"), CODE_V1);
  const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
  await writeFile(req, (await readFile(req, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", SUBJECT));
  await writeUserConfig(s);
  const file = obligationFile("concurrent-claims", SUBJECT);
  await mkdir(join(s.repo, dirname(file)), { recursive: true });
  await writeFile(join(s.repo, file), 'import { it } from "vitest";\nit("one winner", () => {});\n');
  await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
  await writeFile(
    join(s.repo, PROPOSAL),
    JSON.stringify({
      proposal_version: 1,
      decision: { key: "booking-write-path", existing: null },
      title: "Booking write path",
      requirements: ["REQ-no-double-booking"],
      context: "Slots are claimed with a D1 SELECT, then an UPDATE.",
      drivers: ["no double booking"],
      candidates: [
        {
          key: "status-quo",
          kind: "status-quo",
          title: "Keep the SELECT then UPDATE, proven by a concurrency test",
          products: ["d1"],
          claims: [{ about: "REQ-no-double-booking", verdict: "supports", text: "The concurrency test shows one winner.", evidence: [{ code: SUBJECT }] }],
          obligations: [
            {
              key: obligationKey("concurrent-claims", SUBJECT),
              level: 1,
              statement: "20 concurrent claims for one slot: exactly one wins",
              test: { runner: "vitest", file },
              negative_control: { env: { BOOKING_IMPL: "unconditional" }, expect: "fail" },
            },
          ],
        },
      ],
      selected: "status-quo",
      not_selected: [],
    }),
  );
}

describe("Codex round-33 review obligationTests, waived proof exclusion, and secret redaction on disk", () => {
  let s: Sandbox;

  beforeEach(async () => {
    s = await sandbox("booking-d1");
  });

  afterEach(async () => {
    await s.cleanup();
  });

  it("R33-1 refreshes obligationTests during review so newly registered obligations are not flagged stale", async () => {
    await prepareD1Proposal(s);
    const reviewed = await run(s, ["review", PROPOSAL]);
    expect([0, 1, 4]).toContain(reviewed.exit);

    const d1Res = (reviewed.env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act");
    expect(d1Res).toMatchObject({
      status: "fail",
      freshness: "current",
      actions: [
        expect.objectContaining({
          kind: "run_obligation",
          why: expect.objectContaining({ template: "obligation_not_run" }),
          do: { argv: ["flareplan", "attest", expect.stringMatching(/^OBL-/)] },
        }),
      ],
    });
    expect(reviewed.env.actions.filter((a) => a.why.template === "obligation_stale_decision")).toEqual([]);

    const root = await s.root();
    const adrRel = (reviewed.env.results as { adr?: string }[]).find((r) => typeof r.adr === "string")!.adr!;
    const adr = await readFile(join(root.root, adrRel), "utf8");
    expect(adr).not.toContain("re-review is required");
  });

  it("R33-2 excludes waived obligations from findProof so check and next keep human waiver without re-review prompt", async () => {
    await prepareD1Proposal(s);
    await run(s, ["review", PROPOSAL]);
    const root = await s.root();
    const ledger = await openLedger(root);
    const dec = (await ledger.list("Decision"))[0]!;
    const oblId = dec.obligations[0]!.id;

    const waived = await withTty(true, () =>
      run(s, ["obligation", "waive", oblId, "--reason", "covered by staging load test"]),
    );
    expect(waived.exit).toBe(0);

    const checked = await run(s, ["check"]);
    const d1Res = (checked.env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act")!;
    expect(d1Res).toMatchObject({
      status: "fail",
      freshness: "current",
      provenance: "inferred",
    });
    expect(checked.env.actions.filter((a) => a.why.template === "obligation_stale_decision")).toEqual([]);
    expect(checked.env.actions.filter((a) => a.do.argv[1] === "attest" && a.do.argv[2] === oblId)).toEqual([]);

    const nxt = await run(s, ["next"]);
    expect(nxt.env.actions.filter((a) => a.why.template === "obligation_stale_decision")).toEqual([]);
    expect(nxt.env.actions.filter((a) => a.do.argv[1] === "attest" && a.do.argv[2] === oblId)).toEqual([]);
    expect(nxt.env.results[0]).toMatchObject({ waived: [oblId] });
  });

  it("R33-5 redacts secret values in facts retire, facts resolve, and suppress add reasons before saving to disk", async () => {
    const root = await s.root();
    const ledger = await openLedger(root);
    const cfTokenSplit = ["cfut_", "\u200B", "A1b2C3d4E5".repeat(4), "0123abcd"].join("");
    const cfTokenPlain = cfTokenSplit.replace("\u200B", "");
    const skToken = ["sk", "-", "projExampleSecretToken9876543210"].join("");
    const bearerSecret = "Bearer ExampleBearerSecretValue123456";

    const staleFact = await ledger.write(
      "SourceFact",
      {
        id: "SF-retire-secret-00000001",
        url: "https://developers.cloudflare.com/kv/",
        section: "Limits",
        quote: "Workers KV limit 1.",
        context: "Workers KV limit 1 context.",
        claim: "limit 1",
        applies_to: "kv",
        fetched_at: NOW,
        context_digest: `sha256:${"1".repeat(64)}`,
        quote_digest: `sha256:${"2".repeat(64)}`,
        freshness: "stale",
        needs_review: true,
        suspicious_content: false,
        review: "unreviewed",
        origin: "added",
      } as Omit<SourceFact, "kind" | "schema_version" | "revision" | "parent_revision" | "updated_at" | "updated_by">,
      { expectRevision: null, actor: "flareplan", now: NOW },
    );

    await ledger.write(
      "SourceFact",
      {
        id: "SF-workers-limit-00000001",
        url: "https://developers.cloudflare.com/workers/",
        section: "Limits",
        quote: "Limit is 100.",
        context: "Limit is 100 context.",
        claim: "100",
        applies_to: "workers",
        fetched_at: NOW,
        context_digest: `sha256:${"3".repeat(64)}`,
        quote_digest: `sha256:${"4".repeat(64)}`,
        freshness: "conflict",
        needs_review: true,
        suspicious_content: false,
        review: "unreviewed",
        origin: "added",
      } as Omit<SourceFact, "kind" | "schema_version" | "revision" | "parent_revision" | "updated_at" | "updated_by">,
      { expectRevision: null, actor: "flareplan", now: NOW },
    );

    await ledger.write(
      "SourceFact",
      {
        id: "SF-workers-limit-00000002",
        url: "https://developers.cloudflare.com/workers/alt/",
        section: "Limits",
        quote: "Limit is 50.",
        context: "Limit is 50 context.",
        claim: "50",
        applies_to: "workers",
        fetched_at: NOW,
        context_digest: `sha256:${"5".repeat(64)}`,
        quote_digest: `sha256:${"6".repeat(64)}`,
        freshness: "conflict",
        needs_review: true,
        suspicious_content: false,
        review: "unreviewed",
        origin: "added",
      } as Omit<SourceFact, "kind" | "schema_version" | "revision" | "parent_revision" | "updated_at" | "updated_by">,
      { expectRevision: null, actor: "flareplan", now: NOW },
    );

    const retired = await withTty(true, () =>
      run(s, ["facts", "retire", staleFact.id, "--reason", `leaked token ${cfTokenSplit} retired`]),
    );
    expect(retired.exit).toBe(0);

    const resolved = await withTty(true, () =>
      run(s, ["facts", "resolve", "SF-workers-limit-00000001", "--reason", `verified after ${skToken} rotated`]),
    );
    expect(resolved.exit).toBe(0);

    const { decision } = await seedDecision(s);
    const suppressed = await withTty(true, () =>
      run(s, ["suppress", "add", "--decision", decision.id, "--reason", `ignore while using ${bearerSecret}`, "--until", "2026-12-20"]),
    );
    expect(suppressed.exit).toBe(0);

    const factFiles = await readdir(join(root.root, "ledger/facts"));
    let allFactText = "";
    for (const f of factFiles) {
      allFactText += await readFile(join(root.root, "ledger/facts", f), "utf8");
    }
    expect(allFactText).not.toContain(cfTokenPlain);
    expect(allFactText).not.toContain(cfTokenSplit);
    expect(allFactText).not.toContain(skToken);
    expect(allFactText).toContain("<redacted>");

    const suppressText = await readFile(join(root.root, "suppressions.json"), "utf8");
    expect(suppressText).not.toContain("ExampleBearerSecretValue123456");
    expect(suppressText).toContain("<redacted>");
  });
});
