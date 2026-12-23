import { plainLinkMarker } from "../collect/sources/markdown.ts";
import type { Judgment } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { Decision, DecisionCandidate, DecisionJudgment, SourceFact } from "../core/schema/records.ts";
import { capabilityEvidence } from "../discover/catalog.ts";

const norm = (s: string) => plainLinkMarker(s).replace(/\s+/g, " ").trim();
const quoted = (f: SourceFact, q: string) => norm(q) !== "" && (norm(f.quote).includes(norm(q)) || norm(f.context).includes(norm(q)));

/**
 * FlarePlan's verdict on the agent's judgment, recorded beside it: the agent's own verdict is never rewritten.
 * explain computes it again against the current facts; a fact gone since then reads as not current.
 */
export function acceptance(j: Judgment, c: DecisionCandidate, m: Model): { accepted: boolean; reason: string | null } {
  if (j.evidence.some(e => "code" in e && !m.code.facts.some(f => f.key === e.code))) {
    return { accepted: false, reason: "code_not_verified" };
  }
  const facts = j.evidence.flatMap((e) => ("fact" in e ? [{ id: e.fact, quote: e.quote_used }] : []));
  const stale = facts.find(e => {
    const fact = m.facts.get(e.id);
    return fact?.freshness !== "current" || fact.retired || fact.set_aside;
  });
  if (stale) return { accepted: false, reason: `fact_not_current:${stale.id}` };
  const pending = facts.find(e => m.facts.get(e.id)?.needs_review);
  if (pending) return { accepted: false, reason: `fact_needs_review:${pending.id}` };
  const misquoted = facts.find((e) => e.quote !== undefined && !quoted(m.facts.get(e.id)!, e.quote));
  if (misquoted) return { accepted: false, reason: `quote_not_in_fact:${misquoted.id}` };
  const r = m.requirements.find((x) => x.id === j.about.requirement);
  if (!r) return { accepted: false, reason: "requirement_not_found" };
  if (j.verdict === "supports" && r.input.priority === "must") {
    const cited = new Set(facts.map(f => f.id));
    const rows = r.input.capabilities.flatMap(cap => capabilityEvidence(m, c.products, cap));
    const uncovered = rows.length === 0 ? "none" : rows.find(row => !row.fact_ids.some(id => cited.has(id)))?.capability;
    if (uncovered !== undefined) return { accepted: false, reason: `no_capability_fact:${uncovered}` };
  }
  return { accepted: true, reason: null };
}

/** Reconsider recorded acceptances only. A previously refused judgment must be resubmitted. */
export function currentAcceptance(j: DecisionJudgment, d: Decision, m: Model) {
  if (!j.accepted) return { accepted: false, reason: j.reason };
  const candidate = d.candidates.find(c => c.key === j.about.candidate);
  return candidate ? acceptance(j, candidate, m) : { accepted: false, reason: "candidate_not_found" };
}
