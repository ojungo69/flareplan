import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { ALLOWLIST } from "../collect/account/allowlist.ts";
import { cfTransport } from "../collect/account/cf.ts";
import { profileOf, resolveAccountTarget, targetLabel, unconfirmedLabelAction } from "../collect/account/identity.ts";
import { takeAccountSnapshot } from "../collect/account/inventory.ts";
import { clearAccountSnapshot, saveAccountSnapshot } from "../collect/account/store.ts";
import type { Transport } from "../collect/account/transport.ts";
import { makeAction } from "../core/actions.ts";
import { loadModel } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import type { StateRoot } from "../core/paths.ts";
import { loadRegistry } from "../core/registry.ts";
import { type AccountSnapshot, OpName } from "../core/schema/account.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { CodeSnapshot } from "../core/schema/code.ts";
import type { Model } from "../core/schema/model.ts";
import { type CommandContext, type Command, type Known, runCommand, stateRootFor } from "./context.ts";

/**
 * Resolves the target account and takes its snapshot; returns an Action instead when the user must act first.
 * Only a confirmed account's snapshot is saved, and none older survives the run: `check` reads the latest
 * snapshot as the project's account (spec §8.2, §14).
 */
async function inspectAccount(root: StateRoot, m: Model, ctx: CommandContext, known: Known): Promise<{ snapshot: AccountSnapshot; unconfirmed: Action | null } | Action> {
  // First, so a refused, failed or unconfirmed run cannot leave another account's snapshot behind.
  await clearAccountSnapshot(root);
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
    // An unconfirmed label is shown, not saved: check would read the snapshot as the settings' account.
    const unconfirmed = unconfirmedLabelAction(m.settings, snapshot.account.label);
    if (unconfirmed === null) await saveAccountSnapshot(root, snapshot);
    return { snapshot, unconfirmed };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const codeSummary = (c: CodeSnapshot) => `code snapshot ${c.id}: ${c.files.length} files, ${c.facts.length} facts, ${c.scope.not_examined.length} not examined`;

const RETRY = ["inspect", "--account"];
// Names reach stdout capped per resource type, so a large account cannot flood the caller; the snapshot keeps all.
const MAX_NAMES_PER_TYPE = 50;

/**
 * A denied listing names its permission right away (spec §8.2). Output cf prints in a shape FlarePlan does not
 * read is the user's to resolve, since re-running inspect prints it again; an operation cf has no command for
 * needs nobody.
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
    const doneWhen = `${o.op} is listed completely`;
    if (o.status === "denied") {
      const { requiredPermission: permission, fact } = ALLOWLIST[o.op];
      const params = { op: o.op, permission, ...(fact === null ? {} : { fact }) };
      return [makeAction(`inspect:account:${o.op}`, { kind: "grant_permission", actor: "user", template: "listing_denied", params, argv: RETRY, doneWhen })];
    }
    if (o.status === "unsupported") {
      if (o.reason === "no_cf_command") return [];
      const params = { op: o.op, ...(o.reason === null ? {} : { reason: o.reason }), ...(s.cf_version === null ? {} : { cf_version: s.cf_version }) };
      const drift = `${doneWhen}: cf prints it in a shape FlarePlan reads (a cf version FlarePlan supports)`;
      return [makeAction(`inspect:account:${o.op}`, { kind: "ask_user", actor: "user", template: "cf_output_unrecognized", params, argv: RETRY, doneWhen: drift })];
    }
    if (o.status !== "partial" && o.status !== "error") return [];
    const params = { op: o.op, status: o.status, ...(o.reason === null ? {} : { reason: o.reason }) };
    return [makeAction(`inspect:account:${o.op}`, { kind: "refresh_snapshot", actor: "agent", template: "listing_incomplete", params, argv: RETRY, doneWhen })];
  });
}

function accountParts(s: AccountSnapshot, unconfirmed: Action | null): { result: unknown; untrusted: Untrusted[]; summary: string; actions: Action[] } {
  const { resources, ...rest } = s;
  const counts: Record<string, number> = {};
  const shown = resources.filter((r) => (counts[r.type] = (counts[r.type] ?? 0) + 1) <= MAX_NAMES_PER_TYPE);
  const incomplete = s.operations.filter((o) => o.status !== "complete").map((o) => `${o.op} ${o.status}`);
  // Counts come first: the envelope clips the summary at 300 characters.
  const names = shown.length < resources.length ? `, ${shown.length} of ${resources.length} names shown` : "";
  const saved = unconfirmed === null ? "" : ", not saved until the account is confirmed";
  return {
    // Resource names and titles come from the account, so they are untrusted text, not part of the result (spec §13.2).
    result: { ...rest, resource_counts: counts },
    untrusted: shown.map((r) => ({
      source: `account snapshot ${s.id}`,
      provenance: "observed",
      text: [r.type, ...Object.entries(r).flatMap(([k, v]) => (k !== "type" && typeof v === "string" ? [`${k}=${v}`] : []))].join(" "),
    })),
    summary: `account snapshot ${s.id} (${s.account.label}${saved}): ${s.operations.length - incomplete.length} of ${s.operations.length} listings complete${names}${incomplete.length > 0 ? `; ${incomplete.join(", ")}` : ""}`,
    actions: [...(unconfirmed === null ? [] : [unconfirmed]), ...listingActions(s)],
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
    if (!("snapshot" in account)) {
      return { parts: { results: [m.code], actions: [account], errors: [], summary: `${code}; account snapshot not taken` } };
    }
    const a = accountParts(account.snapshot, account.unconfirmed);
    return { parts: { results: [m.code, a.result], actions: a.actions, errors: [], untrusted: a.untrusted, summary: `${code}; ${a.summary}` } };
  });
