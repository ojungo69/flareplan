import { listFacts, resolveConflict, retireFact, reviewFact } from "../collect/sources/facts.ts";
import { publicFact } from "../collect/sources/public-text.ts";
import { knownAccountHashes } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import type { Envelope, Untrusted } from "../core/schema/actions.ts";
import type { SourceFact } from "../core/schema/records.ts";
import { requireTty } from "../protocol/human.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

// flareplan facts list | facts show <SF-id> | facts search <word>... | facts resolve <SF-id> --reason <why> | facts review <SF-id> | facts retire <SF-id> --reason <why>
// Seed facts overlaid by their ledger copies, plus added facts: the same set check and review read.

const SUBCOMMANDS = ["list", "show", "search", "resolve", "review", "retire"];

/**
 * The page's own words in each fact (heading, quote, context), listed in untrusted[] wherever a fact is shown
 * (spec §13.2). The envelope clips each entry to 300 characters; the result keeps the whole text.
 */
export function factOutput(facts: readonly SourceFact[]) {
  const results = facts.map(publicFact);
  const untrusted: Untrusted[] = results.flatMap(f => "source_text" in f ? [] :
    (["section", "quote", "context"] as const).flatMap(k => f[k] ? [{ source: `${f.id}#${k}`, provenance: "documented" as const, text: f[k] }] : []));
  return { results, untrusted };
}

function summaryOf(facts: SourceFact[]): string {
  const n = (p: (f: SourceFact) => boolean) => facts.filter(p).length;
  const fresh = (["current", "stale", "conflict", "unavailable"] as const).map((fr) => `${fr} ${n((f) => f.freshness === fr)}`).join(", ");
  return `${facts.length} facts (seed ${n((f) => f.origin === "seed")}, added ${n((f) => f.origin === "added")}): ${fresh}; needs_review ${n((f) => f.needs_review)}; suspicious ${n((f) => f.suspicious_content)}`;
}

/** Whether `facts <sub>` got the arguments it takes; --reason belongs to resolve and retire only. */
const usable = (sub: string | undefined, args: string[], reason: string | undefined): boolean =>
  ((sub === "list" && args.length === 0) ||
    (sub === "show" && args.length === 1) ||
    (sub === "search" && args.length > 0) ||
    (sub === "resolve" && args.length === 1 && reason !== undefined) ||
    (sub === "review" && args.length === 1) ||
    (sub === "retire" && args.length === 1 && reason !== undefined)) &&
  (sub === "resolve" || sub === "retire" || reason === undefined);

export const facts: Command = (argv, ctx) =>
  runCommand(ctx, "facts", argv, { reason: "string" }, async ({ flags, positionals: [sub, ...args], known }) => {
    const reason = typeof flags.reason === "string" ? flags.reason : undefined;
    if (!usable(sub, args, reason)) {
      throw new FlareplanError("E_VALIDATION", {
        path: "argv",
        expected: "flareplan facts list | facts show <SF-id> | facts search <word>... | facts resolve <SF-id to keep> --reason <why> | facts review <SF-id> | facts retire <SF-id> --reason <why>",
        got: [sub, ...args].join(" ") || "missing",
        allowed: SUBCOMMANDS,
        did_you_mean: didYouMean(sub ?? "", SUBCOMMANDS),
      });
    }
    if (sub === "resolve") {
      const id = assertId(args[0]!, "SF");
      // FlarePlan never picks a side of a conflict, and neither may the agent: a person runs this in a terminal.
      requireTty("facts resolve");
      const root = await stateRootFor(flags, ctx);
      const { kept, setAside } = await resolveConflict(
        await openLedger(root),
        id,
        reason!,
        ctx.now,
        { accountIds: known.accountIds, accountHashes: await knownAccountHashes(root) },
      );
      return { parts: { ...factOutput([kept, ...setAside]), actions: [], errors: [], summary: `${kept.id}: ${kept.freshness}; set aside ${setAside.map((f) => f.id).join(", ")}` } };
    }
    if (sub === "review") {
      const id = assertId(args[0]!, "SF");
      // Only a person says a changed fact was looked at; sync sets the flag and never clears it.
      requireTty("facts review");
      const reviewed = await reviewFact(await openLedger(await stateRootFor(flags, ctx)), id, ctx.now);
      return { parts: { ...factOutput([reviewed]), actions: [], errors: [], summary: `${id}: reviewed by a person` } };
    }
    if (sub === "retire") {
      const id = assertId(args[0]!, "SF");
      requireTty("facts retire");
      const root = await stateRootFor(flags, ctx);
      const retired = await retireFact(
        await openLedger(root),
        id,
        reason!,
        ctx.now,
        { accountIds: known.accountIds, accountHashes: await knownAccountHashes(root) },
      );
      const result = {
        id: retired.id,
        revision: retired.revision,
        freshness: retired.freshness,
        needs_review: retired.needs_review,
        suspicious_content: retired.suspicious_content,
        origin: retired.origin,
        updated_at: retired.updated_at,
        updated_by: retired.updated_by,
        ...(retired.retired ? { retired: retired.retired } : {}),
      };
      return { parts: { results: [result], actions: [], errors: [], untrusted: factOutput([retired]).untrusted, summary: `${id}: retired` } };
    }
    const all = await listFacts(await openLedger(await stateRootFor(flags, ctx)));
    let found = all;
    if (sub === "show") {
      const id = assertId(args[0]!, "SF");
      found = all.filter((f) => f.id === id);
      if (found.length === 0) {
        throw new FlareplanError("E_UNKNOWN_FACT", { path: "argv", expected: "a known fact ID", got: id, did_you_mean: didYouMean(id, all.map((f) => f.id)) });
      }
    } else if (sub === "search") {
      const words = args.map((w) => w.toLowerCase());
      found = all.filter((f) => {
        const text = [f.id, f.url, f.section, f.quote, f.claim, f.applies_to].join("\n").toLowerCase();
        return words.every((w) => text.includes(w));
      });
    }
    return {
      parts: { ...factOutput(found), actions: [], errors: [], summary: summaryOf(found) },
      // Without --json the whole list is its summary line, not every fact's page text.
      ...(sub === "list" ? { render: (env: Envelope) => `${env.command}: ${env.state} - ${env.summary}` } : {}),
    };
  });
