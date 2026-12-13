import { isShareableSourceText, isShareableSourceUrl } from "../collect/sources/public-text.ts";
import type { PublicationText, SourceWindow } from "../collect/sources/publications.ts";
import { shownAsIs } from "../core/output.ts";
import type { IndexedProduct } from "./product-index.ts";

const topics = [
  ["availability", /\b(?:generally available|general availability|GA|beta|preview|early access|open to all|available (?:to|on|for))\b/i],
  ["pricing", /\b(?:prices?|pricing|charges?|charged|charging|billing|purchases?|costs?|paid|free (?:plan|tier)|add-on)\b/i],
  ["limits", /\b(?:limits?|quotas?|allowance|maximum|caps?)\b/i],
  ["integration", /\b(?:integrat(?:e[ds]?|ion|ions)|bindings?|interoperability|compatible with|works with)\b/i],
  ["migration", /\b(?:migrat\w+|breaking change|upgrade|renamed|replaced by)\b/i],
  ["retirement", /\b(?:deprecat\w+|sunset\w*|end of (?:support|life)|no longer|remov(?:al|ed|ing)|discontinu\w*)\b/i],
] as const;

/** Topics identify questions to investigate, never the answer or a date when a change takes effect. */
export const reviewTopics = (title: string, excerpt: string) =>
  topics.filter(([, re]) => re.test(title) || re.test(excerpt)).map(([name]) => name);

const labelKey = (label: string) => label.toLowerCase().replace(/^cloudflare /, "");
type Kind = "changelog_tag" | "blog_link";
type ProductLink = { product: string; kind: Kind; url: string; label: string; in_passage: boolean; title_subject: boolean };

// Resolve the link position before dropping the article. Repeated plain text cannot move a distant anchor.
export function publicationSlice(item: PublicationText, title: string, excerpt: string) {
  const { body, links, ...record } = item;
  const offset = excerpt ? body.indexOf(excerpt) : -1;
  const unique = offset >= 0 && body.lastIndexOf(excerpt) === offset;
  const scoped = links.map(({ label, url, start }) => ({
    label, url, in_passage: start === undefined ? excerpt.includes(label) :
      unique && start >= offset && start + label.length <= offset + excerpt.length,
  }));
  return { ...record, title, excerpt, links: scoped };
}

function namesSubject(title: string, label: string) {
  const name = labelKey(label);
  const heading = labelKey(title);
  return heading.startsWith(name) && /^(?::| (?:is|adds|now|supports|introduces|launches)\b)/.test(heading.slice(name.length));
}

/** Match both the canonical root and the visible name. A Blog author may link to several other products. */
export function publicationLinks(products: IndexedProduct[]) {
  const roots = new Map(products.filter(p => p.kind === "documentation").map(p => [p.url, p]));
  return (source: SourceWindow["source"], item: ReturnType<typeof publicationSlice>) => {
    const result = new Map<string, ProductLink>();
    const kind = source === "changelog" ? "changelog_tag" : "blog_link";
    let resolved = 0;
    for (const { label, url, in_passage } of item.links) {
      const product = roots.get(url);
      if (!product || ![product.name, ...product.aliases].some(name => labelKey(name) === labelKey(label))) continue;
      if (!shownAsIs(label) || !shownAsIs(url) || !isShareableSourceText(label) || !isShareableSourceUrl(url)) continue;
      resolved++;
      if (!in_passage && result.has(product.slug)) continue;
      result.set(product.slug, { product: product.slug, kind, label, url, in_passage, title_subject: namesSubject(item.title, label) });
    }
    const links = [...result.values()].sort((a, b) => Number(b.title_subject) - Number(a.title_subject)
      || Number(b.in_passage) - Number(a.in_passage));
    return { links, unresolved_tags: source === "changelog" ? item.links.length - resolved : 0 };
  };
}

export function citeLinks(links: ProductLink[], cite: (key: string, text: string) => string) {
  return links.map(({ label, url, ...evidence }, i) => ({
    ...evidence, label_ref: cite("links[" + i + "].label", label), url_ref: cite("links[" + i + "].url", url),
  }));
}
