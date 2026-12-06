import { makeAction } from "../core/actions.ts";
import { ID_MAX } from "../core/ids.ts";
import type { EvidenceRef } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult, Decision } from "../core/schema/records.ts";
import { result, type Rule } from "./types.ts";

type Ref = { fact: string } | { code: string } | { observation: string };

// Claim observations are written `<SNAP id>:<resource type>/<id or name>`; the ID part follows the ID grammar.
const OBSERVATION = /^(SNAP-[a-z0-9]+(?:-[a-z0-9]+){0,7}):([a-z_]+)\/(.+)$/;

function refsOf(d: Decision): Ref[] {
  return [...d.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence)), ...d.judgments.flatMap((j) => j.evidence)];
}

/** Found only against the current snapshot: an older snapshot's contents are not kept. */
function observed(m: Model, text: string): boolean {
  const o = OBSERVATION.exec(text);
  if (!o || !m.account) return false;
  const [, , type, name] = o;
  return m.account.resources.some((r) => r.type === type && Object.values(r).some((v) => v === name));
}

function toEvidence(ref: Ref): EvidenceRef[] {
  if ("fact" in ref) return [{ type: "fact", id: ref.fact }];
  if ("code" in ref) return [{ type: "code", key: ref.code }];
  const o = OBSERVATION.exec(ref.observation);
  return o && o[1]!.length <= ID_MAX ? [{ type: "observation", snapshot: o[1]!, resource: `${o[2]}/${o[3]}`.slice(0, 200) }] : [];
}

export const evidenceIntegrity: Rule = {
  id: "evidence.integrity",
  version: 1,
  kind: "deterministic",
  maturity: "reviewed",
  products: [],
  sources: [],
  limitations: [
    "Task 6 slice: an observation is checked only against the current account snapshot and is unknown, never fail, when absent.",
  ],
  reads: ["decisions", "facts", "code", "account"],
  evaluate(m: Model): CheckResult[] {
    const codeKeys = new Set(m.code.facts.map((f) => f.key));
    return m.decisions.map((d) => {
      const refs = refsOf(d);
      const missing: string[] = [];
      const notCurrent: string[] = [];
      let unobserved = 0;
      for (const ref of refs) {
        if ("fact" in ref) {
          const f = m.facts.get(ref.fact);
          if (!f) missing.push(ref.fact);
          else if (f.freshness !== "current") notCurrent.push(ref.fact);
        } else if ("code" in ref) {
          if (!codeKeys.has(ref.code)) missing.push(ref.code);
        } else if (!observed(m, ref.observation)) unobserved++;
      }
      const base = {
        subject: d.id,
        freshness: notCurrent.length > 0 ? m.facts.get(notCurrent[0]!)!.freshness : ("current" as const),
        provenance: "observed" as const,
        evidence: refs.flatMap(toEvidence),
        scope: { examined: [`decision ${d.id}`, `code snapshot ${m.code.id}`], not_examined: m.code.scope.not_examined },
      };
      if (missing.length > 0) {
        return result(evidenceIntegrity, {
          ...base,
          status: "fail",
          severity: "high",
          message: `${missing.length} of ${refs.length} evidence references do not resolve: ${missing.slice(0, 5).join(", ")}`.slice(0, 500),
          actions: [],
        });
      }
      const actions = [
        ...notCurrent.map((id) =>
          makeAction(`evidence.integrity:${id}`, {
            kind: "fetch_source",
            actor: "agent",
            blocking: [d.id],
            template: "fact_not_current",
            params: { fact: id },
            argv: ["sources", "sync"],
            doneWhen: `${id} is current`,
          }),
        ),
        ...(unobserved > 0
          ? [
              makeAction(`evidence.integrity:${d.id}:observation`, {
                kind: "refresh_snapshot",
                actor: "agent",
                blocking: [d.id],
                template: "observation_unverified",
                params: { decision: d.id, count: unobserved },
                argv: ["inspect", "--account"],
                doneWhen: "every observation the decision cites is in the current account snapshot",
              }),
            ]
          : []),
      ];
      if (actions.length > 0) {
        return result(evidenceIntegrity, {
          ...base,
          status: "unknown",
          severity: "high",
          message: `${notCurrent.length} cited facts are not current and ${unobserved} observations are not in the current account snapshot.`,
          actions,
        });
      }
      return result(evidenceIntegrity, { ...base, status: "pass", severity: "info", message: `All ${refs.length} evidence references resolve.`, actions: [] });
    });
  },
};
