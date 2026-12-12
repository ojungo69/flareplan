import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { digestText } from "../../src/core/canonical.ts";
import { projectQuote } from "../../src/collect/sources/markdown.ts";
import { publicFactCitation } from "../../src/collect/sources/public-text.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import type { Decision } from "../../src/core/schema/records.ts";
import { acceptance, applyJudgments, buildPacket, findPacket } from "../../src/protocol/packet.ts";
import { rejects, T1, type TempRepo, tempRepo } from "./proposal-path-fixture.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";
const REQ = "REQ-no-double-booking";
const T2 = "2026-12-08T09:00:00.000Z";

let t: TempRepo;
let d: Decision;
beforeEach(async () => {
  t = await tempRepo();
  await t.run(["review", PROPOSAL]);
  d = (await loadModel(t.root, { now: T1 })).decisions[0]!;
});
afterEach(() => t.done());

const packetId = async (candidate: string, now = T1) => buildPacket(d, candidate, await loadModel(t.root, { now })).id;

async function judge(candidate: string, judgments: unknown[], packet?: string): Promise<string> {
  const file = join(t.repo, `judgments-${candidate}.json`);
  await writeFile(file, JSON.stringify({ packet: packet ?? (await packetId(candidate)), judgments }));
  return file;
}

const about = (candidate: string) => ({ requirement: REQ, candidate });

async function setFact(id: string, change: Record<string, unknown>) {
  const m = await loadModel(t.root, { now: T1 });
  const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...fact } = m.facts.get(id)!;
  const ledger = await openLedger(t.root);
  await ledger.write("SourceFact", { ...fact, ...change }, { expectRevision: (await ledger.read("SourceFact", id))?.revision ?? null, actor: "flareplan", now: T1 });
}

describe("review --packet", () => {
  it("gives one packet per candidate with only what that candidate's claims cite", async () => {
    const { exit, env } = await t.run(["review", "--packet", d.id]);
    expect(exit).toBe(0);
    const packets = env.results.map((r) => (r as { packet: { candidate: { key: string }; facts: { id: string }[]; id: string } }).packet);
    expect(packets.map((p) => p.candidate.key)).toEqual(["status-quo", "d1-conditional-update", "do-coordinator"]);
    expect(packets[0]!.facts.map((f) => f.id)).toEqual(["SF-kv-no-atomic", "SF-kv-last-write-wins"]);
    expect(packets[1]!.facts.map((f) => f.id)).toEqual(["SF-d1-conditional-update"]);
    expect(packets[2]!.facts).toEqual([]);
    // The quotes and headings are third-party text: listed apart from the tool's own fields.
    expect(env.untrusted.map((u) => u.source)).toEqual(packets.flatMap((p) => p.facts.flatMap((f) => [`${p.id}:${f.id}`, `${p.id}:${f.id}#section`])));
    const heading = (packets[0]!.facts[0] as unknown as { section: string }).section;
    expect(heading).not.toBe("");
    expect(env.untrusted).toContainEqual({ source: `${packets[0]!.id}:SF-kv-no-atomic#section`, provenance: "documented", text: heading });
    expect(JSON.stringify(env.actions)).toBe("[]");
  });

  it("lists a cited fact's heading only when the fact has one", async () => {
    await setFact("SF-kv-no-atomic", { section: "" });
    const { env } = await t.run(["review", "--packet", d.id]);
    const status = (env.results[0] as { packet: { id: string } }).packet.id;
    const sources = env.untrusted.map((u) => u.source);
    expect(sources).toContain(`${status}:SF-kv-no-atomic`);
    expect(sources).not.toContain(`${status}:SF-kv-no-atomic#section`);
    expect(sources).toContain(`${status}:SF-kv-last-write-wins#section`);
  });

  it("names the facts the catalog ties to each capability, and the answer's JSON Schema", async () => {
    const m = await loadModel(t.root, { now: T1 });
    const { id, packet, responseSchema } = buildPacket(d, "d1-conditional-update", m);
    expect(packet.capability_facts).toContainEqual({ requirement: REQ, capability: "single-winner", fact_ids: ["SF-d1-conditional-update", "SF-d1-no-interactive-tx"] });
    expect(packet.capability_facts).toContainEqual({ requirement: REQ, capability: "atomic-conditional-write", fact_ids: ["SF-d1-conditional-update"] });
    expect(packet.claims[0]).toMatchObject({ by: "agent", provenance: "inferred" });
    expect(responseSchema).toMatchObject({ type: "object", properties: { packet: { const: id } } });
  });

  it("keeps the same ID at another time, and a new one when what it shows changes", async () => {
    const id = await packetId("status-quo", T1);
    expect(await packetId("status-quo", T2)).toBe(id);
    await setFact("SF-kv-no-atomic", { quote: "Changed.", quote_digest: digestText("Changed.") });
    expect(await packetId("status-quo", T2)).not.toBe(id);
  });

  it("puts the candidate key in each packet ID, so two candidates never share one (spec §13.4)", async () => {
    const m = await loadModel(t.root, { now: T1 });
    expect(d.candidates.map((c) => buildPacket(d, c.key, m).id)).toEqual([
      expect.stringMatching(/^PKT-booking-write-path-status-quo-[0-9a-f]{8}$/),
      expect.stringMatching(/^PKT-booking-write-path-d1-conditional-update-[0-9a-f]{8}$/),
      expect.stringMatching(/^PKT-booking-write-path-do-coordinator-[0-9a-f]{8}$/),
    ]);
    // Keys too long to join keep the decision key alone.
    expect(buildPacket({ ...d, key: "a-very-long-decision-key-here" }, "d1-conditional-update", m).id).toMatch(/^PKT-a-very-long-decision-key-here-[0-9a-f]{8}$/);
  });

  it("refuses a packet ID that several current packets have, naming each, instead of picking one", async () => {
    const m = await loadModel(t.root, { now: T1 });
    const id = buildPacket(d, "status-quo", m).id;
    expect(findPacket(m, id)).toMatchObject({ d: { id: d.id }, c: { key: "status-quo" } });
    const e = await rejects((async () => findPacket({ ...m, decisions: [d, d] }, id))());
    expect(e.infos).toEqual([0, 1].map(() => expect.objectContaining({ code: "E_VALIDATION", path: "/packet", got: `${d.id}:status-quo` })));
  });

  it("reports an unknown decision with the nearest IDs", async () => {
    const wrong = `${d.id.slice(0, -1)}${d.id.endsWith("0") ? "1" : "0"}`;
    expect((await t.run(["review", "--packet", wrong])).env.errors[0]).toMatchObject({ code: "E_NOT_FOUND", did_you_mean: [d.id] });
  });
});

describe("review --judgments", () => {
  it("accepts the exact formatted quotation shown for a public seed fact", async () => {
    const model = await loadModel(t.root, { now: T1 });
    const fact = model.facts.get("SF-api-d1-perms")!;
    const citation = publicFactCitation(fact, fact.id);
    expect(citation.quote).toBe(fact.quote);
    expect(projectQuote(fact.quote)).not.toBe(fact.quote);
    const candidate = d.candidates.find(c => c.key === "status-quo")!;
    expect(acceptance({
      about: about(candidate.key), verdict: "contradicts", reasoning: "The source documents the permission.",
      evidence: [{ fact: fact.id, quote_used: citation.quote! }],
    }, candidate, model)).toEqual({ accepted: true, reason: null });
  });

  it("accepts a supports on a must requirement that cites a fact the catalog ties to every capability", async () => {
    const file = await judge("d1-conditional-update", [{ about: about("d1-conditional-update"), verdict: "supports", reasoning: "r", evidence: [{ fact: "SF-d1-conditional-update" }] }]);
    const { decision } = await applyJudgments(t.root, file, T2);
    expect(decision.judgments).toEqual([expect.objectContaining({ about: about("d1-conditional-update"), verdict: "supports", accepted: true, reason: null })]);
    expect(decision.parent_revision).toBe(d.revision);
  });

  it("records a supports without such a fact as not accepted, counted as insufficient", async () => {
    const file = await judge("status-quo", [{ about: about("status-quo"), verdict: "supports", reasoning: "r", evidence: [{ fact: "SF-kv-no-atomic" }] }]);
    const { exit, env } = await t.run(["review", "--judgments", file]);
    // booking-kv keeps open actions (the account was never inspected), and needs outrank a fail in the exit code.
    expect(exit).toBe(4);
    expect(env.state).toBe("needs_input");
    expect(env.results).toContainEqual({
      judgments: [{ about: about("status-quo"), verdict: "supports", effective_verdict: "insufficient", accepted: false, reason: "no_capability_fact:single-winner", by: "agent", provenance: "inferred" }],
    });
    // FlarePlan's own results stay separate entries.
    expect(env.results.some((r) => typeof r === "object" && r !== null && "rule" in r)).toBe(true);
  });

  it("does not accept a quote that is not in the fact, or a fact that is not current", async () => {
    const misquote = await judge("status-quo", [{ about: about("status-quo"), verdict: "contradicts", reasoning: "r", evidence: [{ fact: "SF-kv-no-atomic", quote_used: "KV is always atomic." }] }]);
    expect((await applyJudgments(t.root, misquote, T2)).decision.judgments[0]).toMatchObject({ accepted: false, reason: "quote_not_in_fact:SF-kv-no-atomic" });

    await setFact("SF-kv-last-write-wins", { freshness: "stale" });
    const stale = await judge("status-quo", [{ about: about("status-quo"), verdict: "contradicts", reasoning: "r", evidence: [{ fact: "SF-kv-last-write-wins" }] }]);
    expect((await applyJudgments(t.root, stale, T2)).decision.judgments[0]).toMatchObject({ accepted: false, reason: "fact_not_current:SF-kv-last-write-wins" });
  });

  it("accepts a quote copied from the fact", async () => {
    const m = await loadModel(t.root, { now: T1 });
    const quote = m.facts.get("SF-kv-no-atomic")!.quote.split(/\s+/).slice(0, 6).join(" ");
    const file = await judge("status-quo", [{ about: about("status-quo"), verdict: "contradicts", reasoning: "r", evidence: [{ fact: "SF-kv-no-atomic", quote_used: quote }] }]);
    expect((await applyJudgments(t.root, file, T2)).decision.judgments[0]).toMatchObject({ accepted: true });
  });

  it("replaces an earlier judgment about the same requirement and candidate", async () => {
    const one = await judge("status-quo", [{ about: about("status-quo"), verdict: "insufficient", reasoning: "first", evidence: [] }]);
    await applyJudgments(t.root, one, T2);
    const two = await judge("status-quo", [{ about: about("status-quo"), verdict: "contradicts", reasoning: "second", evidence: [{ fact: "SF-kv-no-atomic" }] }]);
    expect((await applyJudgments(t.root, two, T2)).decision.judgments.map((j) => j.reasoning)).toEqual(["second"]);
  });

  it("refuses supports or contradicts without evidence", async () => {
    const file = await judge("status-quo", [{ about: about("status-quo"), verdict: "contradicts", reasoning: "r", evidence: [] }]);
    expect((await rejects(applyJudgments(t.root, file, T2))).info).toMatchObject({ code: "E_VALIDATION", path: "/judgments/0/evidence" });
  });

  it("refuses evidence flareplan does not know: new evidence comes only through sources add", async () => {
    const file = await judge("status-quo", [
      { about: about("status-quo"), verdict: "contradicts", reasoning: "r", evidence: [{ fact: "SF-kv-no-atomc" }, { code: "kv.read-then-write:src/booking.ts#claimSlt" }] },
    ]);
    const e = await rejects(applyJudgments(t.root, file, T2));
    expect(e.infos.map((i) => [i.code, i.path, i.did_you_mean?.[0]])).toEqual([
      ["E_UNKNOWN_FACT", "/judgments/0/evidence/0/fact", "SF-kv-no-atomic"],
      ["E_VALIDATION", "/judgments/0/evidence/1/code", "kv.read-then-write:src/booking.ts#claimSlot"],
    ]);
  });

  it("refuses a judgment about another candidate or requirement than the packet's", async () => {
    const file = await judge("status-quo", [
      { about: about("d1-conditional-update"), verdict: "insufficient", reasoning: "r", evidence: [] },
      { about: { requirement: "REQ-other", candidate: "status-quo" }, verdict: "insufficient", reasoning: "r", evidence: [] },
    ]);
    const e = await rejects(applyJudgments(t.root, file, T2));
    expect(e.infos.map((i) => i.path)).toEqual(["/judgments/0/about/candidate", "/judgments/1/about/requirement"]);
  });

  it("refuses a packet that no current decision has built", async () => {
    const id = await packetId("status-quo");
    await setFact("SF-kv-no-atomic", { quote: "Changed.", quote_digest: digestText("Changed.") });
    const file = await judge("status-quo", [{ about: about("status-quo"), verdict: "insufficient", reasoning: "r", evidence: [] }], id);
    const { exit, env } = await t.run(["review", "--judgments", file]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_FOUND", path: "/packet", got: id });
  });

  it("puts a reviewed decision back to draft when its judgments change, and writes nothing for the same ones", async () => {
    const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d;
    await (await openLedger(t.root)).write("Decision", { ...content, status: "accepted", review: "reviewed" }, { expectRevision: revision, actor: "human", now: T1 });
    const file = await judge("status-quo", [{ about: about("status-quo"), verdict: "contradicts", reasoning: "r", evidence: [{ fact: "SF-kv-no-atomic" }] }]);
    const first = (await applyJudgments(t.root, file, T2)).decision;
    // The human has not seen these judgments: the decision stands, its review does not.
    expect(first).toMatchObject({ status: "accepted", review: "draft" });
    expect((await applyJudgments(t.root, file, "2026-12-09T09:00:00.000Z")).decision.revision).toBe(first.revision);
  });

  it("rewrites the ADR with the judgments, apart from FlarePlan's checks", async () => {
    const file = await judge("status-quo", [{ about: about("status-quo"), verdict: "contradicts", reasoning: "KV is last-write-wins.", evidence: [{ fact: "SF-kv-last-write-wins" }] }]);
    const { adr } = await applyJudgments(t.root, file, T2);
    const text = await readFile(join(t.root.root, adr), "utf8");
    expect(text).toContain("Semantic review (by agent, provenance inferred; acceptance by FlarePlan)");
    expect(text).toContain("KV is last-write-wins.");
  });
});
