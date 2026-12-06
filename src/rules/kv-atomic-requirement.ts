import { makeAction } from "../core/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { ATOMIC_CAPS, codeScope, factRefs, MAX_REFS, notExaminedFile, withProof } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

export const kvAtomicRequirement: Rule = {
  id: "kv.atomic-requirement",
  version: 4,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["kv"],
  sources: ["SF-kv-no-atomic", "SF-kv-last-write-wins", "SF-kv-same-key-1ps"],
  limitations: [
    "Only requirements linked with links.code are judged; an unlinked requirement gets a link_code action, never a verdict.",
    "The documentation says KV is not suited to this, so the fail is worded as a poor fit, not as a proven race.",
    "The finding rests on a documented limit, so a passing test does not turn it into a pass.",
  ],
  reads: ["requirements", "code", "decisions"],
  evaluate(m: Model): CheckResult[] {
    const rule = kvAtomicRequirement;
    const rtw = m.code.facts.filter((f) => f.kind === "kv.read-then-write");
    if (rtw.length === 0) return [];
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
        // A dangling link next to a known one needs no action of its own: nothing can remove it, and the linked key is judged.
        for (const key of hit) linked.set(key, [...(linked.get(key) ?? []), req.id]);
        continue;
      }
      // A link to code that is gone (a rename) is not "other code": it needs a new link.
      const dangling = links.filter((k) => !known.has(k) && notExaminedFile(m, k) === null);
      // A link into a file the scan skipped may be the very read-then-write, so it is not "other code" either.
      const unexamined = [...new Set(links.filter((k) => !known.has(k) && notExaminedFile(m, k) !== null).map((k) => notExaminedFile(m, k)!))];
      if (dangling.length === 0 && unexamined.length === 0 && links.length > 0) continue; // linked to other code (for example D1), which this rule does not judge
      const evidence = rtw.slice(0, MAX_REFS).map((f) => ({ type: "code" as const, key: f.key }));
      if (dangling.length === 0 && unexamined.length > 0) {
        out.push(
          result(rule, {
            subject: req.id,
            status: "unknown",
            freshness: "current",
            provenance: "inferred",
            severity: "high",
            message: "This requirement needs a single winner, and the code has a KV read-then-write, but the code the requirement links to was not examined by the code scan, so FlarePlan cannot say whether they are related.",
            evidence,
            scope,
            actions: [
              makeAction(`${rule.id}:${req.id}:unexamined`, {
                kind: "ask_user",
                actor: "user",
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
      out.push(
        result(rule, {
          subject: req.id,
          status: "unknown",
          freshness: "current",
          provenance: "inferred",
          severity: "high",
          message:
            dangling.length > 0
              ? "This requirement needs a single winner, and the code has a KV read-then-write, but a code link of the requirement no longer matches any code, so FlarePlan cannot say whether they are related."
              : "This requirement needs a single winner, and the code has a KV read-then-write, but the requirement is not linked to any code, so FlarePlan cannot say whether they are related.",
          evidence,
          scope,
          actions: [
            makeAction(`${rule.id}:${req.id}`, {
              kind: "link_code",
              actor: "agent",
              template: "requirement_unlinked",
              argv: ["req", "link", req.id, "--code", "<code-key>"],
              options: rtw.slice(0, MAX_REFS).map((f) => f.key),
              doneWhen: `${req.id} links to the code that decides the winner`,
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
