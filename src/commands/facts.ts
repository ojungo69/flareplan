import { listFacts } from "../collect/sources/facts.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import type { SourceFact } from "../core/schema/records.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

// flareplan facts list | facts show <SF-id> | facts search <word>...
// Seed facts overlaid by their ledger copies, plus added facts: the same set check and review read.

const SUBCOMMANDS = ["list", "show", "search"];

function summaryOf(facts: SourceFact[]): string {
  const n = (p: (f: SourceFact) => boolean) => facts.filter(p).length;
  const fresh = (["current", "stale", "conflict", "unavailable"] as const).map((fr) => `${fr} ${n((f) => f.freshness === fr)}`).join(", ");
  return `${facts.length} facts (seed ${n((f) => f.origin === "seed")}, added ${n((f) => f.origin === "added")}): ${fresh}; needs_review ${n((f) => f.needs_review)}; suspicious ${n((f) => f.suspicious_content)}`;
}

export const facts: Command = (argv, ctx) =>
  runCommand(ctx, "facts", argv, {}, async ({ flags, positionals: [sub, ...args] }) => {
    const usable = (sub === "list" && args.length === 0) || (sub === "show" && args.length === 1) || (sub === "search" && args.length > 0);
    if (!usable) {
      throw new FlareplanError("E_VALIDATION", {
        path: "argv",
        expected: "flareplan facts list | facts show <SF-id> | facts search <word>...",
        got: [sub, ...args].join(" ") || "missing",
        allowed: SUBCOMMANDS,
        did_you_mean: didYouMean(sub ?? "", SUBCOMMANDS),
      });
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
