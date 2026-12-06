import { readFileSync } from "node:fs";
import * as z from "zod";
import { makeAction } from "../../core/actions.ts";
import { canonicalize, type Digest, digestText } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { makeId } from "../../core/ids.ts";
import type { Fetcher } from "../../core/io.ts";
import type { Ledger, RecordContent } from "../../core/ledger.ts";
import { type Freshness, Key } from "../../core/schema/common.ts";
import { parseInput } from "../../core/schema/parse.ts";
import { type Decision, SourceFact } from "../../core/schema/records.ts";
import { fetchPage } from "./fetcher.ts";
import { matchQuote, type Nearest, pageUnits, projectQuote } from "./markdown.ts";
import { isSuspicious } from "./suspicious.ts";

// Fact intake and freshness (spec §8.3). A fact enters only after FlarePlan fetched its page from an allowed host and
// found the quote there; sync re-fetches and decides current / needs_review / stale / conflict / unavailable.

let seedCache: SourceFact[] | undefined;

/** The packaged seed facts (catalog/facts.seed.json). */
export function loadSeedFacts(): readonly SourceFact[] {
  seedCache ??= z.array(SourceFact).parse(JSON.parse(readFileSync(new URL("../../../catalog/facts.seed.json", import.meta.url), "utf8")));
  return seedCache;
}

// Seed facts overlaid by their ledger copies (as loadModel does), plus added facts, sorted by ID. `rev` holds the
// ledger revisions: a seed fact without a ledger copy is written with expectRevision null.
async function factState(ledger: Ledger): Promise<{ facts: SourceFact[]; rev: Map<string, Digest> }> {
  const byId = new Map(loadSeedFacts().map((f) => [f.id, f]));
  const rev = new Map<string, Digest>();
  for (const f of await ledger.list("SourceFact")) {
    byId.set(f.id, f);
    rev.set(f.id, f.revision);
  }
  return { facts: [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), rev };
}

export async function listFacts(ledger: Ledger): Promise<SourceFact[]> {
  return (await factState(ledger)).facts;
}

function contentOf(f: SourceFact): RecordContent<"SourceFact"> {
  const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = f;
  return content;
}

/** The matter a fact is about: an added fact's key (its ID minus the 4-hex suffix), or a seed fact's ID minus "SF-". */
export function topicOf(f: Pick<SourceFact, "id" | "origin">): string {
  const rest = f.id.slice("SF-".length);
  return f.origin === "added" ? rest.replace(/-[0-9a-f]{4}$/, "") : rest;
}

// The numbers a quote states; "100,000" and "100000" are one number.
// shortcut: only ASCII digit runs are compared, so a contradiction without digits stays current, "10 万" or "100k"
// against "100,000" is a conflict, and kanji numbers are not seen; `sources add` says so. Upgrade when real facts
// need units or words.
const numbersOf = (quote: string) => new Set((quote.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replaceAll(",", "")));
const within = (a: Set<string>, b: Set<string>) => [...a].every((n) => b.has(n));
const clashes = (a: Set<string>, b: Set<string>) => a.size > 0 && b.size > 0 && !within(a, b) && !within(b, a);

type Voice = Pick<SourceFact, "id" | "origin" | "quote" | "url">;

/**
 * The other facts of `fact`'s topic whose quotes disagree with its own. A stale or unavailable peer still disagrees:
 * its last verified quote stands. The one exception is a stale peer from `fact`'s own page: that page replaced the
 * peer's quote, which is an update, not a disagreement.
 */
export function disagreeing<T extends Voice & Pick<SourceFact, "freshness">>(facts: readonly T[], fact: Voice): T[] {
  const mine = numbersOf(fact.quote);
  return facts.filter(
    (o) => o.id !== fact.id && topicOf(o) === topicOf(fact) && !(o.freshness === "stale" && o.url === fact.url) && clashes(mine, numbersOf(o.quote)),
  );
}

/**
 * Facts on one topic whose quotes state numbers that neither contains are in conflict (spec §8.3). Both stay recorded
 * with their own fetched_at, and FlarePlan never picks one. A conflict is never resolved automatically: a stale or
 * unavailable fact keeps its own freshness, but its last verified quote still disagrees with the other pages, so
 * neither a quote leaving its page nor a failed fetch turns the other side current. Only a page's own update ends
 * it: once the old quote is stale, a fact of the page's new sentence no longer disagrees with it (see disagreeing).
 * Returns the freshness of every fact of the topic; only current and conflict facts change.
 */
export function markConflicts(facts: readonly (Voice & Pick<SourceFact, "freshness">)[], topicKey: string): Map<string, Freshness> {
  const mine = facts.filter((f) => topicOf(f) === topicKey);
  return new Map(
    mine.map((f) => {
      if (f.freshness === "stale" || f.freshness === "unavailable") return [f.id, f.freshness];
      return [f.id, disagreeing(mine, f).length > 0 ? "conflict" : "current"];
    }),
  );
}

const isRevisionConflict = (e: unknown): e is FlareplanError => e instanceof FlareplanError && e.code === "E_REVISION_CONFLICT";

/**
 * Runs `attempt`, and once more from a fresh read when another writer changed a fact in between (Review Focus 3).
 * A second clash stops with exit 3 and a fix asking for a new `sources sync`, which re-marks every topic it touches.
 */
async function withOneRetry<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (e) {
    if (!isRevisionConflict(e)) throw e;
  }
  try {
    return await attempt();
  } catch (e) {
    if (!isRevisionConflict(e)) throw e;
    const { code: _code, ...info } = e.info;
    throw new FlareplanError("E_REVISION_CONFLICT", {
      ...info,
      fix: makeAction("sources.sync", {
        kind: "fetch_source",
        actor: "agent",
        template: "facts_written_concurrently",
        argv: ["sources", "sync"],
        doneWhen: "sources sync finishes without a revision conflict",
      }),
    });
  }
}

// Re-marks conflicts on `topics` from a fresh read and writes each fact whose freshness changed.
function remark(ledger: Ledger, topics: ReadonlySet<string>, now: string): Promise<void> {
  return withOneRetry(async () => {
    const { facts, rev } = await factState(ledger);
    const byId = new Map(facts.map((x) => [x.id, x]));
    for (const topic of topics) {
      for (const [id, freshness] of markConflicts(facts, topic)) {
        const before = byId.get(id)!;
        if (freshness !== before.freshness) {
          await ledger.write("SourceFact", contentOf({ ...before, freshness }), { expectRevision: rev.get(id) ?? null, actor: "flareplan", now });
        }
      }
    }
  });
}

const AddInput = z.strictObject({
  url: z.string().min(1),
  key: Key,
  quote: z.string().min(1).max(600),
  claim: z.string().min(1).max(400),
  appliesTo: z.string().min(1).max(200).optional(),
});
export type AddInput = z.infer<typeof AddInput>;

/** E_QUOTE_NOT_FOUND. `nearest` is page text: callers put it in Envelope.untrusted, never in an Action or error. */
export class QuoteNotFoundError extends FlareplanError {
  readonly url: string;
  readonly nearest: readonly Nearest[];

  constructor(url: string, key: string, nearest: readonly Nearest[]) {
    super("E_QUOTE_NOT_FOUND", {
      path: "/quote",
      expected: "text that appears verbatim on the page",
      got: "not_found",
      fix: makeAction(`sources.add:${key}`, {
        kind: "retry_with_quote",
        actor: "agent",
        template: "quote_not_found",
        params: { key },
        argv: ["sources", "add", url, "--key", key, "--quote", "<a sentence from untrusted[]>", "--claim", "<claim>"],
        doneWhen: `a fact with key ${key} is recorded`,
      }),
    });
    this.url = url;
    this.nearest = nearest;
  }
}

/** `sources add`: records a fact only when its quote is on the freshly fetched page; then re-marks conflicts on its topic. */
export async function addFact(ledger: Ledger, f: Fetcher, input: AddInput, now: string): Promise<SourceFact> {
  const p = parseInput(AddInput, input, "argv");
  const { url, body } = await fetchPage(f, p.url);
  // Only the text matched against the page is kept. The projection drops Markdown and HTML (comments, <sup>, link
  // targets and titles, tag attributes) and invisible characters: none of that was verified, so none is stored.
  const quote = projectQuote(p.quote);
  const hit = matchQuote(pageUnits(body), quote, true);
  if (!hit.found) throw new QuoteNotFoundError(url.href, p.key, hit.nearest);
  const { facts, rev } = await factState(ledger);
  const id = makeId("SF", p.key, `${url.href}\0${quote}`);
  const taken = facts.find((x) => x.id === id);
  // A 4-hex suffix can collide: never write over another verified fact, a seed without a ledger copy included.
  if (taken && (taken.url !== url.href || taken.quote !== quote)) {
    throw new FlareplanError("E_VALIDATION", {
      path: "/key",
      expected: `a key whose fact ID is free (${id} holds another URL or quote)`,
      got: "id_collision",
      fix: makeAction(`sources.add:${p.key}:collision`, {
        kind: "retry_with_quote",
        actor: "agent",
        template: "fact_id_collision",
        params: { key: p.key, fact: id },
        argv: ["sources", "add", url.href, "--key", "<another key>", "--quote", "<the same quote>", "--claim", "<claim>"],
        doneWhen: "the fact is recorded under another key",
      }),
    });
  }
  const fact: RecordContent<"SourceFact"> = {
    id,
    url: url.href,
    section: hit.section,
    quote,
    context: hit.context,
    claim: p.claim,
    applies_to: p.appliesTo ?? "unspecified",
    fetched_at: now,
    context_digest: digestText(hit.context),
    quote_digest: digestText(quote),
    freshness: "current",
    needs_review: false,
    suspicious_content: isSuspicious(body),
    review: "unreviewed",
    origin: "added",
  };
  const topic = topicOf(fact);
  const freshness = markConflicts([...facts.filter((x) => x.id !== id), fact], topic).get(id)!;
  // A concurrent re-add of this same fact makes this write fail with E_REVISION_CONFLICT (exit 3): one writer wins.
  await ledger.write("SourceFact", { ...fact, freshness }, { expectRevision: rev.get(id) ?? null, actor: "agent", now });
  // The peers are re-marked from a fresh read, which also sees a fact another `sources add` wrote since the read above.
  await remark(ledger, new Set([topic]), now);
  return (await ledger.read("SourceFact", id))!;
}

/**
 * One fact against a fresh fetch of its page, before conflicts are marked: same context → current; quote kept but its
 * context changed → current and needs_review; quote gone → stale with an empty context, so the context digest (and
 * every decision dependency digest on this fact) changes; no page → unavailable, fetched_at kept. `suspicious` is the
 * page's isSuspicious result, when the caller already has it.
 */
export function refreshFact(fact: SourceFact, page: string | { reason: string }, now: string, suspicious?: boolean): SourceFact {
  if (typeof page !== "string") return { ...fact, freshness: "unavailable" };
  const suspicious_content = suspicious ?? isSuspicious(page);
  // An added fact holds the projected text it was verified as; a seed quote is the research's Markdown.
  const hit = matchQuote(pageUnits(page), fact.origin === "added" ? fact.quote : projectQuote(fact.quote));
  if (!hit.found) return { ...fact, freshness: "stale", context: "", context_digest: digestText(""), suspicious_content, fetched_at: now };
  const context_digest = digestText(hit.context);
  if (context_digest === fact.context_digest) return { ...fact, freshness: "current", suspicious_content, fetched_at: now };
  return { ...fact, freshness: "current", section: hit.section, context: hit.context, context_digest, needs_review: true, suspicious_content, fetched_at: now };
}

function citedFacts(decisions: readonly Decision[]): Set<string> {
  const ids = new Set<string>();
  for (const d of decisions) {
    for (const id of Object.keys(d.deps.facts)) ids.add(id);
    for (const ev of [...d.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence)), ...d.judgments.flatMap((j) => j.evidence)]) {
      if ("fact" in ev) ids.add(ev.fact);
    }
    for (const p of d.not_selected.flatMap((n) => n.reconsider_when)) if ("fact_changed" in p) ids.add(p.fact_changed);
  }
  return ids;
}

// Only a fetch refreshes fetched_at; a record that differs in nothing else is not rewritten.
const sameFact = (a: SourceFact, b: SourceFact) => canonicalize({ ...a, fetched_at: "" }) === canonicalize({ ...b, fetched_at: "" });

export interface SyncRow {
  id: string;
  freshness: Freshness;
  needs_review: boolean;
  changed: boolean;
  /** Why the page could not be read: a FlarePlan reason code such as http_404 or host_not_allowed. */
  reason?: string;
}

type Page = string | { reason: string };

/**
 * `sources sync`: re-fetches the page of every ledger fact and of every seed fact a decision cites (each URL once),
 * then re-marks conflicts on the topics involved. Writes only records that changed.
 */
export async function syncFacts(ledger: Ledger, f: Fetcher, now: string): Promise<SyncRow[]> {
  // Fetched once per URL, also when a revision clash makes the pass below run again from a fresh read.
  const pages = new Map<string, Promise<Page>>();
  const pageOf = (url: string): Promise<Page> => {
    let page = pages.get(url);
    if (page === undefined) {
      page = fetchPage(f, url).then(
        (p) => p.body,
        (e: unknown) => {
          if (e instanceof FlareplanError) return { reason: e.info.got ?? e.code };
          throw e;
        },
      );
      pages.set(url, page);
    }
    return page;
  };
  // The detector reads a whole page (up to 5 MB): once per page, not once per fact on it.
  const flagged = new Map<string, boolean>();
  const written = new Set<string>();
  return withOneRetry(async () => {
    const { facts, rev } = await factState(ledger);
    const cited = citedFacts(await ledger.list("Decision"));
    const targets = facts.filter((x) => rev.has(x.id) || cited.has(x.id));
    const next = new Map(facts.map((x) => [x.id, x]));
    const reasons = new Map<string, string>();
    for (const fact of targets) {
      let page = await pageOf(fact.url);
      let after: SourceFact;
      try {
        if (typeof page === "string" && !flagged.has(fact.url)) flagged.set(fact.url, isSuspicious(page));
        after = refreshFact(fact, page, now, flagged.get(fact.url));
      } catch {
        // A page the matcher cannot take is unreadable for this fact, never the end of the run. No error text is kept.
        page = { reason: "unreadable_page" };
        after = refreshFact(fact, page, now);
      }
      if (typeof page !== "string") reasons.set(fact.id, page.reason);
      next.set(fact.id, after);
    }
    for (const topic of new Set(targets.map(topicOf))) {
      for (const [id, freshness] of markConflicts([...next.values()], topic)) next.set(id, { ...next.get(id)!, freshness });
    }
    const isTarget = new Set(targets.map((x) => x.id));
    const rows: SyncRow[] = [];
    for (const before of facts) {
      const after = next.get(before.id)!;
      if (!sameFact(before, after)) {
        await ledger.write("SourceFact", contentOf(after), { expectRevision: rev.get(before.id) ?? null, actor: "flareplan", now });
        written.add(before.id);
      }
      if (!isTarget.has(before.id) && !written.has(before.id)) continue;
      const reason = reasons.get(before.id);
      // `changed` also covers a write made by the first pass, before a clash made this pass re-read the ledger.
      rows.push({ id: before.id, freshness: after.freshness, needs_review: after.needs_review, changed: written.has(before.id), ...(reason === undefined ? {} : { reason }) });
    }
    return rows;
  });
}
