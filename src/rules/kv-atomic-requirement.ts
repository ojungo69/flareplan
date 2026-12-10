import { makeAction } from "../core/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { linkCodeAction, requirementFile } from "../protocol/requirements.ts";
import { ATOMIC_CAPS, codeScope, factRefs, MAX_REFS, notExaminedFile, withProof } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

export const kvAtomicRequirement: Rule = {
  id: "kv.atomic-requirement",
  summary:
    "A requirement that needs a single winner is not implemented as a KV read followed by a write, which Workers KV cannot make atomic.",
  version: 25,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["kv"],
  sources: ["SF-kv-no-atomic", "SF-kv-last-write-wins", "SF-kv-same-key-1ps"],
  limitations: [
    "Only requirements linked with links.code are judged; an unlinked requirement gets a link_code action, never a verdict.",
    "The documentation says KV is not suited to this, so the fail is worded as a poor fit, not as a proven race.",
    "The finding rests on a documented limit, so a passing test does not turn it into a pass.",
  ],
  reads: ["requirements", "code", "decisions", "obligation_tests"],
  evaluate(m: Model): CheckResult[] {
    const rule = kvAtomicRequirement;
    // No read-then-write in the scan does not end the check: a linked file the scan skipped may hold one.
    const rtw = m.code.facts.filter((f) => f.kind === "kv.read-then-write");
    const rtwKeys = new Set(rtw.map((f) => f.key));
    const known = new Set(m.code.facts.map((f) => f.key));
    const scope = codeScope(m);
    const out: CheckResult[] = [];
    // One result per linked key, so (rule, subject) stays unique however many requirements link it.
    const linked = new Map<string, string[]>();
    for (const req of m.requirements) {
      if (!req.input.capabilities.some((c) => ATOMIC_CAPS.has(c))) continue;
      const links = req.input.links?.code ?? [];
      const hit = links.filter((k) => rtwKeys.has(k));
      if (hit.length > 0) {
        for (const key of hit) linked.set(key, [...(linked.get(key) ?? []), req.id]);
        continue;
      }
      const current = links.filter((k) => known.has(k));
      const hasCurrentLink = current.length > 0;
      // Linking the replacement at the same file and symbol resolves a stale link after a change of fact kind.
      const location = (key: string) => key.slice(key.indexOf(":") + 1);
      const replacements = new Set(current.map(location));
      const unmatched = links.filter((k) => !known.has(k) && !replacements.has(location(k)));
      if (hasCurrentLink && unmatched.length === 0) continue;
      const unexamined = [...new Set(unmatched.map((k) => notExaminedFile(m, k)).filter((f) => f !== null))];
      const candidates = rtw.slice(0, MAX_REFS);
      const evidence = candidates.map((f) => ({ type: "code" as const, key: f.key }));
      if (unexamined.length > 0) {
        out.push(
          result(rule, {
            subject: req.id,
            status: "unknown",
            freshness: "current",
            provenance: "inferred",
            severity: "high",
            message: rtw.length > 0
              ? "This requirement needs a single winner, and the code has a KV read-then-write. The scan skipped at least one file linked by the requirement, so FlarePlan cannot say whether that link is related to the KV pattern."
              : "This requirement needs a single winner. The scan skipped at least one file linked by the requirement, so FlarePlan cannot say whether the linked code is a KV read-then-write.",
            evidence,
            scope,
            actions: [
              makeAction(`${rule.id}:${req.id}:unexamined`, {
                kind: "ask_user",
                actor: "user",
                blocking: [req.id],
                template: "code_not_examined",
                params: { requirement: req.id, count: unexamined.length },
                argv: ["check"],
                doneWhen: `${unexamined.slice(0, 3).join(", ")} is examined by the code scan`.slice(0, 300),
              }),
            ],
          }),
        );
        continue;
      }
      // With no read-then-write in a scan that examined the linked files, there is nothing to link or judge.
      if (rtw.length === 0) continue;
      // When every link is unmatched, the replacement may use a different product. Use the same candidates as next.
      const replacement = unmatched.length > 0 && !hasCurrentLink ? linkCodeAction(req, m.code) : null;
      out.push(
        result(rule, {
          subject: req.id,
          status: "unknown",
          freshness: "current",
          provenance: "inferred",
          severity: "high",
          message:
            unmatched.length > 0
              ? "This requirement needs a single winner, and the scan found a KV read-then-write. A recorded link has no matching key in this scan, so FlarePlan cannot say whether it refers to the KV code."
              : "This requirement needs a single winner, and the code has a KV read-then-write, but the requirement is not linked to any code, so FlarePlan cannot say whether they are related.",
          evidence,
          scope,
          actions: [
            replacement ?? makeAction(`${rule.id}:${req.id}`, {
              kind: "link_code",
              actor: "agent",
              template: hasCurrentLink ? "requirement_link_needs_repair" : "requirement_unlinked",
              argv: ["req", "link", req.id, "--code", "<code-key>"],
              options: candidates.map((f) => f.key),
              doneWhen: hasCurrentLink
                ? `Link the KV read-then-write if it decides the winner, or remove the obsolete keys from links.code in ${requirementFile(req.input.key)}`
                : `${req.id} links to the code that decides the winner`,
            }),
          ],
        }),
      );
    }
    for (const [key, reqs] of linked) {
      out.push(
        withProof(rule, m, {
          kind: "concurrent-claims",
          subject: key,
          forReq: reqs[0]!,
          status: "fail",
          severity: "high",
          // Three requirement IDs (at most 64 characters each) keep the message within its 500-character limit.
          message: `A requirement that needs a single winner is linked to a KV read-then-write. KV documents no atomic operation and last-write-wins, so it is a poor fit for this requirement. Linked from: ${reqs.slice(0, 3).join(", ")}${reqs.length > 3 ? ` and ${reqs.length - 3} more` : ""}.`,
          evidence: [{ type: "code", key }, ...factRefs("SF-kv-no-atomic", "SF-kv-last-write-wins")],
          scope,
          canPass: false,
        }),
      );
    }
    return out;
  },
};
