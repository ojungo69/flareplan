import * as z from "zod";
import { conditionDigest, keptConditionReviews } from "../changes/predicates.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { type Ledger, openLedger } from "../core/ledger.ts";
import type { StateRoot } from "../core/paths.ts";
import { type ConditionReview, conditionReviewCap, type Decision } from "../core/schema/records.ts";
import { requireTty } from "../protocol/human.ts";
import { refreshAdr } from "../protocol/review.ts";
import { type Command, type CommandContext, type CommandOutput, type Flags, type Known, runCommand, stateRootFor } from "./context.ts";

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);
const JUDGE_FLAGS = ["candidate", "condition", "holds", "does-not-hold", "until"];
const USAGE = "flareplan decision review <DEC-…>, or flareplan decision judge <DEC-…> --candidate <key> --condition <n> (--holds | --does-not-hold) [--until YYYY-MM-DD]";

/** The content of a decision without the fields the ledger writes itself. */
function contentOf(d: Decision) {
  const { revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
  return content;
}

/** decision judge: a person's judgment of one manual reconsider-when condition of a not-selected candidate, until a date. */
async function judge(d: Decision, flags: Flags, ctx: CommandContext, root: StateRoot, ledger: Ledger, known: Known): Promise<CommandOutput> {
  if (d.status === "superseded" || d.status === "deprecated") {
    throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a decision that is not superseded or deprecated (its conditions are no longer reconsidered)", got: d.status });
  }
  if ((flags.holds === true) === (flags["does-not-hold"] === true)) {
    throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "exactly one of --holds and --does-not-hold", allowed: ["--holds", "--does-not-hold"] });
  }
  const candidate = str(flags.candidate);
  const keys = d.not_selected.map((n) => n.candidate);
  const n = d.not_selected.find((x) => x.candidate === candidate);
  if (!n) {
    throw new FlareplanError("E_NOT_FOUND", { path: "--candidate", expected: "a candidate this decision did not select", got: (candidate ?? "missing").slice(0, 80), allowed: keys, did_you_mean: didYouMean((candidate ?? "").slice(0, 80), keys) });
  }
  const conditions = n.reconsider_when.flatMap((p) => ("manual" in p ? [p.manual] : []));
  const raw = str(flags.condition) ?? "";
  const position = /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : 0;
  const text = position >= 1 ? conditions[position - 1] : undefined;
  if (text === undefined) {
    throw new FlareplanError("E_VALIDATION", { path: "--condition", expected: conditions.length > 0 ? `a number from 1 to ${conditions.length}` : "a candidate with a manual condition", got: (str(flags.condition) ?? "missing").slice(0, 40) });
  }
  // Days are UTC dates, as ctx.now is; a judgment holds through the whole of its last day.
  const today = ctx.now.slice(0, 10);
  const cap = conditionReviewCap(today);
  const until = str(flags.until) ?? cap;
  if (!(z.iso.date().safeParse(until).success && until >= today && until <= cap)) {
    throw new FlareplanError("E_VALIDATION", { path: "--until", expected: `a UTC date from ${today} to ${cap}`, got: until.slice(0, 40) });
  }
  const review: ConditionReview = {
    candidate: n.candidate,
    condition_digest: conditionDigest(text),
    verdict: flags.holds === true ? "holds" : "does_not_hold",
    judged_at: ctx.now,
    valid_until: until,
  };
  // One judgment per condition: the new one replaces any earlier one of the same candidate and text.
  const kept = keptConditionReviews(d, d.not_selected, ctx.now).filter((r) => !(r.candidate === review.candidate && r.condition_digest === review.condition_digest));
  const written = await ledger.write("Decision", { ...contentOf(d), condition_reviews: [...kept, review] }, { expectRevision: d.revision, actor: "human", now: ctx.now });
  const adr = await refreshAdr(root, written, ctx.now, { known });
  // Identical text is one condition: the judgment covers every position where it appears.
  const subjects = conditions.flatMap((t, i) => (t === text ? [`${d.id}#${n.candidate}#${i + 1}`] : []));
  const subject = subjects.join(", ");
  return {
    parts: {
      results: [{ decision: { id: d.id, revision: written.revision }, conditions: subjects, verdict: review.verdict, valid_until: review.valid_until, adr }],
      actions: [],
      errors: [],
      // The condition's text is the agent's: shown so the person sees what they judged, but only in untrusted[].
      untrusted: [{ source: subjects[0]!, provenance: "inferred", text: text.slice(0, 300) }],
      summary: `${subject}: a person judged that the condition ${review.verdict === "holds" ? "holds" : "does not hold"}, through ${review.valid_until} (UTC)`,
    },
  };
}

/**
 * flareplan decision review DEC: a person marks the decision and its registered tests as reviewed (spec §9.5, §13.1).
 * flareplan decision judge DEC …: a person judges one manual reconsider-when condition of a not-selected candidate,
 * until a date (decision 1 of docs/superpowers/specs/2026-12-10-decisions.md).
 * Human only: both refuse without a terminal before they read or write anything.
 */
export const decision: Command = (argv, ctx) =>
  runCommand(ctx, "decision", argv, { candidate: "string", condition: "string", holds: "boolean", "does-not-hold": "boolean", until: "string" }, async ({ flags, positionals, known }) => {
    const [sub, id, ...rest] = positionals;
    if ((sub !== "review" && sub !== "judge") || id === undefined || rest.length > 0) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: USAGE, got: positionals.join(" ") || "missing", allowed: ["review", "judge"] });
    }
    if (sub === "review" && JUDGE_FLAGS.some((f) => flags[f] !== undefined)) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "flareplan decision review <DEC-…>, without the flags of decision judge" });
    }
    assertId(id, "DEC");
    requireTty(`decision ${sub}`);
    const root = await stateRootFor(flags, ctx);
    const ledger = await openLedger(root);
    const d = await ledger.read("Decision", id);
    if (!d) {
      const known = (await ledger.list("Decision")).map((x) => x.id);
      throw new FlareplanError("E_NOT_FOUND", { path: "argv", expected: "a recorded decision ID", got: id, did_you_mean: didYouMean(id, known) });
    }

    if (sub === "judge") return judge(d, flags, ctx, root, ledger, known);

    const written = await ledger.write(
      "Decision",
      { ...contentOf(d), review: "reviewed", obligations: d.obligations.map((o) => ({ ...o, reviewed_by_human: true })) },
      { expectRevision: d.revision, actor: "human", now: ctx.now },
    );
    const adr = await refreshAdr(root, written, ctx.now, { known });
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
