import { listFacts, resolveConflict, reviewFact } from "../collect/sources/facts.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import type { SourceFact } from "../core/schema/records.ts";
import { requireTty } from "../protocol/human.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

// flareplan facts list | facts show <SF-id> | facts search <word>... | facts resolve <SF-id> --reason <why> | facts review <SF-id>
// Seed facts overlaid by their ledger copies, plus added facts: the same set check and review read.

const SUBCOMMANDS = ["list", "show", "search", "resolve", "review"];

function summaryOf(facts: SourceFact[]): string {
  const n = (p: (f: SourceFact) => boolean) => facts.filter(p).length;
  const fresh = (["current", "stale", "conflict", "unavailable"] as const).map((fr) => `${fr} ${n((f) => f.freshness === fr)}`).join(", ");
  return `${facts.length} facts (seed ${n((f) => f.origin === "seed")}, added ${n((f) => f.origin === "added")}): ${fresh}; needs_review ${n((f) => f.needs_review)}; suspicious ${n((f) => f.suspicious_content)}`;
}

export const facts: Command = (argv, ctx) =>
  runCommand(ctx, "facts", argv, { reason: "string" }, async ({ flags, positionals: [sub, ...args] }) => {
    const reason = typeof flags.reason === "string" ? flags.reason : undefined;
    const usable =
      (sub === "list" && args.length === 0) ||
      (sub === "show" && args.length === 1) ||
      (sub === "search" && args.length > 0) ||
      (sub === "resolve" && args.length === 1 && reason !== undefined) ||
      (sub === "review" && args.length === 1);
    if (!usable || (sub !== "resolve" && reason !== undefined)) {
      throw new FlareplanError("E_VALIDATION", {
        path: "argv",
        expected: "flareplan facts list | facts show <SF-id> | facts search <word>... | facts resolve <SF-id to keep> --reason <why> | facts review <SF-id>",
        got: [sub, ...args].join(" ") || "missing",
        allowed: SUBCOMMANDS,
        did_you_mean: didYouMean(sub ?? "", SUBCOMMANDS),
      });
    }
    if (sub === "review") {
      const id = assertId(args[0]!, "SF");
      // Only a person's review clears needs_review: the agent that synced the fact must not clear its own flag.
      requireTty("facts review");
      const fact = await reviewFact(await openLedger(await stateRootFor(flags, ctx)), id, ctx.now);
      return { parts: { results: [fact], actions: [], errors: [], summary: `${fact.id}: reviewed, needs_review cleared` } };
    }
    if (sub === "resolve") {
      const id = assertId(args[0]!, "SF");
      // FlarePlan never picks a side of a conflict, and neither may the agent: a person runs this in a terminal.
      requireTty("facts resolve");
      const { kept, setAside } = await resolveConflict(await openLedger(await stateRootFor(flags, ctx)), id, reason!, ctx.now);
      return { parts: { results: [kept, ...setAside], actions: [], errors: [], summary: `${kept.id}: ${kept.freshness}; set aside ${setAside.map((f) => f.id).join(", ")}` } };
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
    return { parts: { results: found, actions: [], errors: [], summary: summaryOf(found) } };
  });
