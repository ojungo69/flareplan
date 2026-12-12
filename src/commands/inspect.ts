import { mkdtemp, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import { cfTransport } from "../collect/account/cf.ts";
import {
  confirmableLabels,
  confirmAccountLabel,
  envsElsewhere,
  labelAction,
  profileOf,
  resolveAccountTarget,
  targetLabel,
  unconfirmedLabelAction,
} from "../collect/account/identity.ts";
import { takeAccountSnapshot } from "../collect/account/inventory.ts";
import { listingAction } from "../collect/account/listing.ts";
import { clearAccountSnapshot, saveAccountSnapshot } from "../collect/account/store.ts";
import type { Transport } from "../collect/account/transport.ts";
import { codeSnapshotReexportUntrusted, codeSnapshotUntrusted, resolveConfigPath } from "../collect/code/snapshot.ts";
import { makeAction } from "../core/actions.ts";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { showsHomePath, type StateRoot } from "../core/paths.ts";
import { loadRegistry, updateRegistry } from "../core/registry.ts";
import { type AccountSnapshot, OpName } from "../core/schema/account.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { CodeSnapshot } from "../core/schema/code.ts";
import { Key } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { Registry } from "../core/schema/user.ts";
import { requireTty } from "../protocol/human.ts";
import { configScopeUntrusted, configStringsUntrusted, pushUnlisted } from "../rules/config-untrusted.ts";
import { type CommandContext, type Command, type Known, runCommand, stateRootFor } from "./context.ts";

/** `confirmed`: whether --confirm-label wrote registry.json, and whether it re-pointed a label mapped to another account. */
type AccountRun = { confirmed: null | "new" | "replaced" } & ({ action: Action } | { snapshot: AccountSnapshot; unconfirmed: Action | null });

/**
 * Resolves the target account and takes its snapshot; returns an Action instead when the user must act first.
 * Only a confirmed account's snapshot is saved, and none older survives the run: `check` reads the latest
 * snapshot as the project's account (spec §8.2, §14). With `confirmLabel` (human-only, checked by the caller),
 * registry.json first records that label for the single account its cf_profile reaches; the run then goes on.
 */
async function inspectAccount(root: StateRoot, m: Model, ctx: CommandContext, known: Known, confirmLabel: string | null): Promise<AccountRun> {
  // First, so a refused, failed or unconfirmed run cannot leave another account's snapshot behind.
  await clearAccountSnapshot(root);
  // cf reads cloudflare.config.ts and .env from its working directory, so it runs in a fresh empty one.
  const cwd = await mkdtemp(join(root.privateDir, "cf-"));
  try {
    const transport = (profile: string | null): Transport => {
      const cf = cfTransport(ctx.exec, { profile, cwd });
      return {
        ...cf,
        // Every raw ID is redacted from output as soon as it is held, on every path (spec §14).
        async whoami() {
          const identity = await cf.whoami();
          known.accountIds.push(...identity.accounts.map((a) => a.id));
          return identity;
        },
      };
    };
    let confirmed: AccountRun["confirmed"] = null;
    if (confirmLabel !== null) {
      // The label's own cf_profile reaches the account, so confirming needs no default environment.
      const identity = await transport(profileOf(m.settings, confirmLabel)).whoami();
      // Read, change and save under the shared registry lock, so a concurrent init cannot lose this entry (spec §6.7).
      const seen: { before?: Registry; refused?: Action } = {};
      const after = await updateRegistry((current) => {
        seen.before = current;
        const next = confirmAccountLabel(m.settings, m.config, confirmLabel, identity, current);
        if ("accounts" in next) return next;
        seen.refused = next;
        return null;
      });
      if (seen.refused) return { confirmed, action: seen.refused };
      const hash = after.accounts.find((a) => a.label === confirmLabel)?.hash;
      // registry.json labels serve every project on this machine: re-pointing one changes it for the others too.
      confirmed = (seen.before?.accounts ?? []).some((a) => a.label === confirmLabel && a.hash !== hash) ? "replaced" : "new";
    }
    // Settings that name no single account to read stop here, before cf runs without a --profile (spec §8.2).
    const blocked = labelAction(m.settings);
    if (blocked) return { confirmed, action: blocked };
    const t = transport(profileOf(m.settings, targetLabel(m.settings)));
    const [before, registry] = await Promise.all([t.whoami(), loadRegistry()]);
    const target = resolveAccountTarget(m.settings, m.config, before, registry);
    if (!("accountId" in target)) return { confirmed, action: target };
    const snapshot = await takeAccountSnapshot(t, target, OpName.options, ctx.now, { before });
    // An unconfirmed label is shown, not saved: check would read the snapshot as the settings' account.
    const unconfirmed = unconfirmedLabelAction(m.settings, snapshot.account.label);
    if (unconfirmed === null) await saveAccountSnapshot(root, snapshot);
    return { confirmed, snapshot, unconfirmed };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** --confirm-label takes only a label flareplan.yaml gives a cf_profile: the account confirmed is the one that profile reaches. */
function checkConfirmable(m: Model, label: string): void {
  const labels = confirmableLabels(m.settings);
  if (labels.includes(label)) return;
  throw new FlareplanError("E_VALIDATION", {
    path: "--confirm-label",
    expected: "a label that flareplan.yaml gives a cf_profile (accounts.<label>.cf_profile)",
    got: Key.safeParse(label).success ? label : "not_a_key",
    allowed: labels,
    did_you_mean: didYouMean(label, labels),
  });
}

const codeSummary = (c: CodeSnapshot) => `code snapshot ${c.id}: ${c.files.length} files, ${c.facts.length} facts, ${c.scope.not_examined.length} not examined`;

/** Projects configuration paths for stdout while retaining the original snapshot for evaluation. */
function codeParts(code: CodeSnapshot): { result: CodeSnapshot; untrusted: Untrusted[] } {
  const untrusted = [...codeSnapshotUntrusted(code), ...codeSnapshotReexportUntrusted(code)];
  const config = code.config;
  if (!config) return { result: code, untrusted: pushUnlisted([], untrusted) };
  const examined = new Set(code.scope.examined);
  const seen = new Set(untrusted.map(({ source, text }) => `${source}\0${text}`));
  const configDir = posix.dirname(config.file);
  const pushUntrustedText = (key: string, raw: string) => {
    // "" is a value not read (decision 21): there is no text to show.
    if (raw === "" || showsHomePath(raw, configDir)) return;
    // Whole: buildEnvelope cuts each after it redacts it, so a cut cannot leave part of a redacted run.
    const source = `${config.file}#${key}`;
    const text = raw;
    const id = `${source}\0${text}`;
    if (!seen.has(id)) {
      seen.add(id);
      untrusted.push({ source, text, provenance: "observed" });
    }
  };
  const visibleMain = (main: string | null, key: string): string | null => {
    if (main === null) return null;
    const resolved = resolveConfigPath(configDir, main);
    if (resolved !== null && examined.has(resolved)) {
      const relativeMain = posix.relative(configDir, resolved);
      if (main !== relativeMain) pushUntrustedText(key, main);
      // Spelled as a home path even inside the repository (../Users/a/x.ts from a sub-directory): never shown.
      return showsHomePath(relativeMain, configDir) ? null : relativeMain;
    }
    pushUntrustedText(key, main);
    return null;
  };
  // A migrations_dir shown as a home path (./Users/a/../../migrations) shows as the directory it resolves to, or as ""
  // (not shown) when that spells one too.
  const visibleDir = (dir: string | null): string | null => {
    if (dir === null || !showsHomePath(dir, configDir)) return dir;
    const resolved = resolveConfigPath(configDir, dir);
    const relative = resolved === null ? "" : posix.relative(configDir, resolved) || ".";
    return relative === "" || showsHomePath(relative, configDir) ? "" : relative;
  };
  const main = visibleMain(config.main, "main");
  // Each migrations_dir as shown (decision 16), never in another form, and not at all when shown as "".
  const shownDirs: Untrusted[] = [];
  const environments = config.environments.map((env, i) => {
    const envPrefix = i === 0 && env.name === "default" ? "" : `environments[${i}].`;
    let d1NormIndex = 0;
    const bindings = env.bindings.map((b, bi) => {
      if (b.type !== "d1") return b;
      const normalizedIndex = d1NormIndex++;
      const { migrations_pattern, ...rest } = b;
      const shown = { ...rest, migrations_dir: visibleDir(b.migrations_dir) };
      if (shown.migrations_dir) shownDirs.push({ source: `${config.file}#environments[${i}].bindings[${bi}].migrations_dir`, provenance: "observed", text: shown.migrations_dir });
      if (migrations_pattern === undefined) return shown;
      const patternKey = `${envPrefix}d1_databases[${b.raw_index ?? normalizedIndex}].migrations_pattern`;
      pushUntrustedText(patternKey, migrations_pattern);
      return shown;
    });
    if (typeof env.main !== "string") return { ...env, bindings };
    const key = i === 0 || env.main_inherited ? "main" : `environments[${i}].main`;
    return { ...env, bindings, main: visibleMain(env.main, key) };
  });
  // Every other string of the config the result shows (decision 16): names, resource IDs, queues, classes, keys, and
  // what the scope names of the config, a missing migrations directory as the scan resolves it. Each text once, at its
  // first place: a directory two bindings share is listed for the first, and so is a main two environments write.
  const listed = pushUnlisted([], [...untrusted, ...shownDirs, ...configStringsUntrusted(config), ...configScopeUntrusted(config, code.scope.not_examined.map((n) => n.item))]);
  return { result: { ...code, config: { ...config, main, environments } }, untrusted: listed };
}

const RETRY = ["inspect", "--account"];
// Names reach stdout capped per resource type, so a large account cannot flood the caller; the snapshot keeps all.
const MAX_NAMES_PER_TYPE = 50;

/**
 * A denied listing names its permission right away (spec §8.2). A listing that re-running cannot complete (cf
 * output drift, FlarePlan's page limit) is the user's and a transient failure the agent's, as in check (listing.ts);
 * an operation cf has no command for needs nobody.
 */
function listingActions(s: AccountSnapshot): Action[] {
  if (!s.identity_consistent) {
    const reason = s.operations[0]?.reason ?? "identity_changed";
    return [
      makeAction(`inspect:account:${s.id}`, {
        kind: "refresh_snapshot",
        actor: "agent",
        template: "identity_unconfirmed",
        params: { reason },
        argv: RETRY,
        doneWhen: "an account snapshot with identity_consistent true",
      }),
    ];
  }
  return s.operations.flatMap((o): Action[] => {
    if (o.status === "unsupported" && o.reason === "no_cf_command") return [];
    const action = listingAction(o, `inspect:account:${o.op}`, s.cf_version);
    return action ? [action] : [];
  });
}

function accountParts(s: AccountSnapshot, unconfirmed: Action | null, elsewhere: string[]): { result: unknown; untrusted: Untrusted[]; summary: string; actions: Action[] } {
  const { resources, ...rest } = s;
  const counts: Record<string, number> = {};
  const shown = resources.filter((r) => (counts[r.type] = (counts[r.type] ?? 0) + 1) <= MAX_NAMES_PER_TYPE);
  const incomplete = s.operations.filter((o) => o.status !== "complete").map((o) => `${o.op} ${o.status}`);
  // Counts come first: the envelope clips the summary at 300 characters.
  const names = shown.length < resources.length ? `, ${shown.length} of ${resources.length} names shown` : "";
  const saved = unconfirmed === null ? "" : ", not saved until the account is confirmed";
  // One snapshot stands for one account; check reports the environments on other accounts as unknown.
  const others = elsewhere.length > 0 ? `, ${elsewhere.length} environment(s) on other accounts not inspected` : "";
  return {
    // Resource names and titles come from the account, so they are untrusted text, not part of the result (spec §13.2).
    result: { ...rest, resource_counts: counts, ...(elsewhere.length > 0 ? { environments_not_inspected: elsewhere } : {}) },
    untrusted: shown.map((r) => ({
      source: `account snapshot ${s.id}`,
      provenance: "observed",
      text: [r.type, ...Object.entries(r).flatMap(([k, v]) => (k !== "type" && typeof v === "string" ? [`${k}=${v}`] : []))].join(" "),
    })),
    summary: `account snapshot ${s.id} (${s.account.label}${saved}): ${s.operations.length - incomplete.length} of ${s.operations.length} listings complete${names}${others}${incomplete.length > 0 ? `; ${incomplete.join(", ")}` : ""}`,
    actions: [...(unconfirmed === null ? [] : [unconfirmed]), ...listingActions(s)],
  };
}

/**
 * flareplan inspect [--account [--confirm-label <label>]]: takes the code snapshot; with --account also reads the
 * account through cf and saves it. --confirm-label is human-only (spec §13.1): it records the label's account in
 * registry.json, which nothing else writes (plan, wave-2 pinned decisions).
 */
export const inspect: Command = (argv, ctx) =>
  runCommand(ctx, "inspect", argv, { account: "boolean", "confirm-label": "string" }, async ({ flags, positionals, known }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ") });
    const confirmLabel = typeof flags["confirm-label"] === "string" ? flags["confirm-label"] : null;
    if (confirmLabel !== null) {
      // Before anything is read or written, so an agent's run changes nothing.
      requireTty("inspect --account --confirm-label");
      if (flags.account !== true) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "--confirm-label with --account", got: "--confirm-label" });
    }
    const root = await stateRootFor(flags, ctx);
    const m = await loadModel(root, { now: ctx.now, account: null });
    const code = codeSummary(m.code);
    const { result: codeResult, untrusted } = codeParts(m.code);
    if (flags.account !== true) return { parts: { results: [codeResult], actions: [], errors: [], untrusted, summary: code } };
    if (confirmLabel !== null) checkConfirmable(m, confirmLabel);
    const run = await inspectAccount(root, m, ctx, known, confirmLabel);
    const confirmed = run.confirmed === null ? "" : `; account label ${confirmLabel} confirmed in registry.json${run.confirmed === "replaced" ? ", replacing the account it mapped before" : ""}`;
    if ("action" in run) {
      return { parts: { results: [codeResult], actions: [run.action], errors: [], untrusted, summary: `${code}${confirmed}; account snapshot not taken` } };
    }
    // An unconfirmed snapshot stands for no environment yet, so only a saved one names the others.
    const elsewhere = run.unconfirmed === null ? envsElsewhere(m.settings, m.config, run.snapshot.account) : [];
    const a = accountParts(run.snapshot, run.unconfirmed, elsewhere);
    return { parts: { results: [codeResult, a.result], actions: a.actions, errors: [], untrusted: pushUnlisted([...untrusted], a.untrusted), summary: `${code}${confirmed}; ${a.summary}` } };
  });
