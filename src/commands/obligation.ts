import { FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import { redactOutput } from "../core/redact.ts";
import type { Obligation } from "../core/schema/records.ts";
import { findObligation } from "../protocol/attest.ts";
import { requireTty } from "../protocol/human.ts";
import { refreshAdr } from "../protocol/review.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const USAGE = 'flareplan obligation waive <OBL-…> --reason "<why>"';
const MAX_REASON = 500;

/**
 * flareplan obligation waive OBL --reason: a person decides an obligation will not be tested (spec §13.1). A waiver
 * is recorded with its reason and is never counted as a proof. Human only: refuses without a terminal.
 */
export const obligation: Command = (argv, ctx) =>
  runCommand(ctx, "obligation", argv, { reason: "string" }, async ({ flags, positionals }) => {
    const [sub, id, ...rest] = positionals;
    const reason = typeof flags.reason === "string" ? flags.reason.trim() : "";
    if (sub !== "waive" || id === undefined || rest.length > 0 || reason === "" || reason.length > MAX_REASON) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: `${USAGE} (a reason of 1 to ${MAX_REASON} characters)`, got: positionals.join(" ") || "missing" });
    }
    assertId(id, "OBL");
    requireTty("obligation waive");
    const root = await stateRootFor(flags, ctx);
    const ledger = await openLedger(root);
    const { d, o } = findObligation(await ledger.list("Decision"), id);
    // Free text is pattern-redacted before it is stored (spec §14).
    const waived: Obligation = { ...o, status: "waived", waived_reason: redactOutput(reason, { accountIds: [] }) };
    const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
    const written = await ledger.write(
      "Decision",
      { ...content, obligations: d.obligations.map((x) => (x.id === id ? waived : x)) },
      { expectRevision: revision, actor: "human", now: ctx.now },
    );
    const adr = await refreshAdr(root, written, ctx.now);
    return {
      parts: {
        results: [{ obligation: waived, decision: { id: d.id, revision: written.revision }, adr }],
        actions: [],
        errors: [],
        summary: `${id}: waived by a person; a waiver is not a proof, so the findings that need this test stay unproven`,
      },
    };
  });
