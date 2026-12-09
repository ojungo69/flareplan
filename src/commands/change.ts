import { didYouMean, FlareplanError } from "../core/errors.ts";
import { openLedger } from "../core/ledger.ts";
import { ImpId } from "../core/schema/common.ts";
import type { ChangeImpact } from "../core/schema/records.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

export const VERDICTS = ["still-valid", "needs-redecision", "dismissed"] as const;

/** flareplan change triage IMP-… --verdict <v>: the agent's answer to a recorded impact (spec §13.1). */
export const change: Command = (argv, ctx) =>
  runCommand(ctx, "change", argv, { verdict: "string" }, async ({ flags, positionals }) => {
    const [sub, id, ...extra] = positionals;
    if (sub !== "triage" || id === undefined || extra.length > 0) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "change triage IMP-… --verdict <verdict>", got: positionals.join(" ").slice(0, 80), allowed: ["triage"] });
    }
    const verdict = typeof flags.verdict === "string" ? flags.verdict : undefined;
    if (!verdict || !(VERDICTS as readonly string[]).includes(verdict)) {
      throw new FlareplanError("E_VALIDATION", { path: "--verdict", expected: "one of the verdicts", got: (verdict ?? "missing").slice(0, 40), allowed: [...VERDICTS], did_you_mean: verdict ? didYouMean(verdict.slice(0, 40), [...VERDICTS]) : undefined });
    }
    if (!ImpId.safeParse(id).success) throw new FlareplanError("E_BAD_ID", { path: "argv", expected: "IMP-<key>", got: id.slice(0, 80) });
    const ledger = await openLedger(await stateRootFor(flags, ctx));
    const rec = await ledger.read("ChangeImpact", id);
    if (!rec) {
      const ids = (await ledger.list("ChangeImpact")).map((i) => i.id);
      throw new FlareplanError("E_NOT_FOUND", { path: id, expected: "an existing impact ID", allowed: ids, did_you_mean: didYouMean(id, ids) });
    }
    let out: ChangeImpact = rec;
    if (rec.triage !== verdict) {
      const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = rec;
      out = await ledger.write("ChangeImpact", { ...content, triage: verdict as ChangeImpact["triage"] }, { expectRevision: revision, actor: "agent", now: ctx.now });
    }
    return { parts: { results: [out], actions: [], errors: [], summary: `${id} triaged as ${verdict}` } };
  });
