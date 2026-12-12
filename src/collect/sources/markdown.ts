// Markdown projection and quote matching for fetched docs pages (spec §8.3). Quote and page always go through the
// same projection, so a quote written with or without Markdown syntax matches the text a reader sees.

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", nbsp: " " };

type Fence = { ch: string; len: number };

function nextFence(fence: Fence | null, run: string, tail: string): Fence | null {
  const ch = run[0]!;
  if (fence) return ch === fence.ch && run.length >= fence.len && tail.trim() === "" ? null : fence;
  if (ch === "`" && tail.includes("`")) return null;
  return { ch, len: run.length };
}

// Scan fence markers and comment starts in source order. Jump past a comment in one step, so headings and
// fences inside it are ignored and an unclosed comment never scans the same tail again.
function dropComments(md: string): string {
  if (!md.includes("<!--")) return md;
  const tokens = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)|<!--/gm;
  let fence: Fence | null = null;
  let out = "";
  let from = 0;
  for (let token = tokens.exec(md); token; token = tokens.exec(md)) {
    if (token[1] !== undefined) {
      const tail = token[2]!;
      const next = nextFence(fence, token[1], tail);
      // A rejected opener is ordinary Markdown. Resume at its tail to look for comments there.
      if (!fence && !next) tokens.lastIndex -= tail.length;
      fence = next;
      continue;
    }
    if (fence) continue;
    const close = md.indexOf("-->", token.index + 4);
    if (close < 0) break;
    out += md.slice(from, token.index);
    from = close + 3;
    tokens.lastIndex = from;
  }
  return out + md.slice(from);
}

/**
 * What a reader sees: no link targets, emphasis, code marks, footnote markers, HTML tags, escapes or entities.
 * Every span pattern has a length bound: an unbounded one is quadratic on a 5 MB page full of unclosed `[` or `**`.
 * A link opens at an unescaped `[`, and its text cannot hold `[`, so each `[` of a run (`[[[`, `\[\[\[`) fails at
 * once instead of scanning its window; the inner link of `[a [b](u)` still matches, and stray brackets go below.
 */
export function toPlainText(md: string, preserveTabs = false): string {
  return projectText(dropComments(md), preserveTabs);
}

/** Inline projection of text whose HTML comments have already been handled. */
function projectText(md: string, preserveTabs = false): string {
  return (
    md
      .replace(/<sup\b[^<>]{0,100}>[^<]{0,100}<\/sup>/gi, "")
      // [text](url "title") and ![alt](url): keep the text; URLs may hold one level of parentheses.
      .replace(/(?<!\\)!?\[((?:\\.|[^\\[\]\n]){0,300})\]\((?:[^()\s]|\([^()\s]{0,300}\)){0,1000}(?:\s+"[^"\n]{0,300}")?\)/g, "$1")
      .replace(/(?<!\\)\[((?:\\.|[^\\[\]\n]){0,300})\]\[[^\]\n]{0,100}\]/g, "$1")
      // Tags only: <YOUR_ACCOUNT_ID> and <https://...> are not tags and stay. A line break stays a space.
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, "")
      .replace(/(?<!\\)`+/g, "")
      .replace(/(?<![\\\w])(\*\*|__)(?=\S)([^\n]{0,300}?\S)\1(?!\w)/g, "$2")
      .replace(/(?<![\\\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1")
      .replace(/(?<![\\\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1")
      // Brackets left from partial links, e.g. a quote that ends inside one: "secrets are [non-inheritable]".
      .replace(/(?<!\\)[[\]]/g, "")
      .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d+[.)])[ \t]+)/gm, "")
      .replace(/\\([!-/:-@[-`{-~])/g, "$1")
      .replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/g, (_, e: string) => ENTITIES[e]!)
      .replace(preserveTabs ? /[  ]+/g : /[ \t ]+/g, " ")
  );
}

// Controls, bidi controls, zero-width and other invisible characters never reach a record (spec §13.2): the soft
// hyphen, the Mongolian vowel separator, interlinear annotation marks, and the tag characters that spell ASCII
// invisibly ("ASCII smuggling"). Tabs and line breaks are whitespace. They go before whitespace is collapsed:
// "ten.\u200b Ignore" must still end a sentence after "ten.".
export const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;
const norm = (s: string) => s.normalize("NFC").replace(HIDDEN, "").replace(/[ \t\r\n\u00a0]+/g, " ").trim();

/** A quote as findQuote matches it: projected, cleaned and whitespace-normalized. */
export const projectQuote = (quote: string) => norm(toPlainText(quote));

export interface Section {
  heading: string;
  level: number;
  text: string;
}

/** Markdown lines with comments removed and fenced examples marked as code. */
export function* markdownLines(md: string) {
  // An open fence is closed only by the same character, at least as long, with nothing after it (CommonMark): a
  // ```js or a shorter run inside a longer fence is code, and a `# x` line in that code is no heading.
  let fence: Fence | null = null;
  for (const line of dropComments(md).split(/\r?\n/)) {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (f) fence = nextFence(fence, f[1]!, f[2]!);
    yield { line, code: fence !== null || f !== null };
  }
}

/** ATX headings outside code fences; text before the first heading is the section with heading "" and level 0. */
export function splitSections(md: string): Section[] {
  const out: Section[] = [{ heading: "", level: 0, text: "" }];
  const lines: string[][] = [[]];
  for (const { line, code } of markdownLines(md)) {
    const h = code ? null : /^ {0,3}(#{1,6})(?:[ \t]+|$)/.exec(line);
    if (h) {
      // Closing #s are cut after the match: in one regex with a lazy title, a long run of spaces is quadratic.
      const title = line.slice(h[0].length).trimEnd().replace(/(?:^|[ \t])#+$/, "");
      out.push({ heading: norm(projectText(title)), level: h[1]!.length, text: "" });
      lines.push([]);
    } else lines.at(-1)!.push(line);
  }
  return out.map((s, i) => ({ ...s, text: lines[i]!.join("\n") }));
}

// One paragraph, list item or table row, projected and whitespace-normalized. Quotes never span two units.
export interface Unit {
  heading: string;
  text: string;
  row: boolean;
}

/** The units quotes are matched in: split a page once, then match each of its facts with matchQuote. */
export function pageUnits(md: string): Unit[] {
  const out: Unit[] = [];
  for (const s of splitSections(md)) {
    let buf: string[] = [];
    const push = (raw: string, row: boolean) => {
      const text = norm(projectText(raw));
      if (text) out.push({ heading: s.heading, text, row });
    };
    // A heading can be quoted too; like a row, it is its own whole context.
    push(s.heading, true);
    // An empty block yields no unit; skipping its projection saves seconds on a 5 MB page of one-line sections.
    const flush = () => {
      if (buf.length > 0) push(buf.join("\n"), false);
      buf = [];
    };
    for (const line of s.text.split("\n")) {
      if (line.trim() === "") flush();
      else if (/^\s*\|/.test(line)) {
        flush();
        push(line, true);
      } else {
        if (/^\s*(?:[-*+]|\d+[.)])\s|^\s*>/.test(line)) flush();
        buf.push(line);
      }
    }
    flush();
  }
  return out;
}

// A sentence ends at . ! ? before whitespace and a non-lower-case letter (not after another dot, so "..." and
// "e.g. x" do not split), or at 。！？. Deterministic on purpose: sync compares contexts across runs and machines.
const SENTENCE_END = /(?<!\.)[.!?](?=\s+[^\sa-z])|[。！？]/g;

function ends(text: string): number[] {
  return [...text.matchAll(SENTENCE_END)].map((m) => m.index + m[0].length);
}

const CONTEXT_MAX = 1500; // SourceFact.context
const SECTION_MAX = 200; // A heading is page text of any length; the record keeps its start.

// Never ends on half of a surrogate pair.
const clip = (s: string, max: number) => (s.length <= max ? s : s.slice(0, /[\ud800-\udbff]/.test(s[max - 1]!) ? max - 1 : max));

/** The search advances through a unit. Keep both sentence cursors so each boundary is visited once. */
function sentenceBounds(u: Unit) {
  const cuts = u.row ? [] : ends(u.text);
  let first = 0;
  let last = 0;
  return (from: number, to: number) => {
    while (first < cuts.length && cuts[first]! <= from) first++;
    last = Math.max(first, last);
    while (last < cuts.length && cuts[last]! < to) last++;
    return { start: cuts[first - 1] ?? 0, end: cuts[last] ?? u.text.length, nextSentence: cuts[first] ?? u.text.length };
  };
}

function matchingContext(u: Unit, quote: string, at: number, shareable?: (text: string) => boolean): string | null {
  const bounds = sentenceBounds(u);
  let checkedStart = -1;
  let checkedEnd = -1;
  while (at !== -1) {
    const { start, end, nextSentence } = bounds(at, at + quote.length);
    // A later copy in the same sentence can move the retained window. Check the whole sentence only once.
    let next = nextSentence;
    if (!shareable || (start === checkedStart && end === checkedEnd) || shareable(u.text.slice(start, end))) {
      checkedStart = start;
      checkedEnd = end;
      const lo = Math.max(start, Math.min(at, end - CONTEXT_MAX));
      const context = u.text.slice(lo, Math.min(end, lo + CONTEXT_MAX)).trim();
      if (!shareable || context.length === end - start || shareable(context)) return context;
      // Once pinned to the end of the sentence, the window changes only at a new start or end sentence.
      next = lo < end - CONTEXT_MAX ? at + 1 : Math.min(next, end - quote.length + 1);
    }
    // A later copy starting in this same sentence still includes the rejected context.
    // Advance both the search and the sentence cursors without rescanning the paragraph.
    at = u.text.indexOf(quote, next);
  }
  return null;
}

function sentencesOf(u: Unit): string[] {
  if (u.row) return [u.text];
  const cuts = [0, ...ends(u.text), u.text.length];
  return cuts.slice(1).map((c, i) => u.text.slice(cuts[i], c).trim()).filter((s) => s !== "");
}

/** Every sentence (or table row) of a page with its section heading, in page order. */
export function pageSentences(md: string): { heading: string; text: string }[] {
  return pageUnits(md).flatMap((u) => sentencesOf(u).map((text) => ({ heading: u.heading, text })));
}

export interface Nearest {
  heading: string;
  snippet: string;
}

export type QuoteMatch =
  | { found: true; section: string; context: string; nearest: Nearest[] }
  | { found: false; section: null; context: null; nearest: Nearest[]; withheld?: true };

function trigrams(s: string): Set<string> {
  const t = ` ${s.toLowerCase()} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3));
  return out;
}

function similarity(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const g of a) if (b.has(g)) shared++;
  return a.size + b.size === 0 ? 0 : (2 * shared) / (a.size + b.size);
}

/**
 * Finds `quote` verbatim (after projection and whitespace normalization) inside one paragraph, list item or table
 * row. context is the enclosing sentence(s), or the whole row. When absent, `nearest` holds the 3 most similar
 * sentences: page text, which callers must treat as untrusted.
 */
export function findQuote(md: string, quote: string): QuoteMatch {
  return matchQuote(pageUnits(md), projectQuote(quote), true);
}

/** Consecutive units under one heading share the privacy check on its full and stored forms. */
function storedSection(shareable?: (text: string) => boolean) {
  let previousHeading: string | undefined;
  let section: string | null = null;
  return (heading: string) => {
    if (heading === previousHeading) return section;
    previousHeading = heading;
    const clipped = clip(heading, SECTION_MAX);
    section = !shareable || (shareable(heading) && (clipped === heading || shareable(clipped))) ? clipped : null;
    return section;
  };
}

/**
 * findQuote for a quote already projected, such as the text `sources add` stores: projecting it again can change it
 * (`\*all\*` → `*all*` → `all`). The nearest sentences read the whole page, so they are computed only on request.
 */
export function matchQuote(all: readonly Unit[], q: string, withNearest = false, shareable?: (text: string) => boolean): QuoteMatch {
  if (q === "") return { found: false, section: null, context: null, nearest: [] };
  let withheld = false;
  const sectionFor = storedSection(shareable);
  for (const u of all) {
    const at = u.text.indexOf(q);
    if (at < 0) continue;
    if (shareable && !shareable(q)) {
      withheld = true;
      break;
    }
    const section = sectionFor(u.heading);
    if (section !== null) {
      const context = matchingContext(u, q, at, shareable);
      if (context !== null) return { found: true, section, context, nearest: [] };
    }
    withheld = true;
  }
  if (withheld) return { found: false, section: null, context: null, nearest: [], withheld: true };
  if (!withNearest) return { found: false, section: null, context: null, nearest: [] };
  const target = trigrams(q);
  const nearest = all
    .flatMap((u) => !shareable || shareable(u.heading) ? sentencesOf(u).map((snippet) => ({ heading: u.heading, snippet })) : [])
    .filter((n) => !shareable || shareable(n.snippet))
    .map((n, i) => ({ n, i, score: similarity(target, trigrams(n.snippet)) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, 3)
    .map(({ n }) => n);
  return { found: false, section: null, context: null, nearest };
}

/** The docs render this external-link indicator in text style. Keep the arrow when displaying plain text. */
export const plainLinkMarker = (s: string) => s.replaceAll("↗\uFE0E", "↗");
