import { posix } from "node:path";
import { snapshotStale } from "../collect/account/inventory.ts";
import { configEntrypoints, hasInlineReachability, reachabilityIndex, resolveConfigPath, resolveEnvMain } from "../collect/code/snapshot.ts";
import { CONFIG_NAMES } from "../collect/config/detect.ts";
import { BINDING_KEYS, HOME_PATH_REASON, HOME_UNKNOWN_KEY } from "../collect/config/normalize.ts";
import { pathKey } from "../collect/config/read.ts";
import { makeAction } from "../core/actions.ts";
import { HOME_NAME_OMITTED } from "../core/home-path.ts";
import { showsHomePath } from "../core/paths.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { EvidenceRef } from "../core/schema/common.ts";
import type { AccountSnapshot } from "../core/schema/account.ts";
import type { Binding, EnvConfig } from "../core/schema/config.ts";
import type { ProjectSettings } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { result, type Rule } from "./types.ts";

// Where each binding kind is declared, for config evidence.
export const CONFIG_KEY: Record<Exclude<Binding["type"], "other">, string> = {
  kv: "kv_namespaces",
  d1: "d1_databases",
  r2: "r2_buckets",
  queue_producer: "queues.producers",
  durable_object: "durable_objects.bindings",
  service: "services",
  var: "vars",
};

export const configKeyOf = (b: Binding): string => (b.type === "other" ? b.config_key : CONFIG_KEY[b.type]);

const bindingConfigPath = (env: EnvConfig, isTop: boolean, b: Binding, m: Model): string => {
  const key = configKeyOf(b);
  if (isTop) return key.slice(0, 200);
  const topKey = key.split(".")[0]!;
  const inherited = env.inherited_binding_keys !== undefined
    ? env.inherited_binding_keys.includes(topKey)
    : m.inheritance.keys[topKey]?.status === "top_level_only";
  if (inherited) return key.slice(0, 200);
  return pathKey(["env", env.name, ...key.split(".")]).slice(0, 200);
};

/** The inheritance table is keyed by the top-level Wrangler key, so "queues.producers" is looked up as "queues". */
const inheritanceStatus = (m: Model, b: Binding) => m.inheritance.keys[configKeyOf(b).split(".")[0]!]?.status ?? "unknown";

/** The environment's account must be known and must be the snapshot's account (spec §9.2); null means the precondition holds. */
export function accountProblem(m: Model, env: EnvConfig, account: AccountSnapshot): "account_unresolved" | "account_mismatch" | "identity_changed" | null {
  if (!account.identity_consistent) return "identity_changed";
  const label = m.settings.environments?.[env.name]?.account;
  const hash = env.account_id_hash;
  if (label === undefined && hash === null) return "account_unresolved";
  if ((label !== undefined && label !== account.account.label) || (hash !== null && hash !== account.account.hash)) return "account_mismatch";
  return null;
}

const MAX_OPTIONS = 20;

/**
 * The config files found but not chosen (several, or one from a scan that could not finish), as the code snapshot
 * reports them. None when flareplan.yaml names the config: then the question is about that file, not a choice.
 */
function configCandidates(m: Model): string[] {
  if (m.settings.config !== undefined) return [];
  const names = m.code.scope.not_examined.filter((n) => n.reason === "not_configured" && CONFIG_NAMES.includes(posix.basename(n.item))).map((n) => n.item);
  return [...new Set(names)].slice(0, MAX_OPTIONS);
}

/**
 * Shared by every rule that needs the config: one salt, so actionsOf shows the question once. Its template comes from
 * flareplan.yaml alone, which every caller reads, so they agree: with `config:`, that file could not be read
 * (config_unreadable); without it, FlarePlan could not pick one config, because none was found, several were, or the
 * scan stopped early (config_not_chosen; decision 5 of docs/superpowers/specs/2026-12-10-decisions.md). Given the model,
 * it offers the candidate files as options (Review Focus 1); a caller without it gives the same question without them.
 */
export const configQuestion = (settings: ProjectSettings, m?: Model) => {
  const options = m ? configCandidates(m) : [];
  return makeAction("binding.declared-vs-used:config", {
    kind: "ask_user",
    actor: "user",
    template: settings.config === undefined ? "config_not_chosen" : "config_unreadable",
    argv: ["check"],
    doneWhen: "flareplan.yaml names one readable Wrangler config file",
    ...(options.length > 0 ? { options } : {}),
  });
};

/**
 * Whether an environment is deployed: the project's mapping first, then a complete workers.list of the environment's
 * own account, under 7 days old, when the config gives the environment an explicit (documented) Worker name. An
 * inferred name is only a guess and never establishes deployment. null means "not known".
 */
export function envDeployed(m: Model, env: EnvConfig): boolean | null {
  const mapped = m.settings.environments?.[env.name]?.deployed;
  if (mapped !== undefined) return mapped;
  const list = m.account?.operations.find((o) => o.op === "workers.list");
  if (!env.worker_name || env.worker_name_provenance !== "documented" || list?.status !== "complete") return null;
  // A listing of some other account says nothing about this environment, and an old one nothing about now.
  if (accountProblem(m, env, m.account!) !== null || snapshotStale(m.account!, m.now)) return null;
  return m.account!.resources.some((r) => r.type === "worker" && r.name === env.worker_name);
}

const MAX_REFS = 5;

/** The subject of a result about an environment's main: by position, never by its name (the top level is default.main). */
const mainSubject = (envIndex: number, isDefault: boolean) => (isDefault ? "default.main" : `environments[${envIndex}].main`);
/** Whether a subject is one mainSubject builds: FlarePlan's own text, no config string. */
export const isMainSubject = (subject: string) => subject === "default.main" || /^environments\[\d+\]\.main$/.test(subject);

export const bindingDeclaredVsUsed: Rule = {
  id: "binding.declared-vs-used",
  summary:
    "Every env binding the code uses is declared for its environment once Wrangler's inheritance rules apply: one declared only at the top level, which a deployed named environment does not inherit, fails; one whose deployment or inheritance is not known is unknown; one declared nowhere is never a fail, as it may be a secret.",
  version: 45,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  sources: ["SF-env-non-inheritable-def", "SF-env-bindings-vars-per-env", "SF-env-secrets-non-inheritable"],
  limitations: [
    "A computed binding read or an env handoff the scanner cannot follow leaves one question for the scanned code. Its location alone does not establish which environment uses the binding.",
    "A binding that is used but declared nowhere is never fail: it may be a secret set outside the config.",
    "Whether a named environment inherits a key comes from the inheritance table; a key marked unknown makes the result unknown.",
    "Only literal values in the config are read; keys the reader could not resolve make a missing binding unknown.",
  ],
  reads: ["config", "code", "account", "settings", "inheritance"],
  evaluate(m: Model): CheckResult[] {
    const rule = bindingDeclaredVsUsed;
    const uses = m.code.facts.filter((f) => f.kind === "env.use");
    // A fact's position, for the Actions that name a binding by the fact that reads it (decision 16).
    const factIndex = new Map(m.code.facts.map((f, i) => [f, i]));
    const scope = { examined: [...(m.config ? [m.config.file] : []), `code snapshot ${m.code.id}`], not_examined: m.code.scope.not_examined };
    const out = unresolvedBindingReads(rule, scope);
    const readsResolved = out.length === 0;
    const config = m.config;
    if (!config) {
      return [...out, ...noConfigResults(rule, m, uses, scope)];
    }
    const top = config.environments[0]!;
    const table = m.code.entry_reachability;
    const legacyUses = uses.length > 0 && table === undefined && uses.every((f) => f.used_by === undefined && f.used_by_envs === undefined);
    const hasPerEntryUses = table !== undefined || uses.some((f) => f.used_by !== undefined) || (uses.length === 0 && configEntrypoints(config).length > 0);
    const hasPerEnvUses = table !== undefined || uses.some((f) => f.used_by_envs !== undefined);
    const index = reachabilityIndex(m.code);
    const reachability = uses.map((fact) => {
      const file = hasInlineReachability(fact) ? undefined : table?.files[fact.loc.file];
      return {
        fact,
        envs: file ? index.envSetOfSet(file.groups) : fact.used_by_envs && new Set(fact.used_by_envs),
        possibleEnvs: file
          ? file.possible_groups !== undefined ? index.envSetOfSet(file.possible_groups) : undefined
          : fact.possible_used_by_envs && new Set(fact.possible_used_by_envs),
      };
    });
    const configDir = posix.dirname(config.file);
    const secretCandidates = new Set(m.code.secret_names.map((s) => s.name));
    for (const [envIndex, env] of config.environments.entries()) {
      const isTop = env === top;
      const { rawMain, mainUnresolved } = resolveEnvMain(config, env);
      const entryPath = resolveConfigPath(configDir, rawMain);
      const explicitUnresolvedMain = env.unresolved.some((u) => u.key === "main");
      if ((!legacyUses || explicitUnresolvedMain) && mainUnresolved) {
        const isDefault = envIndex === 0 && env.name === "default";
        const isOwnMain = !isDefault && env.main_inherited !== true;
        const subject = mainSubject(envIndex, isDefault);
        const configPath = isOwnMain ? `environments[${envIndex}].main` : "main";
        const unresolvedEntries = env.unresolved.filter((u) => u.key === "*" || u.key === "main");
        const homeMain = unresolvedEntries.some((u) => u.key === "main" && u.reason === HOME_PATH_REASON);
        out.push(
          result(rule, {
            subject,
            freshness: "current",
            provenance: "observed",
            status: "unknown",
            severity: "high",
            message: homeMain
              ? isDefault
                ? "The entrypoint (main) for the default environment points outside the repository, so binding usage for default could not be checked."
                : `The entrypoint (main) for environments[${envIndex}] points outside the repository, so binding usage for that environment could not be checked.`
              : isDefault
                ? "The entrypoint (main) for the default environment could not be read literally, so binding usage for default could not be checked."
                : `The entrypoint (main) for environments[${envIndex}] could not be read literally, so binding usage for that environment could not be checked.`,
            evidence: [{ type: "config", file: config.file, path: configPath }],
            scope: {
              ...scope,
              not_examined: [
                ...scope.not_examined,
                ...unresolvedEntries.slice(0, 20).map((u) => ({
                  item: u.key.slice(0, 300),
                  reason: u.key === "main" && u.reason === HOME_PATH_REASON ? ("outside_root" as const) : ("unsupported_syntax" as const),
                })),
              ],
            },
            actions: [
              makeAction(`binding.declared-vs-used:${subject}`, {
                kind: "ask_user",
                actor: "user",
                template: "config_unresolved_main",
                params: { binding: "main", env_index: envIndex, config_path: configPath },
                argv: ["check"],
                doneWhen: homeMain
                  ? isDefault
                    ? "main in the config for default points to a file inside the repository"
                    : `main in the config for environments[${envIndex}] points to a file inside the repository`
                  : isDefault
                    ? "main is written literally in the config for default"
                    : `main is written literally in the config for environments[${envIndex}]`,
              }),
            ],
          }),
        );
        continue;
      }
      if (!legacyUses && entryPath !== null && !m.code.scope.examined.includes(entryPath)) {
        const isDefault = envIndex === 0 && env.name === "default";
        const isOwnMain = !isDefault && typeof env.main === "string" && env.main_inherited !== true;
        const subject = mainSubject(envIndex, isDefault);
        const configPath = isOwnMain ? `environments[${envIndex}].main` : "main";
        const gapItem = `${config.file}#${configPath}`;
        const extraGap =
          !scope.not_examined.some((n) => n.item === gapItem || n.item === entryPath)
            ? [{ item: gapItem.slice(0, 300), reason: "other" as const }]
            : [];
        out.push(
          result(rule, {
            subject,
            freshness: "current",
            provenance: "observed",
            status: "unknown",
            severity: "high",
            message: isDefault
              ? "The entrypoint (main) for the default environment could not be examined, so binding usage for default could not be checked."
              : isOwnMain
                ? `The entrypoint (main) for environments[${envIndex}] could not be examined, so binding usage for that environment could not be checked.`
                : `The entrypoint (main) inherited by environments[${envIndex}] could not be examined, so binding usage for that environment could not be checked.`,
            evidence: [{ type: "config", file: config.file, path: configPath }],
            scope: extraGap.length > 0 ? { ...scope, not_examined: [...scope.not_examined, ...extraGap] } : scope,
            actions: [
              makeAction(`binding.declared-vs-used:${subject}`, {
                kind: "ask_user",
                actor: "user",
                template: "config_unexamined_main",
                params: { binding: "main", env_index: envIndex, config_path: configPath },
                argv: ["check"],
                doneWhen: isDefault
                  ? "main in the config for default points to a readable, parseable file inside the repository"
                  : isOwnMain
                    ? `main in the config for environments[${envIndex}] points to a readable, parseable file inside the repository`
                    : `main in the config (or environments[${envIndex}].main) points to a readable, parseable file inside the repository`,
              }),
            ],
          }),
        );
        continue;
      }
      const envUses: typeof uses = [];
      const envPossibleUses: typeof uses = [];
      for (const { fact, envs, possibleEnvs } of reachability) {
        if (envs !== undefined || possibleEnvs !== undefined) {
          if (envs?.has(envIndex)) envUses.push(fact);
          else if (possibleEnvs?.has(envIndex)) envPossibleUses.push(fact);
        } else if (!hasPerEnvUses && !hasPerEntryUses) {
          envUses.push(fact);
        } else if (entryPath !== null) {
          if (fact.used_by?.includes(entryPath)) envUses.push(fact);
          else if (fact.possible_used_by?.includes(entryPath)) envPossibleUses.push(fact);
        }
      }
      const used = Map.groupBy(envUses, (f) => f.binding);
      const possibleUsed = Map.groupBy(
        envPossibleUses.filter((f) => !used.has(f.binding)),
        (f) => f.binding,
      );
      for (const [name, facts] of used) {
        const subject = `${env.name}.${name}`;
        const codeRefs = facts.slice(0, MAX_REFS).map((f): EvidenceRef => ({ type: "code", key: f.key }));
        // Positions only (decision 16): the binding and environment names are config strings, named by the subject. The
        // ID is seeded with the positions after "#", never with the subject: staging + eu.KEY and staging.eu + KEY give
        // one subject, as do the top level and an environment called default.
        const fact = factIndex.get(facts[0]!) ?? -1;
        const ask = (template: string, doneWhen: string, options?: string[]) =>
          makeAction(`binding.declared-vs-used#${envIndex}:${fact}`, {
            kind: "ask_user",
            actor: "user",
            template,
            params: { env_index: envIndex, fact_index: fact },
            argv: ["check"],
            doneWhen,
            ...(options ? { options } : {}),
          });
        const base = { subject, freshness: "current" as const, provenance: "observed" as const, scope };
        /**
         * ④ Parts of the config the reader could not resolve might declare the binding: unknown, never fail. A part that
         * holds a home path is literal but not read (decision 21), so the Action asks for a part without one.
         */
        const unresolvedResult = (unreadable: string[]) => {
          const home = new Set(env.unresolved.filter((u) => u.reason === HOME_PATH_REASON).map((u) => u.key));
          const anyHome = unreadable.some((item) => home.has(item));
          return result(rule, {
            ...base,
            status: "unknown",
            severity: "high",
            message: `${name} is used in code but not found; part of the config could not be read literally${anyHome ? " or holds a home-directory path" : ""}, so it may be declared there.`,
            evidence: codeRefs,
            scope: {
              ...scope,
              not_examined: [
                ...scope.not_examined,
                ...unreadable.slice(0, 20).map((item) => ({ item: item.slice(0, 300), reason: home.has(item) ? ("outside_root" as const) : ("unsupported_syntax" as const) })),
              ],
            },
            actions: [ask("config_unresolved", `the binding in this result's subject is declared in a literal part of the config${anyHome ? " that holds no home-directory path" : ""}`)],
          });
        };
        // ① Declared in the environment. The config reader gives an environment the top-level bindings it inherits for
        // certain, so a top-level one missing here is one it overrides with its own key, or may override (a spread).
        const own = env.bindings.find((b) => b.name === name);
        const fromTop = isTop ? undefined : top.bindings.find((b) => b.name === name);
        if (own) {
          out.push(
            result(rule, {
              ...base,
              status: "pass",
              severity: "info",
              message: `${name} is used in code and declared in the ${env.name} environment.`,
              evidence: [...codeRefs, { type: "config", file: config.file, path: bindingConfigPath(env, isTop, own, m) }],
              actions: [],
            }),
          );
          continue;
        }
        // ③ A required secret of the environment passes, whatever the top level declares under that name (a var for
        // local development, say), and whatever else of the config could not be read.
        if (env.secrets_required.includes(name)) {
          out.push(result(rule, { ...base, status: "pass", severity: "info", message: `${name} is used in code and listed as a required secret of the ${env.name} environment.`, evidence: codeRefs, actions: [] }));
          continue;
        }
        // ② Declared at the top level only, and not inherited: the key is not inheritable (or not known to be), or the
        // environment sets it itself. An environment whose own keys could not all be read (a spread, a non-literal part)
        // may declare it there.
        if (fromTop) {
          const cfgKey = configKeyOf(fromTop);
          const hidden = env.unresolved.filter((u) => u.key === cfgKey || u.key === cfgKey.split(".")[0] || mayDeclare(u)).map((u) => u.key);
          if (hidden.length > 0) {
            out.push(unresolvedResult(hidden));
            continue;
          }
          const status = inheritanceStatus(m, fromTop);
          const deployed = envDeployed(m, env);
          // A deployment learned from the account snapshot is cited: the result rests on that listing.
          const listing = deployed !== null && m.settings.environments?.[env.name]?.deployed === undefined ? m.account : null;
          const evidence: EvidenceRef[] = [
            ...codeRefs,
            { type: "config", file: config.file, path: configKeyOf(fromTop) },
            ...(listing ? [{ type: "observation" as const, snapshot: listing.id, resource: "workers.list" }] : []),
          ];
          if (status !== "unknown" && deployed === true) {
            const message = `${name} is declared only at the top level, which the ${env.name} environment does not inherit, and ${env.name} is deployed.`;
            out.push(result(rule, { ...base, status: "fail", severity: "high", message: message.slice(0, 500), evidence, actions: [] }));
          } else if (status !== "unknown" && deployed === false) {
            const message = `${name} is not declared for the ${env.name} environment, but it is not deployed.`;
            out.push(result(rule, { ...base, status: "not_applicable", severity: "info", message: message.slice(0, 500), evidence, actions: [] }));
          } else {
            const known = status !== "unknown";
            const message = known
              ? `${name} is declared only at the top level and not inherited; it is not known whether ${env.name} is deployed.`
              : `${name} is declared at the top level; it is not known whether the ${env.name} environment inherits it.`;
            out.push(
              result(rule, {
                ...base,
                status: "unknown",
                severity: "high",
                message: message.slice(0, 500),
                evidence,
                actions: [
                  known
                    ? ask(
                        "env_deployment_unknown",
                        "environments.<name>.deployed is set in flareplan.yaml for the environment in this result's subject" +
                          (env.worker_name && env.worker_name_provenance === "documented"
                            ? ", or a complete workers.list of its account, under 7 days old, shows whether the named Worker exists"
                            : ", or the config gives this environment an explicit Worker name and a complete workers.list of its account, under 7 days old, shows whether it exists"),
                        ["deployed", "not-deployed"],
                      )
                    : // Whether it is deployed does not settle this: only a declaration of its own, or a table that knows the key.
                      ask("inheritance_unknown", `the binding in this result's subject is declared in its environment itself, or FlarePlan's inheritance table classifies ${configKeyOf(fromTop).split(".")[0]}`),
                ],
              }),
            );
          }
          continue;
        }
        // Declared nowhere. ④ A key the reader could not resolve might declare it. A home path left unread (decision 21)
        // hides a declaration only where one can sit: a binding key, an environment, or a key FlarePlan does not know;
        // in a field of a read binding (kv_namespaces.id) or a key that declares none (tsconfig), it hides none.
        const hides = (u: EnvConfig["unresolved"][number]) => u.reason !== HOME_PATH_REASON || u.key === "env" || u.key === HOME_UNKNOWN_KEY || BINDING_KEYS.includes(u.key);
        const unreadable = [...env.unresolved.filter(hides).map((u) => u.key), ...config.dynamic.map((d) => d.path)];
        if (unreadable.length > 0) {
          out.push(unresolvedResult(unreadable));
          continue;
        }
        // ③ Any name that is not a required secret is a question for the user, never a fail.
        const candidate = secretCandidates.has(name);
        out.push(
          result(rule, {
            ...base,
            status: "unknown",
            severity: "high",
            message: `${name} is used in code but not declared in the ${env.name} environment; it may be a secret set outside the config${candidate ? " (it is named in an example secrets file)" : ""}.`.slice(0, 500),
            evidence: codeRefs,
            actions: [ask(candidate ? "binding_secret_candidate" : "binding_undeclared", "the binding in this result's subject is declared in the config or listed as a required secret", ["secret", "missing-binding"])],
          }),
        );
      }
      for (const [name, facts] of possibleUsed) {
        const subject = `${env.name}.${name}`;
        const codeRefs = facts.slice(0, MAX_REFS).map((f): EvidenceRef => ({ type: "code", key: f.key }));
        const base = { subject, freshness: "current" as const, provenance: "observed" as const, scope };
        const ownBinding = env.bindings.find((b) => b.name === name);
        if (ownBinding) {
          out.push(
            result(rule, {
              ...base,
              status: "pass",
              severity: "info",
              message: `${name} is declared in the ${env.name} environment (an import used in types may pull in code that uses it).`,
              evidence: [...codeRefs, { type: "config", file: config.file, path: bindingConfigPath(env, isTop, ownBinding, m) }],
              actions: [],
            }),
          );
          continue;
        }
        if (env.secrets_required.includes(name)) {
          out.push(
            result(rule, {
              ...base,
              status: "pass",
              severity: "info",
              message: `${name} is listed as a required secret of the ${env.name} environment (an import used in types may pull in code that uses it).`,
              evidence: codeRefs,
              actions: [],
            }),
          );
          continue;
        }
        const fromTop = isTop ? undefined : top.bindings.find((b) => b.name === name);
        if (fromTop) {
          const cfgKey = configKeyOf(fromTop);
          const hidden = env.unresolved.some((u) => u.key === cfgKey || u.key === cfgKey.split(".")[0] || mayDeclare(u));
          if (!hidden && inheritanceStatus(m, fromTop) !== "unknown" && envDeployed(m, env) === false) {
            const listing = m.settings.environments?.[env.name]?.deployed === undefined ? m.account : null;
            out.push(
              result(rule, {
                ...base,
                status: "not_applicable",
                severity: "info",
                message: `${name} is not declared for the ${env.name} environment, but it is not deployed.`,
                evidence: [
                  ...codeRefs,
                  { type: "config", file: config.file, path: configKeyOf(fromTop) },
                  ...(listing ? [{ type: "observation" as const, snapshot: listing.id, resource: "workers.list" }] : []),
                ],
                actions: [],
              }),
            );
            continue;
          }
        }
        const isDefault = envIndex === 0 && env.name === "default";
        const envRef = isDefault ? "default" : `environments[${envIndex}]`;
        const configPath = isDefault ? "tsconfig" : `environments[${envIndex}].tsconfig`;
        const fact = factIndex.get(facts[0]!) ?? -1;
        out.push(
          result(rule, {
            ...base,
            status: "unknown",
            severity: "high",
            message: `An import or re-export used in types may bring in code that uses a binding whose declaration for ${envRef} could not be confirmed.`.slice(0, 500),
            evidence: [...codeRefs, ...(fromTop ? [{ type: "config" as const, file: config.file, path: configKeyOf(fromTop) }] : [])],
            actions: [
              // By position, as ask above: a fact is a use or a possible use of an environment, never both, so the
              // two never meet.
              makeAction(`binding.declared-vs-used#${envIndex}:${fact}`, {
                kind: "ask_user",
                actor: "user",
                template: "inline_type_import_unknown",
                params: { env_index: envIndex, config_path: configPath, fact_index: fact },
                argv: ["check"],
                doneWhen: `check establishes whether the import is retained at runtime or confirms the binding is declared or listed as a required secret in ${envRef}`.slice(0, 300),
              }),
            ],
          }),
        );
      }
      if (readsResolved && (!hasPerEntryUses || (entryPath !== null && m.code.scope.examined.includes(entryPath)))) {
        for (const b of env.bindings) {
          if (b.name === null || used.has(b.name) || possibleUsed.has(b.name)) continue;
          out.push(
            result(rule, {
              subject: `${env.name}.${b.name}`,
              status: "pass",
              freshness: "current",
              provenance: "observed",
              severity: "info",
              message: `${b.name} is declared in the ${env.name} environment but not used in the examined code.`,
              evidence: [{ type: "config", file: config.file, path: bindingConfigPath(env, isTop, b, m) }],
              scope,
              actions: [],
            }),
          );
        }
      }
    }
    out.push(...homeNameResults(rule, m, config, scope));
    return out;
  },
};

/**
 * Without a Wrangler config read, the bindings the code uses cannot be compared with declarations: one it reads by a
 * name that holds a home path (decision 21) is a use too, though its name is not read.
 */
function noConfigResults(rule: Rule, m: Model, uses: Model["code"]["facts"], scope: CheckResult["scope"]): CheckResult[] {
  if (uses.length === 0 && !readsHomeName(m)) return [];
  return [
    result(rule, {
      subject: "default",
      status: "unknown",
      freshness: "current",
      provenance: "observed",
      severity: "high",
      message: "The code uses bindings, but no Wrangler config could be read, so they cannot be compared with declarations.",
      evidence: uses.slice(0, MAX_REFS).map((f): EvidenceRef => ({ type: "code", key: f.key })),
      scope,
      actions: [configQuestion(m.settings, m)],
    }),
  ];
}

/** Whether the code reads a binding off the env by a name that holds a home path, which the scanner leaves as a gap. */
const readsHomeName = (m: Model) => m.code.scope.not_examined.some((n) => n.reason === "outside_root" && n.item.endsWith(`: ${HOME_NAME_OMITTED}`));

function unresolvedBindingReads(rule: Rule, scope: CheckResult["scope"]): CheckResult[] {
  const gaps = scope.not_examined.filter((n) => n.reason === "unresolved_binding_read");
  if (gaps.length === 0) return [];
  return [result(rule, {
    subject: "binding reads",
    status: "unknown",
    freshness: "current",
    provenance: "observed",
    severity: "high",
    message: "The scanner could not identify every binding read at the listed locations, so their declarations could not be checked.",
    evidence: [],
    scope: { examined: scope.examined, not_examined: gaps },
    actions: [makeAction(`${rule.id}#unresolved-binding-reads`, {
      kind: "ask_user",
      actor: "user",
      template: "code_binding_read_unresolved",
      argv: ["check"],
      doneWhen: "the code reads the needed bindings by literal names on the Worker env at the listed sites, passing individual bindings to helpers where needed",
    })],
  })];
}

/**
 * Whether an environment's unread key may declare a binding of any kind there, whatever made it unread: a spread over
 * every key, any binding key (a var is a binding too), a producer list, or a key FlarePlan does not know. A field of a
 * read binding (`kv_namespaces.id`) or a key that declares none (`queues.consumers`, `main`) may not.
 */
const mayDeclare = (u: { key: string }) => u.key === "*" || u.key === "queues.producers" || u.key === HOME_UNKNOWN_KEY || BINDING_KEYS.includes(u.key);

/**
 * A binding the code reads by a name that holds a home path is not read (decision 21), and unlike a computed `env[x]`
 * a rename fixes it: which binding it is, and whether an environment declares it, is not known, so every environment
 * is unknown until the code reads no such name. Positional subjects: the result holds no config or code text.
 */
function homeNameResults(rule: Rule, m: Model, config: NonNullable<Model["config"]>, scope: CheckResult["scope"]): CheckResult[] {
  if (!readsHomeName(m)) return [];
  return config.environments.map((_, envIndex) => {
    const place = `environments[${envIndex}]`;
    return result(rule, {
      subject: place,
      status: "unknown",
      freshness: "current",
      provenance: "observed",
      severity: "high",
      message: "The code reads a binding off the env by a name that holds a home-directory path, which is not read: which binding it is, and whether this environment declares it, is not known.",
      evidence: [],
      scope,
      actions: [
        makeAction(`${rule.id}:${place}:home-path-binding-name`, {
          kind: "ask_user",
          actor: "user",
          template: "code_home_binding_name",
          params: { env_index: envIndex },
          argv: ["check"],
          doneWhen: "the code reads no env binding by a name that holds a home-directory path",
        }),
      ],
    });
  });
}

/** External environment and binding names and real Wrangler config paths for unresolved main and inline-type actions (spec §13.2). */
export function configMainUntrusted(model: Model | null, actions: readonly Action[]): Untrusted[] {
  const cfg = model?.config;
  if (!cfg) return [];
  const seen = new Set<string>();
  const out: Untrusted[] = [];
  // Whole: buildEnvelope cleans each entry before it cuts it, so a long run it redacts cannot push the rest out.
  const push = (source: string, text: string | null) => {
    if (!text) return;
    const key = `${source}\0${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ source, provenance: "observed", text });
  };
  for (const a of actions) {
    if (a.why.template !== "config_unresolved_main" && a.why.template !== "config_unexamined_main" && a.why.template !== "inline_type_import_unknown") continue;
    const ei = a.why.params.env_index;
    if (typeof ei !== "number") continue;
    const env = cfg.environments[ei];
    if (!env) continue;
    const isTopLevel = ei === 0 && env.name === "default";
    if (a.why.template === "inline_type_import_unknown") {
      const configPath =
        typeof a.why.params.config_path === "string" ? a.why.params.config_path : isTopLevel ? "tsconfig" : `environments[${ei}].tsconfig`;
      if (!isTopLevel) {
        push(`config ${cfg.file}#${configPath}.wrangler_path`, pathKey(["env", env.name, "tsconfig"]));
        push(`config ${cfg.file}#${configPath}.env`, env.name);
      }
      const fi = a.why.params.fact_index;
      const code = model?.code;
      const fact = code && typeof fi === "number" ? code.facts[fi] : undefined;
      if (fact?.kind === "env.use") {
        push(`code snapshot ${code!.id}#facts[${fi}].binding`, fact.binding);
      }
      continue;
    }
    if (a.why.template === "config_unexamined_main") {
      const isOwnMain = !isTopLevel && typeof env.main === "string" && env.main_inherited !== true;
      const sourcePath = isTopLevel ? "main" : `environments[${ei}].main`;
      const { rawMain } = resolveEnvMain(cfg, env);
      const wranglerPath = isOwnMain ? pathKey(["env", env.name, "main"]) : "main";
      push(`config ${cfg.file}#${sourcePath}.wrangler_path`, wranglerPath);
      if (!isTopLevel) push(`config ${cfg.file}#${sourcePath}.env`, env.name);
      // A main spelled as a home path is never shown, even one inside the repository (decision 21).
      if (rawMain !== null && !showsHomePath(rawMain, posix.dirname(cfg.file))) push(`config ${cfg.file}#${sourcePath}.main`, rawMain);
      continue;
    }
    const isOwnMain = !isTopLevel && env.main_inherited !== true;
    const sourcePath = isTopLevel ? "main" : `environments[${ei}].main`;
    const wranglerPath = isOwnMain ? pathKey(["env", env.name, "main"]) : "main";
    push(`config ${cfg.file}#${sourcePath}.wrangler_path`, wranglerPath);
    if (!isTopLevel) push(`config ${cfg.file}#${sourcePath}.env`, env.name);
  }
  return out;
}
