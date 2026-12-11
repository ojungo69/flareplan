import { posix } from "node:path";
import { reachabilityIndex, resolveConfigPath, resolveEnvMain } from "../collect/code/snapshot.ts";
import { makeAction } from "../core/actions.ts";
import type { CodeFact } from "../core/schema/code.ts";
import type { EnvConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { askQuestion, QUESTIONS } from "../protocol/requirements.ts";
import { codeScope, factRefs, linkedButNotExamined, withProof } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

const USUAL = "With default caching, KV changes can take 60 seconds or more to be seen everywhere, and there is no documented maximum.";
const DEFAULT_TTL_SECONDS = 60;
const MIN_TTL_SECONDS = 30;

function varSeconds(env: EnvConfig, name: string | null | undefined, unitsPerSecond: number): number | undefined {
  const binding = env.bindings.find((b) => b.type === "var" && b.name === name);
  if (binding?.type !== "var" || binding.kept_value === null || !/^\d+$/.test(binding.kept_value)) return undefined;
  const seconds = Number(binding.kept_value) / unitsPerSecond;
  return Number.isFinite(seconds) ? seconds : undefined;
}

function appCacheSeconds(env: EnvConfig, f: Extract<CodeFact, { kind: "kv.flag-read" }>): number {
  for (const name of f.cache_ms_nonzero_vars ?? []) {
    const s = varSeconds(env, name, 1000);
    if (s === undefined || s <= 0) return 0;
  }
  const vars = f.cache_ms_vars && f.cache_ms_vars.length > 0 ? f.cache_ms_vars : f.cache_ms_var !== null ? [f.cache_ms_var] : [];
  const bounds: number[] = [];
  for (const name of vars) {
    const s = varSeconds(env, name, 1000);
    if (s === undefined) return 0;
    bounds.push(s);
  }
  if (typeof f.cache_ms_max_ms === "number" && Number.isFinite(f.cache_ms_max_ms)) {
    bounds.push(Math.max(0, f.cache_ms_max_ms) / 1000);
  }
  return bounds.length > 0 ? Math.min(...bounds) : 0;
}

/** Compare the duration for which the two cache layers can retain a stale read in each environment. */
function cacheDelay(m: Model, f: Extract<CodeFact, { kind: "kv.flag-read" }>): number | null {
  const inline = f.used_by_envs !== undefined || f.used_by !== undefined;
  const entry = inline ? undefined : m.code.entry_reachability?.files[f.loc.file];
  const reachableEnvs = entry ? reachabilityIndex(m.code).envSetOfSet(entry.groups) : undefined;
  const hasReachability = inline || reachableEnvs !== undefined;
  if (reachableEnvs?.size === 0) return null;
  if (f.used_by_envs !== undefined && f.used_by_envs.length === 0) return null;
  if (f.used_by_envs === undefined && f.used_by !== undefined && f.used_by.length === 0) return null;
  const ttlVar = f.cache_ttl_var ?? f.cache_ttl_ms_var;
  const ttlUnits = f.cache_ttl_var === undefined ? 1000 : 1;
  // A configured TTL replaces the default. If its value could not be read, only the minimum valid TTL is known.
  let fallback = MIN_TTL_SECONDS;
  if (typeof f.cache_ttl_seconds === "number" && Number.isSafeInteger(f.cache_ttl_seconds) && f.cache_ttl_seconds >= MIN_TTL_SECONDS) fallback = f.cache_ttl_seconds;
  else if (ttlVar === undefined && f.cache_ttl_seconds === undefined) fallback = DEFAULT_TTL_SECONDS;
  const envs = (m.config?.environments ?? []).filter((env, envIndex) => {
    if (!m.config) return true;
    if (reachableEnvs !== undefined) return reachableEnvs.has(envIndex);
    if (f.used_by_envs !== undefined) return f.used_by_envs.includes(envIndex);
    if (f.used_by === undefined) return true;
    const { rawMain, mainUnresolved } = resolveEnvMain(m.config, env);
    if (mainUnresolved || rawMain === null) return false;
    const entryPath = resolveConfigPath(posix.dirname(m.config.file), rawMain);
    return entryPath !== null && f.used_by.includes(entryPath);
  });
  if (m.config !== null && hasReachability && envs.length === 0) return null;
  if (envs.length > 0) {
    return envs.reduce((longest, env) => {
      const ttl = varSeconds(env, ttlVar, ttlUnits);
      const kv = ttl !== undefined && Number.isSafeInteger(ttl) && ttl >= MIN_TTL_SECONDS ? ttl : fallback;
      const app = appCacheSeconds(env, f);
      return Math.max(longest, kv + app);
    }, 0);
  }
  const hasVarAppBound =
    f.cache_ms_var !== null || (f.cache_ms_vars?.length ?? 0) > 0 || (f.cache_ms_nonzero_vars?.length ?? 0) > 0;
  return !hasVarAppBound && typeof f.cache_ms_max_ms === "number" && Number.isFinite(f.cache_ms_max_ms)
    ? fallback + Math.max(0, f.cache_ms_max_ms) / 1000
    : fallback;
}

const MAX_PROPAGATION = QUESTIONS.find((q) => q.field === "max_propagation_seconds")!;

export const kvFlagPropagation: Rule = {
  id: "kv.flag-propagation",
  summary:
    "A kill switch or feature flag read from KV fits the requirement's propagation limit: KV changes usually take 60 seconds or more to reach every location, and the documentation gives no upper bound.",
  version: 54,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["kv"],
  sources: ["SF-kv-eventual-60s"],
  limitations: [
    "The documentation states no maximum propagation time, so this rule never states a worst case; only a measurement can show how long it took.",
    "The rule reads literal KV cacheTtl values, static numeric application cache bounds, and digit-only vars used for application caching or for KV cacheTtl, including TTL vars converted from milliseconds.",
    "A fail needs a linked requirement with a limit shorter than the KV cache duration plus any known application cache duration in the same environment.",
    "A test can show the duration of a measured change after a person reviews the measurement and its assertions.",
  ],
  reads: ["requirements", "code", "config", "decisions", "obligation_tests"],
  evaluate(m: Model): CheckResult[] {
    const scope = codeScope(m);
    const out: CheckResult[] = [];
    for (const f of m.code.facts) {
      if (f.kind !== "kv.flag-read") continue;
      const linking = m.requirements.filter((r) => r.input.links?.code?.includes(f.key));
      const limits = linking.flatMap((r) => {
        const max = r.input.semantics.max_propagation_seconds;
        return typeof max === "number" ? [{ id: r.id, max }] : [];
      });
      // A linked requirement that states no limit is not "no limit" (null): whether the flag fits it is not established.
      // It is asked whatever its capabilities, since this rule judges the flag against it.
      const unanswered = linking.filter((r) => r.input.semantics.max_propagation_seconds === undefined).map((r) => askQuestion(r, MAX_PROPAGATION));
      const tightest = limits.sort((a, b) => a.max - b.max)[0];
      const evidence = [{ type: "code" as const, key: f.key }, ...factRefs("SF-kv-eventual-60s")];
      const delay = cacheDelay(m, f);
      if (tightest !== undefined && delay !== null && tightest.max < delay) {
        out.push(result(kvFlagPropagation, {
          subject: f.key,
          status: "fail",
          freshness: "current",
          provenance: "inferred",
          severity: "medium",
          message: `${USUAL} The cache layers can keep an old flag value beyond the linked requirement's limit.`,
          evidence,
          scope,
          actions: [makeAction(`kv.flag-propagation:${f.key}:design`, {
            kind: "ask_user",
            actor: "user",
            blocking: [tightest.id],
            template: "flag_propagation_design_limit",
            argv: ["check"],
            doneWhen: "the implementation uses a different mechanism for this flag, or the KV and application cache durations fit the approved limit in each environment",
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
          message: unanswered.length > 0
            ? `${USUAL} A linked requirement has not stated its propagation limit yet, so FlarePlan cannot say whether the flag fits it.`
            : `${USUAL} A requirement limit cannot be confirmed without measuring.`,
          evidence,
          scope,
          ...(unanswered.length > 0 ? { canPass: false, actions: unanswered } : {}),
        }),
      );
    }
    return [
      ...out,
      ...linkedButNotExamined(kvFlagPropagation, m, "kv.flag-read", "medium",
        `${USUAL} A requirement links this flag read, but the code scan did not fully examine its file, so FlarePlan cannot say whether the flag fits the requirement's limit.`),
    ];
  },
};
