import * as z from "zod";
import { conditionDigest } from "../changes/predicates.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import { type ConditionReview, type Decision, MAX_CONDITION_REVIEW_DAYS } from "../core/schema/records.ts";
import { requireTty } from "../protocol/human.ts";
import { refreshAdr } from "../protocol/review.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);
const plusDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
const JUDGE_FLAGS = ["candidate", "condition", "holds", "does-not-hold", "until"];
const USAGE = "flareplan decision review <DEC-…>, or flareplan decision judge <DEC-…> --candidate <key> --condition <n> (--holds | --does-not-hold) [--until YYYY-MM-DD]";

/** The content of a decision without the fields the ledger writes itself. */
function contentOf(d: Decision) {
  const { revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
  return content;
}

/**
 * flareplan decision review DEC: a person marks the decision and its registered tests as reviewed (spec §9.5, §13.1).
 * flareplan decision judge DEC …: a person judges one manual reconsider-when condition of a not-selected candidate,
 * until a date (decision 1 of docs/superpowers/specs/2026-12-10-decisions.md).
 * Human only: both refuse without a terminal before they read or write anything.
 */
export const decision: Command = (argv, ctx) =>
  runCommand(ctx, "decision", argv, { candidate: "string", condition: "string", holds: "boolean", "does-not-hold": "boolean", until: "string" }, async ({ flags, positionals }) => {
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

    if (sub === "judge") {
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
      const position = Number(str(flags.condition));
      const text = Number.isInteger(position) && position >= 1 ? conditions[position - 1] : undefined;
      if (text === undefined) {
        throw new FlareplanError("E_VALIDATION", { path: "--condition", expected: conditions.length > 0 ? `a number from 1 to ${conditions.length}` : "a candidate with a manual condition", got: (str(flags.condition) ?? "missing").slice(0, 40) });
      }
      const today = ctx.now.slice(0, 10);
      const cap = plusDays(today, MAX_CONDITION_REVIEW_DAYS);
      const until = str(flags.until) ?? cap;
      if (!(z.iso.date().safeParse(until).success && until > today && until <= cap)) {
        throw new FlareplanError("E_VALIDATION", { path: "--until", expected: `a date after ${today} and no later than ${cap}`, got: until.slice(0, 40) });
      }
      const review: ConditionReview = {
        candidate: n.candidate,
        condition_digest: conditionDigest(text),
        verdict: flags.holds === true ? "holds" : "does_not_hold",
        judged_at: ctx.now,
        valid_until: until,
      };
      // Keep one judgment per condition, and only those of conditions the decision still has that are valid today.
      const current = new Set(d.not_selected.flatMap((x) => x.reconsider_when.flatMap((p) => ("manual" in p ? [`${x.candidate}\0${conditionDigest(p.manual)}`] : []))));
      const kept = (d.condition_reviews ?? []).filter(
        (r) => !(r.candidate === review.candidate && r.condition_digest === review.condition_digest) && current.has(`${r.candidate}\0${r.condition_digest}`) && today <= r.valid_until,
      );
      const written = await ledger.write("Decision", { ...contentOf(d), condition_reviews: [...kept, review] }, { expectRevision: d.revision, actor: "human", now: ctx.now });
      const adr = await refreshAdr(root, written, ctx.now);
      const subject = `${id}#${n.candidate}#${position}`;
      return {
        parts: {
          results: [{ decision: { id, revision: written.revision }, condition: subject, verdict: review.verdict, valid_until: review.valid_until, adr }],
          actions: [],
          errors: [],
          // The condition's text is the agent's: shown so the person sees what they judged, but only in untrusted[].
          untrusted: [{ source: subject, provenance: "inferred", text: text.slice(0, 300) }],
          summary: `${subject}: a person judged that the condition ${review.verdict === "holds" ? "holds" : "does not hold"}, until ${review.valid_until}`,
        },
      };
    }

    const written = await ledger.write(
      "Decision",
      { ...contentOf(d), review: "reviewed", obligations: d.obligations.map((o) => ({ ...o, reviewed_by_human: true })) },
      { expectRevision: d.revision, actor: "human", now: ctx.now },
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
