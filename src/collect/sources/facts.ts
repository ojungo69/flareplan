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
import { findQuote, type Nearest } from "./markdown.ts";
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
const numbersOf = (quote: string) => new Set((quote.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replaceAll(",", "")));
const within = (a: Set<string>, b: Set<string>) => [...a].every((n) => b.has(n));

/**
 * Facts on one topic whose quotes state numbers that neither contains are in conflict (spec §8.3). Both stay recorded
 * with their own fetched_at, and FlarePlan never picks one. A stale fact (quote confirmed gone) no longer disagrees;
 * an unavailable one still does, so a failed fetch never clears a conflict. Returns the freshness of every fact of the
 * topic; only current and conflict facts change.
 */
export function markConflicts(facts: readonly Pick<SourceFact, "id" | "origin" | "quote" | "freshness">[], topicKey: string): Map<string, Freshness> {
  const mine = facts.filter((f) => topicOf(f) === topicKey);
  const voices = mine.filter((f) => f.freshness !== "stale").map((f) => ({ f, n: numbersOf(f.quote) }));
  return new Map(
    mine.map((f) => {
      const me = voices.find((v) => v.f === f);
      if (!me || f.freshness === "unavailable") return [f.id, f.freshness];
      const clash = voices.some((o) => o !== me && me.n.size > 0 && o.n.size > 0 && !within(me.n, o.n) && !within(o.n, me.n));
      return [f.id, clash ? "conflict" : "current"];
    }),
  );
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
  const hit = findQuote(body, p.quote);
  if (!hit.found) throw new QuoteNotFoundError(url.href, p.key, hit.nearest);
  const { facts, rev } = await factState(ledger);
  const id = makeId("SF", p.key, `${url.href}\0${p.quote}`);
  const fact: RecordContent<"SourceFact"> = {
    id,
    url: url.href,
    section: hit.section,
    quote: p.quote,
    context: hit.context,
    claim: p.claim,
    applies_to: p.appliesTo ?? "unspecified",
    fetched_at: now,
    context_digest: digestText(hit.context),
    quote_digest: digestText(p.quote),
    freshness: "current",
    needs_review: false,
    suspicious_content: isSuspicious(body),
    review: "unreviewed",
    origin: "added",
  };
  const others = facts.filter((x) => x.id !== id);
  const fresh = markConflicts([...others, fact], topicOf(fact));
  const written = await ledger.write("SourceFact", { ...fact, freshness: fresh.get(id)! }, { expectRevision: rev.get(id) ?? null, actor: "agent", now });
  for (const o of others) {
    const freshness = fresh.get(o.id);
    if (freshness !== undefined && freshness !== o.freshness) {
      await ledger.write("SourceFact", contentOf({ ...o, freshness }), { expectRevision: rev.get(o.id) ?? null, actor: "flareplan", now });
    }
  }
  return written;
}

/**
 * One fact against a fresh fetch of its page, before conflicts are marked: same context → current; quote kept but its
 * context changed → current and needs_review; quote gone → stale with an empty context, so the context digest (and
 * every decision dependency digest on this fact) changes; no page → unavailable, fetched_at kept.
 */
export function refreshFact(fact: SourceFact, page: string | { reason: string }, now: string): SourceFact {
  if (typeof page !== "string") return { ...fact, freshness: "unavailable" };
  const suspicious_content = isSuspicious(page);
  const hit = findQuote(page, fact.quote);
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

/**
 * `sources sync`: re-fetches the page of every ledger fact and of every seed fact a decision cites (each URL once),
 * then re-marks conflicts on the topics involved. Writes only records that changed.
 */
export async function syncFacts(ledger: Ledger, f: Fetcher, now: string): Promise<SyncRow[]> {
  const { facts, rev } = await factState(ledger);
  const cited = citedFacts(await ledger.list("Decision"));
  const targets = new Set(facts.filter((x) => rev.has(x.id) || cited.has(x.id)).map((x) => x.id));
  const pages = new Map<string, Promise<string | { reason: string }>>();
  const next = new Map(facts.map((x) => [x.id, x]));
  const reasons = new Map<string, string>();
  for (const fact of facts.filter((x) => targets.has(x.id))) {
    if (!pages.has(fact.url)) {
      pages.set(
        fact.url,
        fetchPage(f, fact.url).then(
          (p) => p.body,
          (e: unknown) => {
            if (e instanceof FlareplanError) return { reason: e.info.got ?? e.code };
            throw e;
          },
        ),
      );
    }
    const page = await pages.get(fact.url)!;
    if (typeof page !== "string") reasons.set(fact.id, page.reason);
    next.set(fact.id, refreshFact(fact, page, now));
  }
  for (const topic of new Set(facts.filter((x) => targets.has(x.id)).map(topicOf))) {
    for (const [id, freshness] of markConflicts([...next.values()], topic)) next.set(id, { ...next.get(id)!, freshness });
  }
  const rows: SyncRow[] = [];
  for (const before of facts) {
    const after = next.get(before.id)!;
    const changed = !sameFact(before, after);
    if (!changed && !targets.has(before.id)) continue;
    if (changed) await ledger.write("SourceFact", contentOf(after), { expectRevision: rev.get(before.id) ?? null, actor: "flareplan", now });
    const reason = reasons.get(before.id);
    rows.push({ id: before.id, freshness: after.freshness, needs_review: after.needs_review, changed, ...(reason === undefined ? {} : { reason }) });
  }
  return rows;
}
