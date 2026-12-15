import { readProductLinks } from "../../discover/project-catalog.ts";
import { productSourceChecks, productSourceFetcher } from "../../discover/product-source.ts";
import { DIRECTORY_URL } from "../../discover/directory.ts";
import { LLMS_URL, PORTFOLIO_URL } from "../../discover/product-index.ts";
import { loadCatalog, loadSeedFacts } from "../../discover/catalog.ts";
import * as z from "zod";
import { makeAction } from "../../core/actions.ts";
import { canonicalize, type Digest, digestText } from "../../core/canonical.ts";
import { didYouMean, FlareplanError } from "../../core/errors.ts";
import { ID_SUFFIX_LEN, LEGACY_ID_SUFFIX_LEN, legacyId, makeId } from "../../core/ids.ts";
import { readInOrder, type Fetcher } from "../../core/io.ts";
import type { Ledger, LedgerWriteEntry, RecordContent } from "../../core/ledger.ts";
import { containsHomePath } from "../../core/paths.ts";
import { cleanStoredReason, type StoredReasonRedactOpts } from "../../core/redact.ts";
import { type Freshness, Key } from "../../core/schema/common.ts";
import { parseInput } from "../../core/schema/parse.ts";
import { type Decision, SourceFact } from "../../core/schema/records.ts";
import { fetchSourcePage } from "./fetcher.ts";
import { matchQuote, type Nearest, pageUnits, projectQuote, type Unit } from "./markdown.ts";
import { isShareableSourceText } from "./public-text.ts";
import { isSuspicious } from "./suspicious.ts";

// Fact intake and freshness (spec §8.3). A fact enters only after FlarePlan fetched its page from an allowed host and
// found the quote there; sync re-fetches and decides current / needs_review / stale / conflict / unavailable.

export { loadSeedFacts };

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

/** Only committed freshness counts. An unavailable page neither starts nor ends a regression. */
function freshnessEpisode(before: SourceFact | undefined, freshness: Freshness): SourceFact["freshness_episode"] {
  const previous = before?.freshness_episode;
  const wasRegressed = before?.freshness === "unavailable"
    ? previous?.regressed === true
    : before?.freshness === "stale" || before?.freshness === "conflict";
  const regressed = freshness === "unavailable" ? wasRegressed : freshness !== "current";
  const recoveries = (previous?.recoveries ?? 0) + (wasRegressed && !regressed ? 1 : 0);
  // Freshness itself identifies the first episode except while verification is unavailable.
  return recoveries > 0 || (freshness === "unavailable" && regressed) ? { regressed, recoveries } : undefined;
}

const ADDED_SUFFIX = new RegExp(`-(?:[0-9a-f]{${ID_SUFFIX_LEN}}|[0-9a-f]{${LEGACY_ID_SUFFIX_LEN}})$`);

/** The matter a fact is about: an added fact's key (minus its legacy or current suffix), or a seed fact's ID minus "SF-". */
export function topicOf(f: Pick<SourceFact, "id" | "origin">): string {
  const rest = f.id.slice("SF-".length);
  return f.origin === "added" ? rest.replace(ADDED_SUFFIX, "") : rest;
}

// The numbers a quote states; "100,000" and "100000" are one number.
// shortcut: only ASCII digit runs are compared, so a contradiction without digits stays current, "10 万" or "100k"
// against "100,000" is a conflict, and kanji numbers are not seen; `sources add` says so. Upgrade when real facts
// need units or words.
const numbersOf = (quote: string) => new Set((quote.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replaceAll(",", "")));
const within = (a: Set<string>, b: Set<string>) => [...a].every((n) => b.has(n));
const clashes = (a: Set<string>, b: Set<string>) => a.size > 0 && b.size > 0 && !within(a, b) && !within(b, a);

type Voice = Pick<SourceFact, "id" | "origin" | "quote" | "url" | "freshness" | "set_aside"> & { retired?: SourceFact["retired"] };

/**
 * The text that was matched against the page: an added fact holds the projection it was verified as; a seed quote is
 * the research's Markdown, verified as its projection. Projecting stored text again can change it (`\*all\*`).
 */
const verifiedText = (f: Pick<SourceFact, "origin" | "quote">) => (f.origin === "added" ? f.quote : projectQuote(f.quote));

/**
 * The other facts of `fact`'s topic whose quotes disagree with its own. A stale or unavailable peer still disagrees:
 * its last verified quote stands, whatever its page states now. Facts a person set aside (`facts resolve`) or
 * retired (`facts retire`) are no longer active voices. A stale peer from `fact`'s own page was replaced by that
 * page and no longer disagrees with it. A new fact from one page cannot end a conflict between two pages.
 */
export function disagreeing<T extends Voice>(facts: readonly T[], fact: Omit<Voice, "freshness">): T[] {
  if (fact.set_aside || fact.retired) return [];
  const mine = numbersOf(verifiedText(fact));
  return facts.filter(
    (o) =>
      o.id !== fact.id &&
      topicOf(o) === topicOf(fact) &&
      !o.set_aside &&
      !o.retired &&
      !(o.freshness === "stale" && o.url === fact.url) &&
      clashes(mine, numbersOf(verifiedText(o))),
  );
}

/**
 * Facts on one topic whose quotes state numbers that neither contains are in conflict (spec §8.3). Both stay recorded
 * with their own fetched_at, and FlarePlan never picks one. A conflict is never resolved automatically: a stale or
 * unavailable fact keeps its own freshness, but its last verified quote still disagrees with the other pages, so
 * neither a quote leaving its page, nor a failed fetch, nor a new sentence of that page turns the other side current.
 * A person can end it with `facts resolve` by setting the other side aside, or with `facts retire` by retiring
 * the last disagreeing peer. Set-aside and retired facts stay stale. Within one page, a quote the page replaced
 * (stale) no longer disagrees with that page's other facts.
 * Returns the freshness of every fact of the topic.
 */
export function markConflicts(facts: readonly Voice[], topicKey: string): Map<string, Freshness> {
  const mine = facts.filter((f) => topicOf(f) === topicKey);
  return new Map(
    mine.map((f) => {
      if (f.set_aside || f.retired) return [f.id, "stale"];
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
    const entries: LedgerWriteEntry<"SourceFact">[] = [];
    for (const topic of topics) {
      for (const [id, freshness] of markConflicts(facts, topic)) {
        const before = byId.get(id)!;
        if (freshness !== before.freshness) {
          const after = { ...before, freshness, freshness_episode: freshnessEpisode(before, freshness) };
          entries.push({ content: contentOf(after), expectRevision: rev.get(id) ?? null, actor: "flareplan", now });
        }
      }
    }
    if (entries.length > 0) await ledger.writeBatch("SourceFact", entries);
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
  // Only the text matched against the page is kept. The projection drops Markdown and HTML (comments, <sup>, link
  // targets and titles, tag attributes) and invisible characters: none of that was verified, so none is stored.
  const quote = projectQuote(p.quote);
  const scoped = await scopedSourceReads(ledger, f, now, fact => topicOf(fact) === p.key && fact.quote === quote);
  const { url, body } = await fetchSourcePage(scoped, p.url);
  const hit = matchQuote(pageUnits(body), quote, true, isShareableSourceText);
  if (!hit.found && hit.withheld) {
    throw new FlareplanError("E_NOT_ALLOWED", {
      path: "/quote", got: "private_source_text",
      expected: "a public quotation whose heading and surrounding sentence can be recorded in full",
      fix: makeAction(`sources.add:${p.key}:private-text`, {
        kind: "retry_with_quote", actor: "agent", template: "source.private-passage",
        argv: ["sources", "add", "<public product documentation URL>", "--key", p.key, "--quote", "<public quotation>", "--claim", "<claim>"],
        doneWhen: "a shareable primary-source passage supports the claim, or the decision defers the option for lack of evidence",
      }),
    });
  }
  if (!hit.found) throw new QuoteNotFoundError(url.href, p.key, hit.nearest);
  const { facts, rev } = await factState(ledger);
  const freshId = makeId("SF", p.key, `${url.href}\0${quote}`);
  const sameFact = (x: SourceFact) => x.url === url.href && x.quote === quote;
  const oldId = legacyId(freshId);
  const legacy = facts.find((x) => x.id === oldId && sameFact(x));
  const taken = legacy ?? facts.find((x) => x.id === freshId);
  const id = taken?.id ?? freshId;
  // A suffix can collide: never write over another verified fact, a seed without a ledger copy included.
  if (taken && !sameFact(taken)) {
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
  // A re-add verifies the quote again; it never rewrites what decisions cite the fact for. The fix re-runs it with the
  // recorded values: another key would file the same quote again as a new topic, which only a new claim calls for.
  const appliesTo = p.appliesTo ?? "unspecified";
  if (taken && (taken.claim !== p.claim || taken.applies_to !== appliesTo)) {
    const field = taken.claim !== p.claim ? "claim" : "applies_to";
    const show = `facts show ${id}`;
    throw new FlareplanError("E_VALIDATION", {
      path: field === "claim" ? "/claim" : "/appliesTo",
      expected: `the ${field} recorded for ${id} (${show}): a recorded fact keeps it, and a new claim takes another key`,
      got: `changed_${field}`,
      fix: makeAction(`sources.add:${p.key}:changed`, {
        kind: "retry_with_quote",
        actor: "agent",
        template: "fact_claim_changed",
        params: { key: p.key, fact: id },
        argv: ["sources", "add", url.href, "--key", p.key, "--quote", "<the same quote>", "--claim", `<the claim that ${show} prints>`, "--applies-to", `<the applies_to that ${show} prints>`],
        doneWhen: `${id} is verified again with its recorded claim and applies_to`,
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
    applies_to: appliesTo,
    fetched_at: now,
    context_digest: digestText(hit.context),
    quote_digest: digestText(quote),
    freshness: "current",
    // As in sync: a changed sentence around the quote waits for the next full review, and only a review clears it.
    needs_review: taken?.retired ? false : taken !== undefined && (taken.needs_review || taken.context_digest !== digestText(hit.context)),
    suspicious_content: isSuspicious(body),
    review: taken?.review ?? "unreviewed",
    origin: "added",
    // Re-adding a quote a person set aside or retired never revives it.
    ...(taken?.set_aside ? { set_aside: taken.set_aside } : {}),
    ...(taken?.retired ? { retired: taken.retired } : {}),
  };
  const topic = topicOf(fact);
  const freshness = markConflicts([...facts.filter((x) => x.id !== id), fact], topic).get(id)!;
  // A concurrent re-add of this same fact makes this write fail with E_REVISION_CONFLICT (exit 3): one writer wins.
  await ledger.write("SourceFact", { ...fact, freshness, freshness_episode: freshnessEpisode(taken, freshness) }, { expectRevision: rev.get(id) ?? null, actor: "agent", now });
  // The peers are re-marked from a fresh read, which also sees a fact another `sources add` wrote since the read above.
  await remark(ledger, new Set([topic]), now);
  return (await ledger.read("SourceFact", id))!;
}

/** Strips hidden characters, collapses whitespace, and redacts credentials, account IDs, emails, and home paths before storing reasons. */
function cleanReason(reason: string, opts?: StoredReasonRedactOpts): string {
  return cleanStoredReason(reason, opts);
}

/**
 * `facts resolve`, a person's choice in a conflict (spec §8.3; the command allows it only at a terminal): keeps
 * `keepId` and sets aside every fact of its topic that disagrees with it, recording when, why and for which fact.
 * Set-aside facts are stale from then on and no longer count; a later fact that disagrees opens a new conflict.
 */
export async function resolveConflict(ledger: Ledger, keepId: string, reason: string, now: string, redactOpts?: StoredReasonRedactOpts): Promise<{ kept: SourceFact; setAside: SourceFact[] }> {
  const why = cleanReason(reason, redactOpts);
  if (why === "" || why.length > 300) {
    throw new FlareplanError("E_VALIDATION", { path: "/reason", expected: "why the kept fact is right, in 1 to 300 characters", got: why === "" ? "missing" : "too_long" });
  }
  if (containsHomePath(why)) {
    throw new FlareplanError("E_VALIDATION", { path: "/reason", expected: "a reason without home-directory paths", got: "contains_home_path" });
  }
  const before = await listFacts(ledger);
  const keep = before.find((f) => f.id === keepId);
  if (!keep) throw new FlareplanError("E_UNKNOWN_FACT", { path: "argv", expected: "a known fact ID", got: keepId, did_you_mean: didYouMean(keepId, before.map((f) => f.id)) });
  if (keep.set_aside || keep.retired || (keep.freshness !== "current" && keep.freshness !== "conflict")) {
    const got = keep.set_aside ? "set_aside" : keep.retired ? "retired" : keep.freshness;
    throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a fact whose quote was on its page at the last fetch, not set aside or retired", got });
  }
  // The person decided on the facts that disagreed when they looked; one added since is not set aside unseen.
  const losers = new Set(disagreeing(before, keep).map((f) => f.id));
  if (losers.size === 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a fact that another fact disagrees with", got: "no_conflict" });
  await withOneRetry(async () => {
    const { facts, rev } = await factState(ledger);
    // The kept fact is checked again on every pass, and included in the batch under its own revision: two opposite
    // resolves touch disjoint losers, so checking the kept fact's revision in the batch makes one of them clash.
    const kept = facts.find((f) => f.id === keep.id);
    if (!kept || kept.set_aside || kept.retired || (kept.freshness !== "current" && kept.freshness !== "conflict")) {
      const got = kept === undefined ? "missing" : kept.set_aside ? "set_aside" : kept.retired ? "retired" : kept.freshness;
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a fact whose quote was on its page at the last fetch, not set aside or retired", got });
    }
    const entries: LedgerWriteEntry<"SourceFact">[] = [
      { content: contentOf(kept), expectRevision: rev.get(kept.id) ?? null, actor: "human", now },
    ];
    for (const f of facts) {
      if (!losers.has(f.id) || f.set_aside) continue;
      const set_aside = { at: now, kept: keep.id, reason: why };
      const after = { ...f, freshness: "stale" as const, freshness_episode: freshnessEpisode(f, "stale"), set_aside };
      entries.push({ content: contentOf(after), expectRevision: rev.get(f.id) ?? null, actor: "human", now });
    }
    await ledger.writeBatch("SourceFact", entries);
  });
  await remark(ledger, new Set([topicOf(keep)]), now);
  const after = await listFacts(ledger);
  return { kept: after.find((f) => f.id === keep.id)!, setAside: after.filter((f) => losers.has(f.id)) };
}

/**
 * `facts retire`, a person's retirement of a stale or unavailable fact (`facts retire`, terminal only).
 * Clears `needs_review` while keeping `freshness: "stale"` so it never counts as current again.
 */
export async function retireFact(ledger: Ledger, id: string, reason: string, now: string, redactOpts?: StoredReasonRedactOpts): Promise<SourceFact> {
  const why = cleanReason(reason, redactOpts);
  if (why === "" || why.length > 300) {
    throw new FlareplanError("E_VALIDATION", { path: "/reason", expected: "why this stale or unavailable fact is being retired, in 1 to 300 characters", got: why === "" ? "missing" : "too_long" });
  }
  if (containsHomePath(why)) {
    throw new FlareplanError("E_VALIDATION", { path: "/reason", expected: "a reason without home-directory paths", got: "contains_home_path" });
  }
  const { facts, rev } = await factState(ledger);
  const f = facts.find((x) => x.id === id);
  if (!f) throw new FlareplanError("E_UNKNOWN_FACT", { path: "argv", expected: "a known fact ID", got: id, did_you_mean: didYouMean(id, facts.map((x) => x.id)) });
  if (f.set_aside || (f.freshness !== "stale" && f.freshness !== "unavailable")) {
    const got = f.set_aside ? "set_aside" : f.freshness;
    throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a stale or unavailable fact, not set aside", got });
  }
  if (f.freshness !== "stale" || f.retired?.reason !== why || f.needs_review) {
    await ledger.write("SourceFact", contentOf({ ...f, freshness: "stale", freshness_episode: freshnessEpisode(f, "stale"), needs_review: false, retired: { at: now, reason: why } }), { expectRevision: rev.get(id) ?? null, actor: "human", now });
  }
  await remark(ledger, new Set([topicOf(f)]), now);
  return (await ledger.read("SourceFact", id))!;
}

/**
 * `facts review`, a person's check of a fact flagged needs_review (spec §8.3; the command allows it only at a
 * terminal): marks it reviewed and clears the flag. Only a person clears it: sync keeps it and only sets it.
 */
export async function reviewFact(ledger: Ledger, id: string, now: string): Promise<SourceFact> {
  const { facts, rev } = await factState(ledger);
  const f = facts.find((x) => x.id === id);
  if (!f) throw new FlareplanError("E_UNKNOWN_FACT", { path: "argv", expected: "a known fact ID", got: id, did_you_mean: didYouMean(id, facts.map((x) => x.id)) });
  if (f.set_aside || f.retired || f.freshness === "unavailable" || f.freshness === "stale") {
    const got = f.set_aside ? "set_aside" : f.retired ? "retired" : f.freshness;
    throw new FlareplanError("E_VALIDATION", {
      path: "argv",
      expected: "a current fact whose quote is verified on its page, not set aside or retired",
      got,
      ...(f.set_aside || f.retired
        ? {}
        : f.freshness === "stale"
          ? {
              fix: makeAction(`facts:retire:${f.id}`, {
                kind: "ask_user",
                actor: "user",
                blocking: [f.id],
                template: "fact_stale_retire",
                params: { fact: f.id },
                argv: ["facts", "retire", f.id, "--reason", "<why>"],
                doneWhen: `fact ${f.id} is retired or verified current again`,
              }),
            }
          : {
              fix: makeAction(`sources:sync:${f.id}`, {
                kind: "ask_user",
                actor: "agent",
                blocking: [f.id],
                template: "source_sync_needed",
                params: { fact: f.id },
                argv: ["sources", "sync"],
                doneWhen: `fact ${f.id} is current after sources sync and ready for facts review, or retired with facts retire ${f.id} --reason <why> if permanently unavailable`,
              }),
            }),
    });
  }
  if (!f.needs_review && f.review === "reviewed") return f;
  await ledger.write("SourceFact", contentOf({ ...f, needs_review: false, review: "reviewed" }), { expectRevision: rev.get(id) ?? null, actor: "human", now });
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
  return refreshOn(fact, pageUnits(page), suspicious ?? isSuspicious(page), now);
}

// refreshFact on a page already split, so that each page is split once however many facts cite it.
function refreshOn(fact: SourceFact, page: readonly Unit[], suspicious_content: boolean, now: string): SourceFact {
  const hit = matchQuote(page, verifiedText(fact), false, isShareableSourceText);
  if (!hit.found && hit.withheld) return { ...fact, freshness: "unavailable" };
  if (!hit.found) return { ...fact, freshness: "stale", context: "", context_digest: digestText(""), suspicious_content, fetched_at: now };
  const context_digest = digestText(hit.context);
  // An added fact's section is the page's heading, so a renamed heading is followed; a seed's is a curated label and stays.
  if (context_digest === fact.context_digest) return { ...fact, ...(fact.origin === "added" ? { section: hit.section } : {}), freshness: "current", suspicious_content, fetched_at: now };
  return { ...fact, freshness: "current", section: hit.section, context: hit.context, context_digest, needs_review: true, suspicious_content, fetched_at: now };
}

function citedFacts(decisions: readonly Decision[], catalog: ReturnType<typeof loadCatalog>): Set<string> {
  const ids = new Set<string>();
  const stages = new Map(catalog.products.map(p => [p.id, p.status.fact_ids]));
  for (const d of decisions) {
    for (const id of Object.keys(d.deps.facts)) ids.add(id);
    for (const ev of [...d.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence)), ...d.judgments.flatMap((j) => j.evidence)]) {
      if ("fact" in ev) ids.add(ev.fact);
    }
    const watches = d.not_selected.flatMap(n => n.reconsider_when);
    for (const id of watches.flatMap(p => {
      if ("fact_changed" in p) return [p.fact_changed];
      if ("product_status" in p) return stages.get(p.product_status.product) ?? [];
      return [];
    })) ids.add(id);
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

const FETCH_CONCURRENCY = 4;

// A fetched page, split and checked for injected instructions once; or why it could not be read.
type Page = { units: Unit[]; suspicious: boolean; finalUrl: string } | { reason: string };

async function scopedSourceReads(ledger: Ledger, fetcher: Fetcher, now: string, relevant: (fact: SourceFact) => boolean): Promise<Fetcher> {
  const links = await readProductLinks(ledger.root);
  if (links.length === 0) return fetcher;
  const facts = await ledger.list("SourceFact");
  const byId = new Map(facts.filter(relevant).map(fact => [fact.id, fact.url]));
  const owners = new Map<string, Set<string>>();
  for (const link of links) {
    const url = byId.get(link.fact);
    if (!url) continue;
    const products = owners.get(url) ?? new Set<string>();
    products.add(link.product);
    owners.set(url, products);
  }
  return productSourceFetcher(fetcher, now, owners);
}

// An index may also be the page a regular fact cites. Share those responses with the ownership reader.
const INDEX_URLS = new Set([DIRECTORY_URL, LLMS_URL, PORTFOLIO_URL]);
function shareIndexReads(fetcher: Fetcher): Fetcher {
  const indexes = new Map<string, ReturnType<Fetcher>>();
  return url => {
    if (!INDEX_URLS.has(url.href)) return fetcher(url);
    let response = indexes.get(url.href);
    if (!response) {
      response = fetcher(url);
      indexes.set(url.href, response);
    }
    return response;
  };
}

async function readSyncPage(fetcher: Fetcher, url: string): Promise<Page> {
  let finalUrl = url;
  try {
    const { body } = await fetchSourcePage(async requested => {
      const response = await fetcher(requested);
      finalUrl = response.finalUrl;
      return response;
    }, url);
    try {
      return { units: pageUnits(body), suspicious: isSuspicious(body), finalUrl };
    } catch {
      return { reason: "unreadable_page" };
    }
  } catch (e) {
    if (e instanceof FlareplanError) return { reason: e.info.got ?? e.code };
    throw e;
  }
}

type ReadFact = { fact: SourceFact; reason?: string };

/** The same freshness and redirect rules apply to public comparisons and decision rechecks. */
function readFact(fact: SourceFact, page: Page, now: string): ReadFact {
  const unavailable = (reason: string): ReadFact => ({ fact: { ...fact, freshness: "unavailable" }, reason });
  if ("reason" in page) return unavailable(page.reason);
  try {
    if (fact.origin === "seed") {
      const requested = new URL(fact.url);
      const final = new URL(page.finalUrl);
      requested.hash = "";
      final.hash = "";
      if (final.href !== requested.href) return unavailable("source_moved");
    }
    const updated = refreshOn(fact, page.units, page.suspicious, now);
    return updated.freshness === "unavailable" ? unavailable("private_source_text") : { fact: updated };
  } catch {
    // A passage the matcher cannot read must not block the remaining pages.
    return unavailable("unreadable_page");
  }
}

/** Check only the requested packaged references. A public comparison never reads or updates a project ledger. */
export async function checkSeedFacts(ids: ReadonlySet<string>, fetcher: Fetcher, now: string) {
  const pages = new Map<string, SourceFact[]>();
  for (const fact of loadSeedFacts()) {
    if (!ids.has(fact.id)) continue;
    const group = pages.get(fact.url) ?? [];
    group.push(fact);
    pages.set(fact.url, group);
  }
  const checked = new Map<string, ReadFact>();
  const pending = pages.entries();
  const read = async ([url, group]: [string, SourceFact[]]) => {
    const page = await readSyncPage(fetcher, url);
    for (const fact of group) checked.set(fact.id, readFact(fact, page, now));
  };
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, pages.size) }, () => readInOrder(pending, read)));
  return checked;
}

/** Cache the source page per URL, and validate the redirect independently for each fact that has a product link. */
async function syncSourceReads(ledger: Ledger, fetcher: Fetcher, now: string) {
  const links = await readProductLinks(ledger.root);
  const byFact = new Map<string, Set<string>>();
  for (const link of links) {
    const owners = byFact.get(link.fact) ?? new Set<string>();
    owners.add(link.product);
    byFact.set(link.fact, owners);
  }
  const fetch = links.length ? shareIndexReads(fetcher) : fetcher;
  const checks = productSourceChecks(fetch, now);
  const pages = new Map<string, Promise<Page>>();
  const pageOf = (url: string): Promise<Page> => {
    let page = pages.get(url);
    if (!page) {
      page = readSyncPage(fetch, url);
      pages.set(url, page);
    }
    return page;
  };
  const forFact = async (fact: SourceFact): Promise<Page> => {
    const page = await pageOf(fact.url);
    const products = byFact.get(fact.id);
    if (!products || "reason" in page) return page;
    try {
      const check = await checks(products);
      check(fact.url);
      check(page.finalUrl);
      return page;
    } catch (e) {
      if (e instanceof FlareplanError) return { reason: e.info.got ?? e.code };
      throw e;
    }
  };
  return { pageOf, forFact };
}

/**
 * `sources sync`: re-fetches the page of every ledger fact and of every seed fact a decision cites (each URL once),
 * then re-marks conflicts on the topics involved. Writes only records that changed.
 */
export async function syncFacts(ledger: Ledger, fetcher: Fetcher, now: string): Promise<SyncRow[]> {
  const written = new Set<string>();
  return withOneRetry(async () => {
    // A retry sees the new ledger, link set, index listings and source pages.
    const reads = await syncSourceReads(ledger, fetcher, now);
    const { facts, rev } = await factState(ledger);
    const cited = citedFacts(await ledger.list("Decision"), loadCatalog());
    const targets = facts.filter((x) => rev.has(x.id) || cited.has(x.id));
    const fetchTargets = targets.filter((x) => !x.retired);
    // Distinct pages are fetched a few at a time (one docs host: not more), then judged in order below.
    const urls = new Set(fetchTargets.map((x) => x.url));
    const queue = urls.values();
    await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, urls.size) }, () => readInOrder(queue, reads.pageOf)));
    const next = new Map(facts.map((x) => [x.id, x]));
    const reasons = new Map<string, string>();
    await readInOrder(targets.values(), async fact => {
      if (fact.retired) {
        next.set(fact.id, { ...fact, freshness: "stale", needs_review: false });
        reasons.set(fact.id, "retired");
        return;
      }
      const result = readFact(fact, await reads.forFact(fact), now);
      if (result.reason) reasons.set(fact.id, result.reason);
      next.set(fact.id, result.fact);
    });
    for (const topic of new Set(targets.map(topicOf))) {
      for (const [id, freshness] of markConflicts([...next.values()], topic)) next.set(id, { ...next.get(id)!, freshness });
    }
    const isTarget = new Set(fetchTargets.map((x) => x.id));
    const pending: { id: string; entry: LedgerWriteEntry<"SourceFact"> }[] = [];
    const afterById = new Map<string, SourceFact>();
    for (const before of facts) {
      const refreshed = next.get(before.id)!;
      const after = { ...refreshed, freshness_episode: freshnessEpisode(before, refreshed.freshness) };
      afterById.set(before.id, after);
      if (!sameFact(before, after)) {
        pending.push({
          id: before.id,
          entry: { content: contentOf(after), expectRevision: rev.get(before.id) ?? null, actor: "flareplan", now },
        });
      }
    }
    if (pending.length > 0) {
      await ledger.writeBatch("SourceFact", pending.map((p) => p.entry));
      for (const p of pending) written.add(p.id);
    }
    const rows: SyncRow[] = [];
    for (const before of facts) {
      if (!isTarget.has(before.id) && !written.has(before.id)) continue;
      const after = afterById.get(before.id)!;
      const reason = reasons.get(before.id);
      // `changed` also covers a write made by the first pass, before a clash made this pass re-read the ledger.
      rows.push({ id: before.id, freshness: after.freshness, needs_review: after.needs_review, changed: written.has(before.id), ...(reason === undefined ? {} : { reason }) });
    }
    return rows;
  });
}
