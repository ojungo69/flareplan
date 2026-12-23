import { wholeTokenPrefix } from "../collect/sources/publication-body.ts";
import { publicationTime } from "../collect/sources/publication-time.ts";
import { type PublicationText, readPublicationWindows, type SourceWindow } from "../collect/sources/publications.ts";
import { redactSourceText } from "../collect/sources/public-text.ts";
import { makeAction } from "../core/actions.ts";
import type { Fetcher } from "../core/io.ts";
import { untrustedText, UNTRUSTED_TEXT_MAX } from "../core/output.ts";
import { escapeRe } from "../core/redact.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import { loadCatalog } from "./catalog.ts";
import { capabilityId, englishKeyword, everyday, loadLexicon, requestedText } from "./lexicon.ts";
import type { IndexedProduct } from "./product-index.ts";
import { goalQuery } from "./goal.ts";
import { citeLinks, publicationLinks, publicationSlice, reviewTopics } from "./release-signals.ts";
import { workloadMatches } from "./workload-terms.ts";

const noise = new Set((
  "add after allow already also api app application available before build can case change " +
  "check client cloud code content could create customer customers data deploy developer different each " +
  "enable end example existing feature free ga generate generated get help include includes independent " +
  "just keep known like list make manage multiple must need needs new now number " +
  "one only option page paid plan project provide public queries query receive redacted release " +
  "require requires role run running same see send separate service set should side still " +
  "support system table tables through type update use user users want way web without " +
  "worker workers would"
).split(" "));
const weak = /^(?:objects?|requests?|files?|independent|events?|customers|at the same time|roll back|exactly one|concurrent(?:ly)?)$/i;
const announcement = /\b(?:new|introduc\w+|announc\w+|launch\w*|preview|beta|available|availability)\b/i;
const revision = /\b(?:deprecat\w+|breaking|remov\w+|migration|support\w*|limit\w*|pricing)\b/i;
type Source = SourceWindow["source"];
type Options = { archive: boolean; current: string[]; shortlist: string[]; topics?: string[]; roles?: string[]; omit?: ReadonlySet<string> };

// Preserve case and whole names. A documentation and a commercial listing can share a name.
export function productNames(products: IndexedProduct[]) {
  // Preserve dotted numbers so a model called D1.3 cannot stand in for the D1 database.
  const tokens = (s: string) => " " + (s.normalize("NFKC").match(/[\p{L}\p{N}]+(?:\.\d+)*/gu) ?? []).join(" ") + " ";
  const names = new Map<string, Set<string>>();
  for (const p of products) {
    for (const label of [p.name, ...p.aliases]) {
      const name = tokens(label);
      if (name.length < 4 || noise.has(name.toLowerCase().trim()) || name.trim() === "AI") continue;
      const slugs = names.get(name) ?? new Set<string>();
      names.set(name, slugs.add(p.slug));
    }
  }
  const longestFirst = [...names].sort(([a], [b]) => b.length - a.length);
  return (title: string, excerpt: string) => {
    let remaining = tokens(title) + tokens(excerpt);
    const ids = new Set<string>();
    const mentions = new Set<string>();
    for (const [name, slugs] of longestFirst) {
      if (!remaining.includes(name)) continue;
      remaining = remaining.replaceAll(name, " | ");
      for (const id of slugs) {
        mentions.add(id);
        if (slugs.size === 1) ids.add(id);
      }
    }
    return { product_ids: [...ids], mentions: [...mentions] };
  };
}

function articlePhrase(topics: Set<string>, text: string) {
  if (!topics.size) return;
  for (const [url, { score, term }] of workloadMatches(text)) {
    if (!topics.has(url) || score < 5 || weak.test(term)) continue;
    const hit = englishKeyword(term).exec(text);
    if (hit) return hit;
  }
}

// Both forms can name catalog capabilities. Keep the original terms for direct matches.
function lookupCapabilities(terms: ReturnType<typeof goalQuery>) {
  const spaced = terms.phrase.replaceAll(/(?<=[a-z0-9])-(?=[a-z0-9])/gi, " ");
  if (spaced === terms.phrase || capabilityId(terms.phrase)) return terms.capabilities;
  return new Set([...terms.capabilities, ...goalQuery(spaced).capabilities]);
}

// Prefer an explicit phrase or product name over separate words scattered across a long post.
function taskPhrases(terms: ReturnType<typeof goalQuery>) {
  const words = [...terms.terms].filter(w => !noise.has(w) && /^(?:[a-z][a-z0-9]{2,}|[a-z]\d|kv)$/i.test(w));
  const phrases = new Set<string>();
  if (words.length === 1 && terms.terms.size <= 3 && words[0]!.length > 3) phrases.add(words[0]!);
  for (const pair of terms.phrase.matchAll(/\b([a-z0-9]{2,})[ -](?=([a-z0-9]{2,})\b)/g)) {
    const [a, b] = [pair[1]!, pair[2]!];
    const included = (word: string) => words.includes(word) || words.includes(word.replace(/s$/, ""));
    if (included(a) && included(b)) phrases.add(a + " " + b);
  }
  const lexicon = loadLexicon();
  for (const cap of lookupCapabilities(terms)) {
    for (const name of lexicon[cap]?.en ?? []) {
      if (name.includes(" ") || /^(?:screenshot|thumbnail|transcode|websocket|embedding)s?$/i.test(name)) phrases.add(name);
    }
  }
  return [...phrases].filter(p => !weak.test(p)).slice(0, 64);
}

// A lexicon phrase can be exactly what was requested, even when a stop word splits the token pairs.
function taskPatterns(terms: ReturnType<typeof goalQuery>) {
  const direct: RegExp[] = [];
  const related: RegExp[] = [];
  // An ID stands for the phrases its capability goes by. Articles say "resize images", never "image-transformation".
  const named = capabilityId(terms.phrase) !== undefined;
  for (const phrase of taskPhrases(terms)) {
    const pattern = new RegExp(englishKeyword(phrase.replaceAll("-", " ")).source.replaceAll(" ", "[ -]"), "i");
    const group = pattern.test(terms.phrase) || (named && !everyday.test(phrase)) ? direct : related;
    group.push(pattern);
  }
  return { direct, related };
}

// Keep case and compound identifiers intact. A model version like D1.3 is unrelated to D1.
function productPattern(label: string) {
  return new RegExp(String.raw`(?<!\w|\w[./:-])${escapeRe(label)}(?!\w|[./:-]\w)`, "g");
}

function compactList(text: string) {
  return text.replace(/,? (?:and|or|nor|&) |, /g, ",");
}

function requestedName(hit: RegExpExecArray) {
  // An exclusion may govern a list, as in "without D1 and KV" or "D1もKVも使わない".
  const before = compactList(hit.input.slice(Math.max(0, hit.index - 60), hit.index))
    .replace(/(?:\b[a-z][a-z0-9]{1,2},){1,4}$/, "")
    .replace(/(?:\b(?:use|using|add|adding|cloudflare) ){1,2}$/, "");
  const after = compactList(hit.input.slice(hit.index + hit[0].length))
    .replace(/^(?:,[a-z][a-z0-9]{1,2}\b){1,4}/, "").trimStart()
    .replace(/^(?:[もと、や][a-z][a-z0-9]{1,2}){1,4}/, "");
  return !/\b(?:no|not|never|neither|without|avoid|skip|except(?: for)?|exclude|excluding|instead of|rather than) $/.test(before) &&
    !/^(?:(?:is|are) )?(?:not (?:needed|allowed|required)|prohibited|forbidden)\b/.test(after) &&
    !/^[をはがも]?\s*(?:不要|禁止|以外|除[外くき]|対象外|抜き|避け|使わ|(?:利用|使用)(?:しな|しません|せず))/.test(after);
}

// A short ID alone can name a product in an update request, but never establishes a workload.
function releaseNames(products: IndexedProduct[], query: string) {
  const { t } = requestedText(redactSourceText(query));
  const news = /\b(?:news?|latest|recent|update[sd]?|change[sd]?|changelog|release[sd]?|announcements?)\b/.test(t) ||
    /最新|新機能|新し|新着|変更|更新|発表|リリース|アップデート/.test(t);
  return products.filter(p => p.kind === "documentation" && /^[A-Z][A-Z0-9]{1,2}$/.test(p.name) &&
    p.name !== "AI" && !noise.has(p.slug) && p.name.toLowerCase() === p.slug &&
    (p.slug === t || news && [...t.matchAll(productPattern(p.slug))].some(requestedName))).map(p => p.name);
}

function productPatterns(subjects: string[], named: string[]) {
  const names = new Map(loadCatalog().products.map(p => [p.id, p.name]));
  const labels = subjects.flatMap(id => id === "workers" ? [] : names.get(id) ?? []);
  return [...new Set([...named, ...labels])].map(productPattern);
}

function describesChange(hit: RegExpExecArray) {
  const before = hit.input.slice(Math.max(0, hit.index - 60), hit.index);
  const after = hit.input.slice(hit.index + hit[0].length, hit.index + hit[0].length + 70);
  return /(?:introduc\w+|launched|announc\w+|new in|releas\w+) (?:cloudflare )?$/i.test(before) ||
    /^ (?:now |adds? |supports? |is (?:generally )?available|is in beta|introduc|launch|releas|will (?:no longer|support))/i.test(after);
}

function productMention(patterns: RegExp[], text: string, body: boolean) {
  for (const pattern of patterns) {
    for (const hit of text.matchAll(pattern)) if (!body || describesChange(hit)) return hit;
  }
}

// A clipped word must not turn into a product or role when the agent's visible excerpt is searched again.
function passage(text: string, at = 0) {
  let start = Math.max(0, at - 70);
  while (start > 0 && start < at && !/\s/u.test(text[start - 1]!)) start++;
  return untrustedText(wholeTokenPrefix(text.slice(start), UNTRUSTED_TEXT_MAX).trim());
}

const matches = (patterns: RegExp[], text: string) =>
  patterns.map(pattern => pattern.exec(text)).filter(hit => hit !== null);

interface Relevance { direct: boolean; matches: number }
const byRelevance = (a: Relevance, b: Relevance) => Number(b.direct) - Number(a.direct) || b.matches - a.matches;

function taskMatch(query: string, subjects: string[], named: string[] = []) {
  const { t, tight } = requestedText(redactSourceText(query));
  const phrase = t.replaceAll(" ", "") === tight ? t : tight;
  const terms = goalQuery(phrase);
  const patterns = taskPatterns(terms);
  const topics = new Set([...terms.workloads].filter(([, hit]) => hit.score >= 5).map(([url]) => url));
  const roles = productPatterns(subjects, named);
  const needsTranslation = !subjects.length && /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(t);
  return (text: string, body: boolean) => {
    if (!text) return;
    const role = productMention(roles, text, body);
    const requested = matches(patterns.direct, text);
    const direct = requested.length > 0;
    const phrases = direct ? requested : matches(patterns.related, text);
    if (!phrases.length && !role && needsTranslation) {
      const translated = articlePhrase(topics, text);
      if (translated) phrases.push(translated);
    }
    const best = (direct ? undefined : role) ?? phrases.toSorted((a, b) => b[0].length - a[0].length)[0];
    if (!best) return;
    const excerpt = passage(text, best.index);
    const visible = new Set(phrases.map(h => h[0]).filter(term => excerpt.includes(term)).map(term => term.toLowerCase()));
    return { excerpt, visible, direct: direct && visible.size > 0, relevance: visible.size ? "workload" : "product",
      matches: visible.size + Number(!!role && excerpt.includes(role[0])) };
  };
}

/** Apply the same direct wording test to a visible product-page excerpt. */
export function directRoleMatcher(phrase: string) {
  const match = taskMatch(phrase, []);
  return (text: string) => match(text, true)?.direct === true;
}

// Blog prose flattens paragraph breaks. Look only across the words joining the link and the request.
const connectors = new Set([
  "to", "for", "can", "can now", "will", "lets you", "now lets you", "allows you to", "enables you to",
  "supports", "now supports", "offers", "provides",
]);
function linkedWording(term: string, before: string, label: string, after: string) {
  const pattern = englishKeyword(term);
  if (pattern.test(label)) return true;
  const left = pattern.exec(before);
  if (left && /^(?:with|using|via|through|on|in|from)$/i.test(before.slice(left.index + left[0].length).trim())) return true;
  const right = pattern.exec(after);
  return right !== null && connectors.has(after.slice(0, right.index).trim().toLowerCase());
}

function ranker(products: IndexedProduct[], query: string, options: Options, namedProducts: string[]) {
  const roles = (options.roles ?? []).map(phrase => taskMatch(phrase, []));
  const searches = [taskMatch(query, options.topics ?? [], namedProducts), ...roles];
  const identify = productNames(products);
  const resolveLinks = publicationLinks(products);
  const familiar = new Set([...options.current, ...options.shortlist]);
  function singleAnchor(item: PublicationText, title: string, excerpt: string, visible: Set<string>) {
    const [link] = resolveLinks("blog", publicationSlice(item, title, excerpt)).links;
    const start = item.links[0]?.start;
    if (start === undefined || !link?.in_passage) return false;
    const offset = start - item.body.indexOf(excerpt);
    const before = excerpt.slice(0, offset);
    const after = excerpt.slice(offset + link.label.length);
    // The exact anchor resolves its own name. Another name can be ambiguous across indexes.
    if (identify(before, after).mentions.some(id => id !== link.product)) return false;
    return [...visible].every(term => linkedWording(term, before, link.label, after));
  }
  return (source: Source, item: PublicationText) => {
    const hits = (["title", "excerpt", "body"] as const).flatMap(matched_in => searches.flatMap(match => {
      const hit = match(item[matched_in], matched_in === "body");
      return hit?.matches ? [{ ...hit, matched_in }] : [];
    })).toSorted(byRelevance);
    const top = hits[0];
    if (!top) return;
    const title = passage(item.title);
    // A repeated summary can hide the one documentation link next to the same wording in the body.
    const linkedBody = source === "blog" && top.direct && top.matched_in === "excerpt" && item.links.length === 1 &&
      !identify(title, top.excerpt).mentions.length && hits.find(hit => hit.matched_in === "body" && byRelevance(top, hit) === 0 &&
        hits.every(row => row.matched_in !== "excerpt" || row.visible.isSubsetOf(hit.visible)) &&
        singleAnchor(item, title, hit.excerpt, hit.visible));
    const best = linkedBody || top;
    const excerpt = best.matched_in === "title" && item.title.length <= UNTRUSTED_TEXT_MAX ? passage(item.excerpt || item.body) : best.excerpt;
    // A match elsewhere in a long article cannot substantiate the excerpt shown to the agent.
    const roleHits = roles.map(match => [match(title, false), match(excerpt, true)]);
    const role_indexes = roleHits.flatMap((hits, i) => hits.some(h => h?.matches) ? [i] : []);
    const direct_role_indexes = role_indexes.filter(i => roleHits[i]!.some(h => h?.direct));
    const { links: linked, unresolved_tags } = resolveLinks(source, publicationSlice(item, title, excerpt));
    const links = linked.slice(0, 4);
    const tagged = source === "changelog" && item.links.length > 0;
    const named = identify(title, tagged ? "" : excerpt);
    const tags = links.filter(l => l.kind === "changelog_tag").map(l => l.product);
    const product_ids = [...new Set([...tags, ...named.product_ids])].slice(0, 3);
    const mentions = [...new Set([...tags, ...named.mentions])];
    const alternative = !mentions.some(id => familiar.has(id)) || product_ids.some(id => !familiar.has(id));
    const summary = title + " " + excerpt;
    const priority = Number(alternative) * 2 + Number(announcement.test(summary) || revision.test(summary));
    const published = item.date ? publicationTime(item.date) || 0 : 0;
    return { ...best, role_indexes, direct_role_indexes, published, source, stable_id: item.stable_id, title, url: item.url, date: item.date, excerpt, product_ids, links, unresolved_tags, mentions, priority };
  };
}

type Candidate = NonNullable<ReturnType<ReturnType<typeof ranker>>>;
function choose(rows: Candidate[]) {
  const focus = new Set(rows.flatMap(row => row.direct_role_indexes)).size > 2;
  const job = (c: Candidate) => Number(focus && c.direct_role_indexes.length > 0);
  const [first, ...rest] = rows.toSorted((a, b) => job(b) - job(a) || byRelevance(a, b) || b.priority - a.priority || b.published - a.published);
  const next = rest[0];
  if (!first || !next) return rows;
  const uncovered = rest.find(c => c.direct_role_indexes.some(i => !first.direct_role_indexes.includes(i))) ??
    rest.find(c => c.role_indexes.some(i => !first.role_indexes.includes(i)));
  if (uncovered) {
    const chosen = [first, uncovered];
    const covered = new Set(chosen.flatMap(c => c.direct_role_indexes));
    for (const row of rest) {
      if (chosen.length === 4) break;
      if (!row.direct_role_indexes.some(i => !covered.has(i))) continue;
      chosen.push(row);
      for (const i of row.direct_role_indexes) covered.add(i);
    }
    return chosen;
  }
  // An ambiguous mention can still signal repeated coverage. It never identifies a product in the output.
  const other = rest.find(c => byRelevance(c, next) === 0 && c.priority === next.priority && !c.mentions.some(id => first.mentions.includes(id)));
  return [first, other ?? next];
}

/** Rank within each source before applying the output bound. Publication dates never establish launch dates. */
export async function recentOptions(fetcher: Fetcher, products: IndexedProduct[], query: string, options: Options) {
  const names = releaseNames(products, query);
  const rank = ranker(products, query, options, names);
  const candidates: Candidate[] = [];
  const considered = { blog: 0, changelog: 0, wrangler: 0 };
  const archiveTopics = [...(options.roles ?? []).map(redactSourceText), redactSourceText(query), ...names, ...(options.topics ?? [])];
  const windows = await readPublicationWindows(fetcher, "", { archive: options.archive, archiveTopics }, (source, item) => {
    // Older CLI changelogs can describe the opposite of current behavior. Keep the full counts visible.
    if (source === "wrangler" && considered.wrangler >= 50) return;
    considered[source]++;
    const candidate = rank(source, item);
    const ruledOut = candidate?.product_ids.length && candidate.product_ids.every(id => options.omit?.has(id));
    if (candidate && !ruledOut) candidates.push(candidate);
  });
  const untrusted: Untrusted[] = [];
  const actions: Action[] = [];
  const sources = windows.map(({ items, next_offset, ...window }) => {
    if (window.status !== "ok") actions.push(makeAction("recommend/updates/" + window.source, {
      kind: "fetch_source", actor: "agent", template: "updates.source-unread", params: { source: window.source, reason: window.reason! },
      argv: ["recommend", "--query", "<same requirement>", ...(options.archive ? ["--archive"] : [])],
      doneWhen: "the named publication source reports ok for the same search after access is restored or the reader is updated",
    }));
    const matches = candidates.filter(c => c.source === window.source);
    return { ...window, considered: considered[window.source], matched: matches.length, chosen: choose(matches) };
  });
  const leads = sources.flatMap(({ source, chosen }) => chosen
    .map(({ stable_id, product_ids, links, unresolved_tags, role_indexes, direct_role_indexes, matched_in, title, url, excerpt, date, relevance, direct }, i) => {
      const ref = `recent.${source}[${i}]`;
      const cite = (field: string, text: string) => {
        const key = ref + "." + field;
        untrusted.push({ source: key, provenance: "documented", text });
        return key;
      };
      return { source, stable_id, product_ids, product_links: citeLinks(links, cite), unresolved_tags, review_topics: reviewTopics(title, excerpt),
        role_indexes, direct_role_indexes, direct_match: direct, matched_in, relevance, ref, title_ref: cite("title", title), url_ref: cite("url", url),
        excerpt_ref: excerpt ? cite("excerpt", excerpt) : null, date_ref: date ? cite("date", date) : null };
    }));
  return { sources: sources.map(({ chosen, ...s }) => ({ ...s, shown: chosen.length })), leads, actions, untrusted };
}
