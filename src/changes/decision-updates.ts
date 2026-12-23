import { wholeTokenPrefix } from "../collect/sources/publication-body.ts";
import { publicationDay } from "../collect/sources/publication-time.ts";
import { DISPLAY_LIMIT, type PublicationText, type SourceWindow } from "../collect/sources/publications.ts";
import { makeAction } from "../core/actions.ts";
import { untrustedText, UNTRUSTED_TEXT_MAX } from "../core/output.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { Decision } from "../core/schema/records.ts";
import { guessCapabilities, loadLexicon } from "../discover/lexicon.ts";
import type { ProductIndex } from "../discover/product-index.ts";
import { productNames } from "../discover/recent-options.ts";
import { citeLinks, publicationLinks, publicationSlice, reviewTopics } from "../discover/release-signals.ts";

type Reading = ReturnType<typeof publicationSlice>;
type Source = SourceWindow["source"];
type Window = Pick<SourceWindow, "source" | "status">;
const clip = (text: string) => untrustedText(wholeTokenPrefix(text, UNTRUSTED_TEXT_MAX));

function watch(d: Decision, requirements: Map<string, string[]>) {
  const products = (key: string) => d.candidates.find(c => c.key === key)?.products ?? [];
  const others = (state: "rejected" | "deferred") => new Set(d.not_selected.filter(o => o.state === state).flatMap(o => products(o.candidate)));
  return {
    decision: d.id, decision_status: d.status, revisionDay: publicationDay(d.updated_at), selected: new Set(products(d.selected)),
    rejected: others("rejected"), deferred: others("deferred"),
    capabilities: new Set(d.requirements.flatMap(id => requirements.get(id) ?? [])),
  };
}

type Watched = ReturnType<typeof watch>;
function timing(day: string | null, revision: string | null, now: string | null) {
  if (!day || !revision || !now) return "undated";
  if (day > now) return "future_date";
  if (day === revision) return "same_day";
  return day < revision ? "before_revision" : "after_revision";
}

function matches(d: Watched, ids: string[], terms: string[]) {
  const selected = ids.filter(id => d.selected.has(id));
  const rejected = ids.filter(id => d.rejected.has(id));
  const deferred = ids.filter(id => d.deferred.has(id));
  const capabilities = terms.filter(t => d.capabilities.has(t));
  if (!selected.length && !rejected.length && !deferred.length && !capabilities.length) return;
  return { decision: d.decision, decision_status: d.decision_status, selected, rejected, deferred, capabilities };
}

function publicationSignals(index: ProductIndex) {
  const identify = productNames(index.products);
  const resolve = publicationLinks(index.products);
  // Filter the vocabulary first: an earlier generic match like "SQL" must not hide "foreign keys".
  const phrases = Object.fromEntries(Object.entries(loadLexicon()).map(([id, words]) => [id, {
    en: words.en.filter(w => /[ -]/.test(w) && !["at the same time", "exactly one"].includes(w)),
    ja: words.ja.filter(w => w.length >= 5),
  }]));
  return (source: Source, item: Reading) => {
    const { title, excerpt } = item;
    const resolved = resolve(source, item);
    const links = resolved.links.filter(l => l.kind === "changelog_tag" || l.in_passage);
    const releaseNotes = source === "wrangler" ? excerpt : "";
    const named = resolved.unresolved_tags ? [] : identify(title, releaseNotes).product_ids;
    const ids = [...new Set([...links.map(l => l.product), ...named])];
    // Match concrete phrases in the passages we can display. Never report a capability as satisfied.
    const terms = [title, excerpt].flatMap(t => guessCapabilities(t, phrases).map(h => h.capability));
    return { ids, terms: [...new Set(terms)], links };
  };
}

type Signals = ReturnType<ReturnType<typeof publicationSignals>>;
function citeItem(ref: string, item: Reading, signals: Signals, untrusted: Untrusted[]) {
  const cite = (field: string, text: string) => {
    const source = ref + "." + field;
    untrusted.push({ source, provenance: "documented", text });
    return source;
  };
  return {
    ref, stable_id: item.stable_id, title_ref: cite("title", item.title), url_ref: cite("url", item.url),
    date_ref: item.date ? cite("date", item.date) : null,
    excerpt_ref: item.excerpt ? cite("excerpt", item.excerpt) : null,
    product_links: citeLinks(signals.links, cite), review_topics: reviewTopics(item.title, item.excerpt),
  };
}

/** Keep publication hints outside the ledger. One article can concern several decisions. */
export function decisionUpdates(model: Pick<Model, "requirements" | "decisions">, checkedAt: string, query: string | undefined) {
  if (query === undefined) return;
  const today = publicationDay(checkedAt);
  const requirements = new Map(model.requirements.map(r => [r.id, r.input.capabilities]));
  const active = model.decisions.filter(d => d.status === "accepted" || d.status === "proposed").map(d => watch(d, requirements));
  if (!active.length) return;
  const records = new Map<Source, Reading[]>();
  function visit(source: Source, item: PublicationText) {
    if (!records.has(source)) records.set(source, []);
    // Retain neither a private search term nor entire posts while the directory finishes loading.
    const excerpt = clip(item.excerpt || item.body);
    records.get(source)!.push(publicationSlice(item, clip(item.title), excerpt));
  }
  function report(index: ProductIndex, untrusted: Untrusted[], actions: Action[], windows: Window[] = [], offset = 0) {
    const lookup = publicationSignals(index);
    const sources = windows.map(({ source, status }) => {
      let matched = 0;
      const items = [];
      for (const item of records.get(source) ?? []) {
        const signals = lookup(source, item);
        for (const d of active) {
          const hit = matches(d, signals.ids, signals.terms);
          if (!hit) continue;
          matched++;
          if (matched <= offset || items.length >= DISPLAY_LIMIT) continue;
          const ref: string = "decision_updates." + source + "[" + items.length + "]";
          const related = new Set([...hit.selected, ...hit.rejected, ...hit.deferred]);
          const links = signals.links.filter(l => related.has(l.product));
          const evidence = citeItem(ref, item, { ...signals, links }, untrusted);
          items.push({ ...hit, timing: timing(publicationDay(item.date), d.revisionDay, today), ...evidence });
        }
      }
      const next = offset + items.length;
      return { source, status, matched, items, next_offset: next < matched ? next : null };
    });
    if (sources.some(s => s.items.length)) actions.push(makeAction("changes.review-update", {
      kind: "review_decision", actor: "agent", template: "changes.review-update",
      argv: ["recommend", "--query", "<goal and constraints from the decision>", "--archive"],
      options: ["Check the referenced announcement against the decision dates, requirements, current product terms and earlier trade-offs."],
      doneWhen: "the affected choices have been checked with current evidence and a decision records the reason to keep, revisit or defer each one",
    }));
    return { decision_updates: { decisions: active.length, scope: "publication_matches", history_complete: false, offset, sources } };
  }
  return { visit, report };
}
