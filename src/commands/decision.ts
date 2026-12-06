import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import { requireTty } from "../protocol/human.ts";
import { refreshAdr } from "../protocol/review.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

/**
 * flareplan decision review DEC: a person marks the decision and its registered tests as reviewed (spec §9.5, §13.1).
 * Human only: it refuses without a terminal before it reads or writes anything.
 */
export const decision: Command = (argv, ctx) =>
  runCommand(ctx, "decision", argv, {}, async ({ flags, positionals }) => {
    const [sub, id, ...rest] = positionals;
    if (sub !== "review" || id === undefined || rest.length > 0) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "flareplan decision review <DEC-…>", got: positionals.join(" ") || "missing" });
    }
    assertId(id, "DEC");
    requireTty("decision review");
    const root = await stateRootFor(flags, ctx);
    const ledger = await openLedger(root);
    const d = await ledger.read("Decision", id);
    if (!d) {
      const known = (await ledger.list("Decision")).map((x) => x.id);
      throw new FlareplanError("E_NOT_FOUND", { path: "argv", expected: "a recorded decision ID", got: id, did_you_mean: didYouMean(id, known) });
    }
    const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
    const written = await ledger.write(
      "Decision",
      { ...content, review: "reviewed", obligations: d.obligations.map((o) => ({ ...o, reviewed_by_human: true })) },
      { expectRevision: revision, actor: "human", now: ctx.now },
    );
    const adr = await refreshAdr(root, written, ctx.now);
    const tests = written.obligations.map((o) => ({ obligation: o.id, file: o.test.file, file_digest: o.test.file_digest }));
    return {
      parts: {
        results: [{ decision: { id, revision: written.revision, review: written.review }, tests_reviewed: tests, adr }],
        actions: [],
        errors: [],
        summary: `${id}: reviewed by a person; ${tests.length} registered test(s) no longer labelled agent-authored, unreviewed`,
      },
    };
  });
