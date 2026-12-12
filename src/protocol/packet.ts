import * as z from "zod";
import { publicFactCitation } from "../collect/sources/public-text.ts";
import { digest } from "../core/canonical.ts";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { KEY_MAX, KEY_RE, makeId } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import type { StateRoot } from "../core/paths.ts";
import type { Action, ErrorInfo, Untrusted } from "../core/schema/actions.ts";
import { type Judgment, JudgmentsInput } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import { parseInput } from "../core/schema/parse.ts";
import type { CheckResult, Decision, DecisionCandidate, DecisionJudgment, SourceFact } from "../core/schema/records.ts";
import type { MadrLang } from "../report/madr.ts";
import { codeFile } from "./proposal.ts";
import { checkAndWriteAdr, readAgentJson } from "./review.ts";

const uniq = <T>(xs: T[]) => [...new Set(xs)];

// Tool-owned instructions shipped with every packet (spec §9.4).
const RULES = [
  "Judge each requirement for this packet's candidate only.",
  "supports and contradicts need at least one evidence reference; insufficient may have none.",
  "Evidence is a fact flareplan already knows or a code key from the snapshot. Add a new source with flareplan sources add first.",
  "A supports on a must requirement counts only if it cites, for every capability of the requirement, a fact listed under capability_facts; otherwise it is recorded as insufficient.",
  "quote_used must be copied from the fact's quote.",
];

/** Facts the catalog ties to this capability for these products: what a supports on a must requirement must cite (spec §9.4). */
export function tiedFacts(m: Model, products: readonly string[], capability: string): Set<string> {
  return new Set(
    m.catalog.products.filter((p) => products.includes(p.id)).flatMap((p) => p.capabilities.filter((c) => c.capability === capability).flatMap((c) => c.fact_ids)),
  );
}

// Only stable content: no clock, so a packet built today still matches tomorrow unless what it shows changed.
function packetContent(d: Decision, c: DecisionCandidate, m: Model) {
  const codeFacts = new Map(m.code.facts.map((f) => [f.key, f]));
  const files = new Map(m.code.files.map((f) => [f.path, f.digest]));
  const evidence = c.claims.flatMap((cl) => cl.evidence);
  const requirements = d.requirements.map((id) => ({ id, r: m.requirements.find((x) => x.id === id) }));
  const project = m.catalog.project_evidence?.filter(link => c.products.includes(link.product)
    && requirements.some(({ r }) => r?.input.capabilities.includes(link.capability)));
  return {
    decision: d.id,
    candidate: { key: c.key, kind: c.kind, title: c.title, products: c.products },
    requirements: requirements.map(({ id, r }) =>
      r ? { id, title: r.input.title, statement: r.input.statement, priority: r.input.priority, capabilities: r.input.capabilities, semantics: r.input.semantics } : { id, found: false },
    ),
    claims: c.claims,
    ...(project?.length ? { project_evidence: project } : {}),
    // Only what this candidate's claims cite (spec §9.4): quotes stay data, never instructions.
    facts: uniq(evidence.flatMap((e) => ("fact" in e ? [e.fact] : []))).map((id) => {
      const f = m.facts.get(id);
      return f ? publicFactCitation(f, id) : { id, found: false };
    }),
    code: uniq(evidence.flatMap((e) => ("code" in e ? [e.code] : []))).map((key) => {
      const f = codeFacts.get(key);
      return f ? { key, kind: f.kind, file: codeFile(key), file_digest: files.get(codeFile(key)) ?? null } : { key, found: false };
    }),
    capability_facts: requirements.flatMap(({ r }) => (r ? r.input.capabilities.map((capability) => ({ requirement: r.id, capability, fact_ids: [...tiedFacts(m, c.products, capability)] })) : [])),
    rules: RULES,
  };
}

export type Packet = { id: string } & ReturnType<typeof packetContent>;

/** The candidate key is part of the ID whenever the two keys fit the key grammar together (spec §13.4). */
function packetId(d: Decision, c: DecisionCandidate, content: ReturnType<typeof packetContent>): string {
  const both = `${d.key}-${c.key}`;
  return makeId("PKT", KEY_RE.test(both) && both.length <= KEY_MAX ? both : d.key, digest(content));
}

/** The packet for one candidate of a decision, and the JSON Schema of the answer (spec §9.4 step 1). */
export function buildPacket(d: Decision, candidateKey: string, m: Model): { id: string; packet: Packet; responseSchema: unknown } {
  const c = d.candidates.find((x) => x.key === candidateKey);
  if (!c) {
    const keys = d.candidates.map((x) => x.key);
    throw new FlareplanError("E_NOT_FOUND", { path: candidateKey, expected: `a candidate of ${d.id}`, allowed: keys, did_you_mean: didYouMean(candidateKey, keys) });
  }
  const content = packetContent(d, c, m);
  const id = packetId(d, c, content);
  return { id, packet: { id, ...content }, responseSchema: z.toJSONSchema(JudgmentsInput.extend({ packet: z.literal(id) })) };
}

/** The decision and candidate of the one current packet with this ID; refused when none or several have it. */
export function findPacket(m: Model, packet: string): { d: Decision; c: DecisionCandidate } {
  // Only the IDs: the answer's JSON Schema is needed for the one packet handed out, never for this lookup.
  const all = m.decisions.flatMap((d) => d.candidates.map((c) => ({ d, c, id: packetId(d, c, packetContent(d, c, m)) })));
  const hits = all.filter((x) => x.id === packet);
  const [hit, ...more] = hits;
  if (!hit) {
    throw new FlareplanError("E_NOT_FOUND", {
      path: "/packet",
      expected: "a packet of a current decision (what it showed may have changed: flareplan review --packet DEC-… builds a new one)",
      got: packet,
      did_you_mean: didYouMean(packet, all.map((x) => x.id)),
    });
  }
  // Possible only when the keys are too long to join and the content digests meet: never a guess at which one.
  if (more.length > 0) {
    const infos = hits.map(({ d, c }): ErrorInfo => ({ code: "E_VALIDATION", path: "/packet", expected: "a packet ID only one candidate's packet has", got: `${d.id}:${c.key}` }));
    throw new FlareplanError("E_VALIDATION", infos[0]!, infos.slice(1));
  }
  return hit;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const quoted = (f: SourceFact, q: string) => norm(q) !== "" && (norm(f.quote).includes(norm(q)) || norm(f.context).includes(norm(q)));

/**
 * FlarePlan's verdict on the agent's judgment, recorded beside it: the agent's own verdict is never rewritten.
 * explain computes it again against the current facts; a fact gone since then reads as not current.
 */
export function acceptance(j: Judgment, c: DecisionCandidate, m: Model): { accepted: boolean; reason: string | null } {
  const facts = j.evidence.flatMap((e) => ("fact" in e ? [{ id: e.fact, quote: e.quote_used }] : []));
  const stale = facts.find((e) => m.facts.get(e.id)?.freshness !== "current");
  if (stale) return { accepted: false, reason: `fact_not_current:${stale.id}` };
  const misquoted = facts.find((e) => e.quote !== undefined && !quoted(m.facts.get(e.id)!, e.quote));
  if (misquoted) return { accepted: false, reason: `quote_not_in_fact:${misquoted.id}` };
  const r = m.requirements.find((x) => x.id === j.about.requirement);
  if (!r) return { accepted: false, reason: "requirement_not_found" };
  if (j.verdict === "supports" && r.input.priority === "must") {
    // Every capability must be backed, each by a fact the catalog ties to it for one of the candidate's products.
    const uncovered = r.input.capabilities.length === 0 ? "none" : r.input.capabilities.find((cap) => !facts.some((e) => tiedFacts(m, c.products, cap).has(e.id)));
    if (uncovered !== undefined) return { accepted: false, reason: `no_capability_fact:${uncovered}` };
  }
  return { accepted: true, reason: null };
}

/**
 * flareplan review --judgments <file> (spec §9.4 steps 2-4): checks the agent's judgments against the packet they
 * answer, records them in the decision beside FlarePlan's acceptance, re-checks and rewrites the ADR. A judgment
 * replaces an earlier one about the same requirement and candidate.
 */
export async function applyJudgments(
  root: StateRoot,
  file: string,
  now: string,
  lang: MadrLang = "en",
): Promise<{ decision: Decision; results: CheckResult[]; actions: Action[]; untrusted: Untrusted[]; adr: string }> {
  const { value, rel } = await readAgentJson(root, file, "a judgments JSON file");
  const input = parseInput(JudgmentsInput, value, rel);
  const m = await loadModel(root, { now });
  const { d, c } = findPacket(m, input.packet);
  const factIds = [...m.facts.keys()];
  const codeKeys = m.code.facts.map((f) => f.key);
  const problems: ErrorInfo[] = [];
  const seen = new Set<string>();
  for (const [i, j] of input.judgments.entries()) {
    const at = `/judgments/${i}`;
    if (j.about.candidate !== c.key) problems.push({ code: "E_VALIDATION", path: `${at}/about/candidate`, expected: "the candidate of this packet", got: j.about.candidate, allowed: [c.key] });
    if (!d.requirements.includes(j.about.requirement)) {
      problems.push({ code: "E_VALIDATION", path: `${at}/about/requirement`, expected: `a requirement of ${d.id}`, got: j.about.requirement, allowed: d.requirements, did_you_mean: didYouMean(j.about.requirement, d.requirements) });
    }
    if (seen.has(j.about.requirement)) problems.push({ code: "E_VALIDATION", path: `${at}/about/requirement`, expected: "one judgment per requirement", got: j.about.requirement });
    seen.add(j.about.requirement);
    for (const [k, e] of j.evidence.entries()) {
      if ("fact" in e && !m.facts.has(e.fact)) {
        problems.push({ code: "E_UNKNOWN_FACT", path: `${at}/evidence/${k}/fact`, expected: "a fact flareplan knows (add new evidence with flareplan sources add)", got: e.fact, did_you_mean: didYouMean(e.fact, factIds) });
      }
      if ("code" in e && !codeKeys.includes(e.code)) {
        problems.push({ code: "E_VALIDATION", path: `${at}/evidence/${k}/code`, expected: "a code key from the current snapshot", got: e.code, did_you_mean: didYouMean(e.code, codeKeys) });
      }
    }
  }
  const [first, ...rest] = problems;
  if (first) throw new FlareplanError(first.code, first, rest);

  const judged = input.judgments.map((j) => ({ ...j, ...acceptance(j, c, m) }));
  const replaced = (x: DecisionJudgment) => x.about.candidate === c.key && seen.has(x.about.requirement);
  // Keyed by requirement, so the same judgments in another order are the same.
  const byRequirement = (js: readonly DecisionJudgment[]) => digest(Object.fromEntries(js.map((j) => [j.about.requirement, j])));
  if (byRequirement(d.judgments.filter(replaced)) === byRequirement(judged)) return { decision: d, ...(await checkAndWriteAdr(root, m, d, lang)) };
  const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d;
  // A human review did not see these judgments: the decision keeps its status, its review goes back to draft.
  const decision = await (await openLedger(root)).write(
    "Decision",
    { ...content, review: "draft", judgments: [...d.judgments.filter((x) => !replaced(x)), ...judged] },
    { expectRevision: revision, actor: "agent", now },
  );
  return { decision, ...(await checkAndWriteAdr(root, m, decision, lang)) };
}
