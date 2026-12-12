import { knownAccountHashes } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import { containsHomePath } from "../core/paths.ts";
import { cleanStoredReason, redactField } from "../core/redact.ts";
import type { Obligation } from "../core/schema/records.ts";
import { findObligation, remoteAllowedUntrusted, shownRemoteAllowed } from "../protocol/attest.ts";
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
  runCommand(ctx, "obligation", argv, { reason: "string" }, async ({ flags, positionals, known }) => {
    const [sub, id, ...rest] = positionals;
    const reason = typeof flags.reason === "string" ? flags.reason.trim() : "";
    if (sub !== "waive" || id === undefined || rest.length > 0 || reason === "" || reason.length > MAX_REASON) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: `${USAGE} (a reason of 1 to ${MAX_REASON} characters)`, got: positionals.join(" ") || "missing" });
    }
    assertId(id, "OBL");
    requireTty("obligation waive");
    const root = await stateRootFor(flags, ctx);
    // Free text is sanitized and redacted before it is stored (spec §14).
    const cleaned = cleanStoredReason(redactField(reason, known), { accountIds: known.accountIds, accountHashes: await knownAccountHashes(root) });
    if (!cleaned || cleaned.length > MAX_REASON) {
      throw new FlareplanError("E_VALIDATION", {
        path: "--reason",
        expected: `1 to ${MAX_REASON} characters after cleaning`,
        got: cleaned === "" ? "missing" : "too_long",
      });
    }
    if (containsHomePath(cleaned)) {
      throw new FlareplanError("E_VALIDATION", {
        path: "--reason",
        expected: "a reason without home-directory paths",
        got: "contains_home_path",
      });
    }
    const ledger = await openLedger(root);
    const { d, o } = findObligation(await ledger.list("Decision"), id);
    const waived: Obligation = { ...o, status: "waived", waived_reason: cleaned };
    const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
    const written = await ledger.write(
      "Decision",
      { ...content, obligations: d.obligations.map((x) => (x.id === id ? waived : x)) },
      { expectRevision: revision, actor: "human", now: ctx.now },
    );
    const adr = await refreshAdr(root, written, ctx.now);
    // The stored record keeps its names; the result shows one that holds a home path as `<binding>`.
    const allowed = waived.last_run?.remote_allowed;
    const shown: Obligation = allowed && waived.last_run ? { ...waived, last_run: { ...waived.last_run, remote_allowed: shownRemoteAllowed(allowed) } } : waived;
    return {
      parts: {
        results: [{ obligation: shown, decision: { id: d.id, revision: written.revision }, adr }],
        actions: [],
        errors: [],
        // The obligation's run record shows the binding names its last run was allowed to reach.
        untrusted: remoteAllowedUntrusted(waived.id, waived.last_run?.remote_allowed),
        summary: `${id}: waived by a person; a waiver is not a proof, so the findings that need this test stay unproven`,
      },
    };
  });
