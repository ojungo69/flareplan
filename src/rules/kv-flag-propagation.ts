import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { codeScope, factRefs, withProof } from "./heuristic-support.ts";
import type { Rule } from "./types.ts";

// The documentation gives a usual lower bound and no upper bound, so no message here states a worst case.
const USUAL = "KV changes usually take 60 seconds or more to be seen everywhere, and there is no documented maximum.";
const USUAL_SECONDS = 60;

/**
 * The cache time in seconds when the code names a var that the config gives as digits; null when unknown. The same
 * code runs in every environment with that environment's value, so the longest one is the one that can break a limit.
 */
function cacheSeconds(m: Model, msVar: string | null, ttlVar: string | undefined): number | null {
  const values = (m.config?.environments ?? []).flatMap((env) =>
    env.bindings.flatMap((b) => {
      if (b.type !== "var" || b.kept_value === null || !/^\d+$/.test(b.kept_value)) return [];
      const value = Number(b.kept_value);
      if (b.name === ttlVar && value >= 30) return [value];
      return b.name === msVar ? [value / 1000] : [];
    }),
  );
  return values.length > 0 ? Math.max(...values) : null;
}

export const kvFlagPropagation: Rule = {
  id: "kv.flag-propagation",
  version: 4,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["kv"],
  sources: ["SF-kv-eventual-60s"],
  limitations: [
    "The documentation states no maximum propagation time, so this rule never states a worst case; only a measurement can show how long it took.",
    "The cache time is known only when the code names a var whose config value is digits, in milliseconds or in seconds for KV cacheTtl.",
    "A fail needs a requirement linked with links.code to the flag read and a limit shorter than the usual time plus the cache time.",
  ],
  reads: ["requirements", "code", "config", "decisions"],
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
      const cache = cacheSeconds(m, f.cache_ms_var, f.cache_ttl_var);
      // With an unknown cache time only the usual 60 seconds is certain, so a limit above it stays unknown.
      const tooShort = tightest !== undefined && tightest.max < USUAL_SECONDS + (cache ?? 0);
      const cacheNote = f.cache_ms_var === null && f.cache_ttl_var === undefined ? " The code has no cache time that FlarePlan could find." : cache === null ? " The cache time in the code could not be resolved." : " The code also caches the flag for its own time.";
      out.push(
        withProof(kvFlagPropagation, m, {
          kind: "propagation-measure",
          subject: f.key,
          ...(tightest ? { forReq: tightest.id, maxSeconds: tightest.max } : {}),
          // A fail that rests on the documented limit is not overturned by a test (as in kv.atomic-requirement).
          canPass: !tooShort,
          status: tooShort ? "fail" : "unknown",
          severity: "medium",
          message: tooShort
            ? `${USUAL} The linked requirement allows less than the usual time plus the code's own cache time.${cacheNote}`
            : `${USUAL} A requirement limit cannot be confirmed without measuring.${cacheNote}`,
          evidence: [{ type: "code", key: f.key }, ...factRefs("SF-kv-eventual-60s")],
          scope,
        }),
      );
    }
    return out;
  },
};
