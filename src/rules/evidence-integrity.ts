import { makeAction, reviewSourceAction } from "../core/actions.ts";
import { ID_MAX } from "../core/ids.ts";
import type { EvidenceRef } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { Action } from "../core/schema/actions.ts";
import type { OpName } from "../core/schema/account.ts";
import type { CheckResult, Decision, DecisionCandidate } from "../core/schema/records.ts";
import { capabilityEvidence, isProjectCapability } from "../discover/catalog.ts";
import { goneNotSelectedCode, notExaminedFile } from "./heuristic-support.ts";
import { coverageAction } from "./snapshot-coverage.ts";
import { result, type Rule } from "./types.ts";

type Ref = { fact: string } | { code: string } | { observation: string };

// Claim observations are written `<SNAP id>:<resource type>/<id or name>`; the ID part follows the ID grammar.
const OBSERVATION = /^(SNAP-[a-z0-9]+(?:-[a-z0-9]+){0,7}):([a-z0-9_]+)\/(.+)$/;

function refsOf(d: Decision): Ref[] {
  return [...d.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence)), ...d.judgments.flatMap((j) => j.evidence)];
}

function supportFacts(d: Decision, candidate: DecisionCandidate, requirement: string): Set<string> | undefined {
  const claims = candidate.claims.filter(c => c.about === requirement && c.verdict === "supports");
  const judgments = d.judgments.filter(j => j.about.candidate === candidate.key && j.about.requirement === requirement && j.accepted && j.verdict === "supports");
  const supports = [...claims, ...judgments];
  if (supports.length === 0) return undefined;
  return new Set(supports.flatMap(s => s.evidence.flatMap(e => "fact" in e ? [e.fact] : [])));
}

/** A citation can remain current after the reviewer withdraws its relationship to the selected product. */
function uncoveredCapabilities(m: Model, d: Decision): Action[] {
  const selected = d.candidates.find(c => c.key === d.selected);
  if (!selected) return [];
  return m.requirements.flatMap(req => {
    if (req.input.priority !== "must" || !d.requirements.includes(req.id)) return [];
    const cited = supportFacts(d, selected, req.id);
    if (!cited) return [];
    return [...new Set(req.input.capabilities)].flatMap(capability => {
      const rows = capabilityEvidence(m, selected.products, capability);
      const project = isProjectCapability(capability);
      if (!project && rows.length === 1) return [];
      if (rows.every(row => row.fact_ids.some(id => cited.has(id)))) return [];
      return [makeAction(`evidence.integrity:${d.id}:${req.id}:${capability}`, {
        kind: "review_decision", actor: "either", blocking: [d.id, req.id],
        template: project ? "selected_project_capability_unverified" : "selected_dependency_unverified",
        params: { decision: d.id, requirement: req.id, capability },
        argv: ["discover", req.id, "--offline"],
        options: [project
          ? "Have a reviewer link a verified fact with catalog link, then cite it in the selected option. Alternatively, update the proposal and review the revised decision."
          : "Check the required products in the discovery result. Revise the candidate and its citations or withdraw the support claim, then review the proposal."],
        doneWhen: "The selected option cites evidence for the capability and each required product, or the revised decision withdraws its support claim.",
      })];
    });
  });
}

/** The listing that fills each resource type, and the fields that identify one (what `inspect` prints for it). */
const TYPES: Record<string, { op: OpName; ids: string[] }> = {
  worker: { op: "workers.list", ids: ["name"] },
  worker_bindings: { op: "workers.settings", ids: ["worker"] },
  kv_namespace: { op: "kv.namespaces.list", ids: ["id", "title"] },
  d1_database: { op: "d1.databases.list", ids: ["id", "name"] },
  r2_bucket: { op: "r2.buckets.list", ids: ["name"] },
  queue: { op: "queues.list", ids: ["id", "name"] },
  do_namespace: { op: "do.namespaces.list", ids: ["id", "name"] },
};

type Seen = { state: "found" | "absent" } | { state: "other_snapshot" } | { state: "partial"; action: Action };

function reviseObservation(d: Decision, snapshot: string, template: string, goal: string): Action {
  return makeAction(`evidence.integrity:${d.id}:${template}`, {
    kind: "resolve_conflict",
    actor: "agent",
    blocking: [d.id],
    template,
    params: { existing: d.id, expect_revision: d.revision },
    argv: ["review", "<proposal.json>", "--rebase"],
    doneWhen: `Edit the original proposal or create an update with the decision's key, candidates and selection. Set decision.existing to ${d.id} and decision.expect_revision to the current revision. ${goal} Review the proposal against ${snapshot}.`,
  });
}

/**
 * Only the current snapshot's contents are kept, so an observation naming another snapshot cannot be checked. Absent
 * from the cited snapshot counts only when that snapshot's listing for the type was complete (spec §8.2); a resource
 * the listing did show is found whatever its status.
 */
function observation(m: Model, d: Decision, text: string): Seen {
  const o = OBSERVATION.exec(text);
  const t = o && Object.hasOwn(TYPES, o[2]!) ? TYPES[o[2]!] : undefined; // `constructor` and `__proto__` are not types
  if (!o || !t) return { state: "absent" }; // it cannot name anything
  const account = m.account;
  if (!account || account.id !== o[1]) return { state: "other_snapshot" };
  const found = account.resources.some((r) => r.type === o[2] && t.ids.some((k) => (r as Record<string, unknown>)[k] === o[3]));
  if (found) return { state: "found" };
  // An R2 observation has a name but no jurisdiction. Even a complete listing covers just one jurisdiction.
  if (t.op === "r2.buckets.list") {
    return { state: "partial", action: reviseObservation(d, account.id, "r2_observation_unverified",
      "Verify the bucket in its jurisdiction. Cite an observation actually present in the current snapshot, or revise the affected claims and cite other verifiable evidence.") };
  }
  const ops = account.operations.filter((c) => c.op === t.op && (t.op !== "workers.settings" || c.target === o[3]));
  const incomplete = ops.find((c) => c.status !== "complete");
  if (ops.length > 0 && !incomplete) return { state: "absent" };
  if (t.op === "workers.settings") {
    return { state: "partial", action: reviseObservation(d, account.id, "worker_settings_observation_unverified",
      "Verify settings for the cited Worker and cite evidence the check can verify, or revise the affected claims.") };
  }
  return { state: "partial", action: coverageAction(t.op, incomplete, account.cf_version) };
}

function toEvidence(ref: Ref): EvidenceRef[] {
  if ("fact" in ref) return [{ type: "fact", id: ref.fact }];
  if ("code" in ref) return [{ type: "code", key: ref.code }];
  const o = OBSERVATION.exec(ref.observation);
  return o && o[1]!.length <= ID_MAX ? [{ type: "observation", snapshot: o[1]!, resource: `${o[2]}/${o[3]}`.slice(0, 200) }] : [];
}

export const evidenceIntegrity: Rule = {
  id: "evidence.integrity",
  summary:
    "Checks a decision's citations and the selected option's evidence for project capabilities and required integrations in must requirements. Unverified evidence is unknown. A missing reference fails except for previously resolved code used only by an option that was not selected.",
  version: 20,
  kind: "deterministic",
  maturity: "reviewed",
  products: [],
  sources: [],
  limitations: [
    "An observation is checked only against the current account snapshot; one that names another snapshot, or any when none is loaded, is unknown, never fail.",
    "An observation of a resource the snapshot lacks fails only when that listing was complete; a denied, partial or skipped listing is unknown.",
    "A Worker settings listing covers its named Worker. An unmatched R2 observation is unknown because the reference does not specify a jurisdiction.",
    "A code key whose file the code scan could not examine is unknown, never fail.",
    "A code key that only the claims of candidates not selected cite, and that resolved when the decision was recorded, is not counted when the code scan no longer finds it and has not recorded its file as skipped: implementing the decision removes such code. That includes a file the scan no longer reaches from the entrypoint, so a key in code still bundled through an import the scan does not follow (a bare-specifier alias) is not counted either. The message lists such keys, and a decision that cites nothing else is unknown. A key only a judgment cites has no recorded digest, so it still fails.",
    "A quotation whose context changed stays unknown until a person reviews it, even when the page still contains the quotation.",
    "A cited fact a person set aside for another (facts resolve) is unknown with an Action to cite the kept fact instead, or a current fact once the kept one can no longer be cited: a sync never makes it current.",
    "A selected option supporting a must requirement with a project-specific capability needs a cited fact linked to that capability for one of its products. Losing the last such link makes its evidence unknown.",
    "A selected option that relies on a required integration must cite the primary capability and the role of every required product in the same candidate.",
  ],
  reads: ["decisions", "facts", "code", "account", "requirements", "catalog"],
  evaluate(m: Model): CheckResult[] {
    const codeKeys = new Set(m.code.facts.map((f) => f.key));
    return m.decisions.map((d) => {
      const refs = refsOf(d);
      const capabilityActions = uncoveredCapabilities(m, d);
      const gone = goneNotSelectedCode(m, d);
      const goneCited: string[] = [];
      let missing = 0;
      const missingFacts: string[] = [];
      const missingCode: string[] = [];
      const missingObs: string[] = [];
      const notCurrent: string[] = [];
      const review = new Set<string>();
      const retired: string[] = [];
      const setAside: string[] = [];
      let otherSnapshot = 0; // cites a snapshot that is not the one loaded, or none is
      const partial: Action[] = []; // the listing cannot establish whether the resource is absent
      const notScanned: string[] = [];
      for (const ref of refs) {
        if ("fact" in ref) {
          const f = m.facts.get(ref.fact);
          if (!f) {
            missing++;
            missingFacts.push(ref.fact);
          } else if (f.retired) {
            retired.push(ref.fact);
          } else if (f.set_aside) {
            // A person kept another fact over this one, and it stays stale for good: a sync can never make it current,
            // so the decision has to cite the fact that was kept, or drop the claim.
            setAside.push(ref.fact);
          } else if (f.freshness !== "current") {
            notCurrent.push(ref.fact);
          } else if (f.needs_review) {
            review.add(ref.fact);
          }
        } else if ("code" in ref) {
          if (!codeKeys.has(ref.code)) {
            // A file the scan skipped says nothing about its keys: unknown, never absent.
            const file = notExaminedFile(m, ref.code);
            if (file !== null) notScanned.push(file);
            else if (gone.has(ref.code)) goneCited.push(ref.code);
            else {
              missing++;
              missingCode.push(ref.code);
            }
          }
        } else {
          // Absent from the very snapshot the claim cites means the claim names a resource that is not there.
          const seen = observation(m, d, ref.observation);
          if (seen.state === "absent") {
            missing++;
            const o = OBSERVATION.exec(ref.observation);
            missingObs.push(o && Object.hasOwn(TYPES, o[2]!) ? o[2]! : "malformed");
          }
          else if (seen.state === "other_snapshot") otherSnapshot++;
          else if (seen.state === "partial") partial.push(seen.action);
        }
      }
      // What the scan found, and no more: a file it no longer reaches may still hold the key.
      const goneKeys = [...new Set(goneCited)];
      const goneNote =
        goneKeys.length > 0 ? ` ${goneKeys.length} code keys that only candidates not selected cite, and that resolved when the decision was recorded, are not found by the code scan: ${goneKeys.slice(0, 5).join(", ")}.` : "";
      const firstUnfresh = notCurrent[0] ?? retired[0] ?? setAside[0];
      const base = {
        subject: d.id,
        freshness: firstUnfresh !== undefined ? m.facts.get(firstUnfresh)!.freshness : ("current" as const),
        provenance: "observed" as const,
        evidence: refs.flatMap(toEvidence),
        scope: { examined: [`decision ${d.id}`, `code snapshot ${m.code.id}`], not_examined: m.code.scope.not_examined },
      };
      if (missing > 0) {
        // The keys set aside as gone are counted in the first sentence: a long list of missing keys may be cut at the
        // message's limit, and only their names may go, never the fact that they were set aside.
        const setAsideGone = goneKeys.length > 0 ? `, and ${goneKeys.length} code keys only candidates not selected cite are not found by the code scan` : "";
        const parts = [`${missing} of ${refs.length} evidence references do not resolve${setAsideGone}.`];
        if (missingFacts.length > 0) parts.push(`Missing facts: ${[...new Set(missingFacts)].slice(0, 5).join(", ")}.`);
        if (missingCode.length > 0) parts.push(`Missing code: ${[...new Set(missingCode)].slice(0, 5).join(", ")}.`);
        if (missingObs.length > 0) parts.push(`Missing observations (${missingObs.length}): ${[...new Set(missingObs)].slice(0, 5).join(", ")}.`);
        if (goneKeys.length > 0) parts.push(`Not found, cited only by candidates not selected: ${goneKeys.slice(0, 5).join(", ")}.`);
        return result(evidenceIntegrity, {
          ...base,
          status: "fail",
          severity: "high",
          message: parts.join(" "),
          actions: capabilityActions,
        });
      }
      // Nothing cited means nothing was checked, which is not the same as every reference resolving.
      if (refs.length === 0) {
        return result(evidenceIntegrity, {
          ...base,
          status: "unknown",
          severity: "medium",
          message: "The decision cites no evidence, so there is nothing to check.",
          actions: [
            ...capabilityActions,
            makeAction(`evidence.integrity:${d.id}:none`, {
              kind: "ask_user",
              actor: "user",
              blocking: [d.id],
              template: "decision_no_evidence",
              params: { decision: d.id },
              argv: ["check"],
              doneWhen: `${d.id} cites at least one fact, code key or observation`,
            }),
          ],
        });
      }
      // Nor does citing only keys the scan no longer finds (goneNotSelectedCode): none of the references resolves.
      if (goneCited.length === refs.length) {
        return result(evidenceIntegrity, {
          ...base,
          status: "unknown",
          severity: "medium",
          message: `0 of ${refs.length} evidence references resolve.${goneNote}`,
          actions: [
            ...capabilityActions,
            makeAction(`evidence.integrity:${d.id}:no-live-evidence`, {
              kind: "ask_user",
              actor: "user",
              blocking: [d.id],
              template: "decision_no_live_evidence",
              params: { decision: d.id },
              argv: ["check"],
              doneWhen: `${d.id} cites at least one fact, code key or observation that resolves`,
            }),
          ],
        });
      }
      const actions = [
        ...capabilityActions,
        ...[...review].map(id => reviewSourceAction(id, [d.id])),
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
        ...[...new Set(retired)].map((id) =>
          makeAction(`evidence.integrity:${d.id}:retired:${id}`, {
            kind: "resolve_conflict",
            actor: "agent",
            blocking: [d.id],
            template: "fact_retired",
            params: { existing: d.id, expect_revision: d.revision, fact: id },
            argv: ["review", "<proposal.json>", "--rebase"],
            doneWhen: `Edit the original proposal or create an update with the decision's key, candidates and selection. Set decision.existing to ${d.id} and decision.expect_revision to the current revision. Replace or remove retired fact ${id}, then review the proposal.`,
          }),
        ),
        ...[...new Set(setAside)].map((id) => {
          const kept = m.facts.get(id)!.set_aside!.kept;
          // The kept fact may have gone stale, been retired or been set aside since: citing it would fail the next check.
          const k = m.facts.get(kept);
          const citable = k !== undefined && k.freshness === "current" && !k.needs_review && !k.retired && !k.set_aside;
          return makeAction(`evidence.integrity:${d.id}:set-aside:${id}`, {
            kind: "resolve_conflict",
            actor: "agent",
            blocking: [d.id],
            template: "fact_set_aside",
            params: { existing: d.id, expect_revision: d.revision, fact: id, ...(citable ? { kept } : {}) },
            argv: ["review", "<proposal.json>", "--rebase"],
            doneWhen: `Edit the original proposal or create an update with the decision's key, candidates and selection. Set decision.existing to ${d.id} and decision.expect_revision to the current revision. Replace set-aside fact ${id} with ${citable ? "the fact that was kept" : "a current fact"}, or remove the claim, then review the proposal.`,
          });
        }),
        ...[...new Map(partial.map((a) => [a.id, a])).values()],
        ...(notScanned.length > 0
          ? [
              makeAction(`evidence.integrity:${d.id}:unexamined`, {
                kind: "ask_user",
                actor: "user",
                blocking: [d.id],
                template: "code_not_examined",
                params: { decision: d.id, count: notScanned.length },
                argv: ["check"],
                doneWhen: `${[...new Set(notScanned)].slice(0, 3).join(", ")} is examined by the code scan`.slice(0, 300),
              }),
            ]
          : []),
        // The cited snapshot was replaced by a newer one (its ID follows its content), so inspecting again cannot bring it back.
        ...(otherSnapshot > 0 && m.account
          ? [
              reviseObservation(d, m.account.id, "observation_other_snapshot",
                "Replace the old observation references with observations verified in the current snapshot. Have the updated claims judged again if the decision previously had judgments."),
            ]
          : []),
        ...(otherSnapshot > 0 && !m.account
          ? [
              makeAction(`evidence.integrity:${d.id}:observation`, {
                kind: "refresh_snapshot",
                actor: "agent",
                blocking: [d.id],
                template: "observation_unverified",
                params: { decision: d.id, count: otherSnapshot },
                argv: ["inspect", "--account"],
                doneWhen: "an account snapshot is loaded",
              }),
            ]
          : []),
      ];
      if (actions.length > 0) {
        const factSummary = [
          `${notCurrent.length} cited facts are not current`,
          ...(review.size ? [`${review.size} cited facts need review`] : []),
          ...(retired.length > 0 ? [`${retired.length} cited facts are retired`] : []),
          ...(setAside.length > 0 ? [`${setAside.length} cited facts were set aside for another`] : []),
        ].join(", ");
        const issues = [];
        if (capabilityActions.length) issues.push("The selected candidate lacks a product or citation needed for a required capability.");
        if (actions.length > capabilityActions.length) issues.push(`${factSummary}, ${otherSnapshot + partial.length} observations cannot be checked against the account snapshot and ${notScanned.length} code keys are in files the scan did not examine.${goneNote}`);
        return result(evidenceIntegrity, {
          ...base,
          status: "unknown",
          severity: "high",
          message: issues.join(" "),
          actions,
        });
      }
      const resolved = goneKeys.length > 0 ? `${refs.length - goneCited.length} of ${refs.length} evidence references resolve.${goneNote}` : `All ${refs.length} evidence references resolve.`;
      return result(evidenceIntegrity, { ...base, status: "pass", severity: "info", message: resolved, actions: [] });
    });
  },
};
