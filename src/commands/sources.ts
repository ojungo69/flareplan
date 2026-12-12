import { type AddInput, addFact, disagreeing, listFacts, QuoteNotFoundError, syncFacts, topicOf } from "../collect/sources/facts.ts";
import { fetchSourcePage } from "../collect/sources/fetcher.ts";
import { pageSentences, splitSections } from "../collect/sources/markdown.ts";
import { isShareableSourceText } from "../collect/sources/public-text.ts";
import { isSuspicious } from "../collect/sources/suspicious.ts";
import { makeAction } from "../core/actions.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { type Ledger, openLedger } from "../core/ledger.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { SourceFact } from "../core/schema/records.ts";
import { type Command, type CommandContext, type CommandOutput, type Flags, runCommand, stateRootFor } from "./context.ts";
import { factOutput } from "./facts.ts";

// flareplan sources add <url> --key <key> --quote <text> --claim <text> [--applies-to <text>]
//                  sources sync
//                  sources show <url> [--grep <word>]
// Page text never reaches an Action or the summary: it goes to Envelope.untrusted (spec §8.3, §13.2).

const OWN = { key: "string", quote: "string", claim: "string", "applies-to": "string", grep: "string" } as const;
const USAGE: Record<string, { args: number; flags: string[] }> = {
  add: { args: 1, flags: ["key", "quote", "claim", "applies-to"] },
  sync: { args: 0, flags: [] },
  show: { args: 1, flags: ["grep"] },
};
const SUBCOMMANDS = Object.keys(USAGE);
const MAX_LINES = 100;

function usage(sub: string | undefined, positionals: string[], flags: Flags): void {
  const u = sub === undefined ? undefined : USAGE[sub];
  if (!u) {
    throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "flareplan sources add|sync|show", got: sub ?? "missing", allowed: SUBCOMMANDS, did_you_mean: didYouMean(sub ?? "", SUBCOMMANDS) });
  }
  if (positionals.length !== u.args) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: `${u.args} argument(s) after "sources ${sub}"`, got: String(positionals.length) });
  const stray = Object.keys(flags).filter((k) => k in OWN && !u.flags.includes(k));
  if (stray.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: `only ${u.flags.map((f) => `--${f}`).join(", ") || "global flags"} with "sources ${sub}"`, got: `--${stray[0]}` });
}

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);

/**
 * FlarePlan never picks a side of a conflict (spec §8.3), so each topic in conflict waits on a person, who keeps one
 * of its conflict facts with `facts resolve` at a terminal. That holds after the outdated page is fixed too: its old
 * quote, now stale, still disagrees until the person sets it aside.
 */
function conflictActions(facts: readonly SourceFact[]): Action[] {
  const byTopic = new Map<string, string[]>();
  for (const f of facts) if (f.freshness === "conflict") byTopic.set(topicOf(f), [...(byTopic.get(topicOf(f)) ?? []), f.id]);
  return [...byTopic].map(([topic, ids]) =>
    makeAction(`facts.conflict:${topic}`, {
      kind: "resolve_conflict",
      actor: "user",
      blocking: ids,
      template: "facts_disagree",
      params: { facts: ids.join(" ") },
      argv: ["facts", "resolve", "<fact to keep>", "--reason", "<why>"],
      options: ids,
      doneWhen: `no fact on ${topic} is in conflict`,
    }),
  );
}

// Stated on every add, so an agent does not read "current" as "no other source disagrees".
const NUMBERS_ONLY = "conflict check compares only the numbers in quotes under one key";

export const sources: Command = (argv, ctx) =>
  runCommand(ctx, "sources", argv, OWN, async ({ flags, positionals: [sub, ...args] }): Promise<CommandOutput> => {
    usage(sub, args, flags);
    if (sub === "show") {
      const { url, body } = await fetchSourcePage(ctx.fetcher, args[0]!);
      const grep = str(flags.grep)?.toLowerCase();
      const lines = grep === undefined
        ? splitSections(body).flatMap((s) => (s.heading ? [{ heading: s.heading, text: s.heading }] : []))
        : pageSentences(body).filter((s) => s.text.toLowerCase().includes(grep));
      const visible = lines.filter(l => isShareableSourceText(l.heading) && isShareableSourceText(l.text));
      const untrusted: Untrusted[] = visible.slice(0, MAX_LINES).map((l) => ({ source: `${url.href}#${l.heading}`, provenance: "documented", text: l.text }));
      const what = grep === undefined ? "headings" : "matching sentences";
      const summary = [`${lines.length} ${what}`];
      if (visible.length < lines.length) summary.push(`${lines.length - visible.length} private entries withheld`);
      if (visible.length > MAX_LINES) summary.push(`first ${MAX_LINES} in untrusted`);
      return {
        parts: {
          results: [{ url: url.href, [grep === undefined ? "headings" : "matches"]: lines.length, suspicious_content: isSuspicious(body),
            ...(visible.length !== lines.length ? { withheld: lines.length - visible.length } : {}),
          }],
          actions: [],
          errors: [],
          untrusted,
          summary: summary.join(", "),
        },
      };
    }
    const ledger = await openLedger(await stateRootFor(flags, ctx));
    if (sub === "sync") {
      return { parts: await syncSources(ledger, ctx) };
    }
    // Missing flags stay undefined: addFact validates its input and names each missing field.
    const input = { url: args[0], key: str(flags.key), quote: str(flags.quote), claim: str(flags.claim), appliesTo: str(flags["applies-to"]) } as AddInput;
    try {
      const fact = await addFact(ledger, ctx.fetcher, input, ctx.now);
      const all = await listFacts(ledger);
      // A stale peer from another page, or an unavailable one, still disagrees, so it is named too.
      const peers = disagreeing(all, fact);
      const conflict = peers.length > 0 ? `; in conflict with ${peers.map((p) => `${p.id} (${p.freshness})`).join(", ")}` : "";
      const suspicious = fact.suspicious_content ? "; the page holds instruction-like text (suspicious_content)" : "";
      const aside = fact.set_aside ? `; set aside for ${fact.set_aside.kept}` : fact.retired ? "; retired" : "";
      return {
        parts: {
          ...factOutput([fact, ...peers]),
          actions: conflictActions(all.filter((f) => topicOf(f) === topicOf(fact))),
          errors: [],
          // The peer list goes last: the summary is clipped at 300 characters, and results name every peer.
          summary: `${fact.id}: ${fact.freshness}${aside}${suspicious}; ${NUMBERS_ONLY}${conflict}`,
        },
      };
    } catch (e) {
      // Returned, not thrown: runCommand's error path would drop the nearest sentences.
      if (!(e instanceof QuoteNotFoundError)) throw e;
      const untrusted: Untrusted[] = e.nearest.map((n) => ({ source: `${e.url}#${n.heading}`, provenance: "documented", text: n.snippet }));
      return { parts: { results: [], actions: [], errors: [...e.infos], untrusted, summary: `quote not found on the page; ${untrusted.length} nearest sentences in untrusted` } };
    }
  });

export async function syncSources(ledger: Ledger, ctx: CommandContext) {
  const rows = await syncFacts(ledger, ctx.fetcher, ctx.now);
  const syncedRows = rows.filter((r) => r.reason !== "retired");
  const n = (p: (r: (typeof rows)[number]) => boolean) => syncedRows.filter(p).length;
  const counts = (["current", "stale", "conflict", "unavailable"] as const).map((fr) => `${fr} ${n((r) => r.freshness === fr)}`).join(", ");
  const synced = new Set(syncedRows.map((r) => r.id));
  const actions = conflictActions((await listFacts(ledger)).filter((f) => synced.has(f.id)));
  const scopeFailures = syncedRows.filter(row => row.reason === "different_product_or_index" || row.reason === "live_index_incomplete" || row.reason === "product_redirect_host");
  if (scopeFailures.length) actions.push(makeAction("sources.sync:product-scope", {
    kind: "fetch_source", actor: "either", blocking: scopeFailures.map(row => row.id), template: "source.product-scope",
    argv: ["sources", "sync"], options: ["Retry the official indexes or inspect catalog links and withdraw an obsolete association."],
    doneWhen: "each affected source has verified product ownership or its obsolete link is removed and its source is rechecked",
  }));
  for (const row of syncedRows.filter(r => r.reason === "private_source_text" || r.reason === "private_source_url")) {
    actions.push(makeAction(`sources.sync:${row.id}:private-text`, {
      kind: "fetch_source", actor: "either", blocking: [row.id], template: "source.private-passage",
      argv: ["sources", "sync"],
      options: ["Retry when the source provides a public passage. A person may retire the fact if its passage stays private."],
      doneWhen: `fact ${row.id} is verified against a public passage or retired with facts retire`,
    }));
  }
  return { results: rows, actions, errors: [], summary: `synced ${syncedRows.length} facts: ${counts}; needs_review ${n((r) => r.needs_review)}; changed ${n((r) => r.changed)}` };
}
