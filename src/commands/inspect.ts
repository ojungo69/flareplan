import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { cfTransport } from "../collect/account/cf.ts";
import { profileOf, resolveAccountTarget, targetLabel } from "../collect/account/identity.ts";
import { takeAccountSnapshot } from "../collect/account/inventory.ts";
import { saveAccountSnapshot } from "../collect/account/store.ts";
import type { Transport } from "../collect/account/transport.ts";
import { makeAction } from "../core/actions.ts";
import type { Digest } from "../core/canonical.ts";
import { loadModel } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import type { StateRoot } from "../core/paths.ts";
import { loadRegistry, saveRegistry } from "../core/registry.ts";
import { type AccountSnapshot, OpName } from "../core/schema/account.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { CodeSnapshot } from "../core/schema/code.ts";
import type { Model } from "../core/schema/model.ts";
import { type CommandContext, type Command, type Known, runCommand, stateRootFor } from "./context.ts";

/** Keeps the repo's account in registry.json (label and hash only), so later runs map the label without the config. */
async function register(repo: string, project: string, label: string, hash: Digest): Promise<void> {
  const reg = await loadRegistry();
  await saveRegistry({
    ...reg,
    accounts: reg.accounts.some((a) => a.label === label) ? reg.accounts : [...reg.accounts, { label, hash }],
    projects: [...reg.projects.filter((p) => p.repo !== repo), { repo, project, account_label: label }],
  });
}

/** Resolves the target account and takes its snapshot; returns an Action instead when the user must act first. */
async function inspectAccount(root: StateRoot, m: Model, ctx: CommandContext, known: Known): Promise<AccountSnapshot | Action> {
  const label = targetLabel(m.settings);
  // cf reads cloudflare.config.ts and .env from its working directory, so it runs in a fresh empty one.
  const cwd = await mkdtemp(join(root.privateDir, "cf-"));
  try {
    const cf = cfTransport(ctx.exec, { profile: profileOf(m.settings, label), cwd });
    // Every raw ID is redacted from output as soon as it is held, on every path (spec §14).
    const t: Transport = {
      ...cf,
      async whoami() {
        const identity = await cf.whoami();
        known.accountIds.push(...identity.accounts.map((a) => a.id));
        return identity;
      },
    };
    const target = resolveAccountTarget(m.settings, m.config, await t.whoami(), await loadRegistry());
    if (!("accountId" in target)) return target;
    const snapshot = await takeAccountSnapshot(t, target, OpName.options, ctx.now);
    await saveAccountSnapshot(root, snapshot);
    // Only a label flareplan.yaml names is registered; "unlabeled" or a label read from the registry adds nothing.
    if (snapshot.identity_consistent && label !== null) await register(root.repo, m.settings.project, label, snapshot.account.hash);
    return snapshot;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const codeSummary = (c: CodeSnapshot) => `code snapshot ${c.id}: ${c.files.length} files, ${c.facts.length} facts, ${c.scope.not_examined.length} not examined`;

function accountParts(s: AccountSnapshot): { result: unknown; untrusted: Untrusted[]; summary: string; actions: Action[] } {
  const { resources, ...rest } = s;
  const counts: Record<string, number> = {};
  for (const r of resources) counts[r.type] = (counts[r.type] ?? 0) + 1;
  const incomplete = s.operations.filter((o) => o.status !== "complete").map((o) => `${o.op} ${o.status}`);
  const actions = s.identity_consistent
    ? []
    : [
        makeAction(`inspect:account:${s.id}`, {
          kind: "refresh_snapshot",
          actor: "agent",
          template: "identity_changed_during_listing",
          argv: ["inspect", "--account"],
          doneWhen: "an account snapshot with identity_consistent true",
        }),
      ];
  return {
    // Resource names and titles come from the account, so they are untrusted text, not part of the result (spec §13.2).
    result: { ...rest, resource_counts: counts },
    untrusted: resources.map((r) => ({
      source: `account snapshot ${s.id}`,
      provenance: "observed",
      text: [r.type, ...Object.entries(r).flatMap(([k, v]) => (k !== "type" && typeof v === "string" ? [`${k}=${v}`] : []))].join(" "),
    })),
    summary: `account snapshot ${s.id} (${s.account.label}): ${s.operations.length - incomplete.length} of ${s.operations.length} listings complete${incomplete.length > 0 ? `; ${incomplete.join(", ")}` : ""}`,
    actions,
  };
}

/** flareplan inspect [--account]: takes the code snapshot; with --account also reads the account through cf and saves it. */
export const inspect: Command = (argv, ctx) =>
  runCommand(ctx, "inspect", argv, { account: "boolean" }, async ({ flags, positionals, known }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ") });
    const root = await stateRootFor(flags, ctx);
    const m = await loadModel(root, { now: ctx.now, account: null });
    const code = codeSummary(m.code);
    if (flags.account !== true) return { parts: { results: [m.code], actions: [], errors: [], summary: code } };
    const account = await inspectAccount(root, m, ctx, known);
    if (account.kind !== "AccountSnapshot") {
      return { parts: { results: [m.code], actions: [account], errors: [], summary: `${code}; account snapshot not taken` } };
    }
    const a = accountParts(account);
    return { parts: { results: [m.code, a.result], actions: a.actions, errors: [], untrusted: a.untrusted, summary: `${code}; ${a.summary}` } };
  });
