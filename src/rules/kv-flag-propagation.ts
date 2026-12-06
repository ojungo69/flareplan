import { makeAction } from "../core/actions.ts";
import type { CodeFact } from "../core/schema/code.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { codeScope, factRefs, withProof } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

// The documentation gives a usual lower bound and no upper bound, so no message here states a worst case.
const USUAL = "KV changes usually take 60 seconds or more to be seen everywhere, and there is no documented maximum.";
const USUAL_SECONDS = 60;

/**
 * The cache time in seconds when the code names a var that the config gives as digits; null when unknown. The same
 * code runs in every environment with that environment's value, so the longest one is the one that can break a limit.
 */
function cacheSeconds(m: Model, f: Extract<CodeFact, { kind: "kv.flag-read" }>): number | null {
  const values = (m.config?.environments ?? []).flatMap((env) =>
    env.bindings.flatMap((b) => {
      if (b.type !== "var" || b.kept_value === null || !/^\d+$/.test(b.kept_value)) return [];
      const value = Number(b.kept_value);
      if (b.name === f.cache_ttl_var && value >= 30) return [value];
      return b.name === f.cache_ms_var || b.name === f.cache_ttl_ms_var && value >= 30000 ? [value / 1000] : [];
    }),
  );
  return values.length > 0 ? Math.max(...values) : null;
}

export const kvFlagPropagation: Rule = {
  id: "kv.flag-propagation",
  version: 6,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["kv"],
  sources: ["SF-kv-eventual-60s"],
  limitations: [
    "The documentation states no maximum propagation time, so this rule never states a worst case; only a measurement can show how long it took.",
    "The cache time is known only when the code names a var whose config value is digits, in milliseconds or in seconds for KV cacheTtl.",
    "A fail needs a requirement linked with links.code to the flag read and a limit shorter than the usual time plus the cache time.",
    "A test can show the duration of a measured change after a person reviews the measurement and its assertions.",
  ],
  reads: ["requirements", "code", "config", "decisions", "obligation_tests"],
  evaluate(m: Model): CheckResult[] {
    const scope = codeScope(m);
    const out: CheckResult[] = [];
    for (const f of m.code.facts) {
      if (f.kind !== "kv.flag-read") continue;
      const limits = m.requirements.flatMap((r) => {
        const max = r.input.semantics.max_propagation_seconds;
        return typeof max === "number" && r.input.links?.code?.includes(f.key) ? [{ id: r.id, max }] : [];
      });
      const tightest = limits.sort((a, b) => a.max - b.max)[0];
      const cache = cacheSeconds(m, f);
      // With an unknown cache time only the usual 60 seconds is certain, so a limit above it stays unknown.
      const tooShort = tightest !== undefined && tightest.max < USUAL_SECONDS + (cache ?? 0);
      const cacheNote = f.cache_ms_var === null && f.cache_ttl_var === undefined && f.cache_ttl_ms_var === undefined ? " The code has no cache time that FlarePlan could find." : cache === null ? " The cache time in the code could not be resolved." : " The code also caches the flag for its own time.";
      const evidence = [{ type: "code" as const, key: f.key }, ...factRefs("SF-kv-eventual-60s")];
      if (tooShort) {
        out.push(result(kvFlagPropagation, {
          subject: f.key,
          status: "fail",
          freshness: "current",
          provenance: "inferred",
          severity: "medium",
          message: `${USUAL} The linked requirement allows less than the usual time plus the code's own cache time.${cacheNote}`,
          evidence,
          scope,
          actions: [makeAction(`kv.flag-propagation:${f.key}:design`, {
            kind: "ask_user",
            actor: "user",
            blocking: [tightest.id],
            template: "flag_propagation_design_limit",
            argv: ["check"],
            doneWhen: "the implementation uses a different mechanism for this flag, or the approved requirement and cache time no longer yield a limit below the documented usual delay plus the cache time",
          })],
        }));
        continue;
      }
      out.push(
        withProof(kvFlagPropagation, m, {
          kind: "propagation-measure",
          subject: f.key,
          ...(tightest ? { forReq: tightest.id, maxSeconds: tightest.max } : {}),
          status: "unknown",
          severity: "medium",
          message: `${USUAL} A requirement limit cannot be confirmed without measuring.${cacheNote}`,
          evidence,
          scope,
        }),
      );
    }
    return out;
  },
};
