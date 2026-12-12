import { HIDDEN } from "../collect/sources/markdown.ts";

export const DIRECTORY_URL = "https://developers.cloudflare.com/directory/";
const HOST = "https://developers.cloudflare.com";

export interface DirectoryEntry {
  /** The URL path without the slashes, so "d1" or "cloudflare-one/access-controls/policies"; unique per listing. */
  slug: string;
  name: string;
  url: string;
}

// Entries read "[**D1** A short description](https://developers.cloudflare.com/d1/)"; some carry a stray letter
// before the bold name ("[A**Account** ..."). Only links on the docs host count.
// Every span has a bound: an open-ended one rescans to the end of the page at each `[**` start of a malformed page (quadratic).
const ENTRY = /\[[^\]*]{0,3}\*\*([^*\]]{1,200})\*\*([^\]]{0,400})\]\((https:\/\/developers\.cloudflare\.com\/[^)\s]{0,500})\)/g;

const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}(?:\/[a-z0-9][a-z0-9._-]{0,99}){0,5}$/;

export const isProductSlug = (s: string): boolean => s.length <= 500 && SLUG.test(s);

/**
 * The products the Docs directory page lists. External text: names are cleaned and clipped, and callers keep them
 * out of Action text. An empty result for a non-empty page means the layout changed, not that there are no products.
 */
export function parseDirectoryDetails(md: string): (DirectoryEntry & { description: string })[] {
  const out: (DirectoryEntry & { description: string })[] = [];
  for (const m of md.matchAll(ENTRY)) {
    // Controls, bidi, zero-width, soft-hyphen and tag characters never belong in a slug or a product name.
    const url = m[3]!.replace(HIDDEN, "").split(/[?#]/)[0]!;
    const slug = url.slice(HOST.length).replace(/^\/+|\/+$/g, "");
    const name = m[1]!.replace(HIDDEN, "").replace(/\s+/g, " ").trim();
    // Slugs reach results[] and Action arguments: only the plain docs-path grammar passes, nothing else from the page.
    if (!isProductSlug(slug) || name === "") continue;
    const description = m[2]!.replace(HIDDEN, "").replace(/\s+/g, " ").trim();
    out.push({ slug, name, description, url: `${HOST}/${slug}/` });
  }
  return out;
}

/** The original Directory command returns only names and documentation roots. */
export function parseDirectory(md: string): DirectoryEntry[] {
  const seen = new Set<string>();
  return parseDirectoryDetails(md).flatMap(({ slug, name, url }) => {
    if (seen.has(slug)) return [];
    seen.add(slug);
    return [{ slug, name: name.slice(0, 100), url }];
  });
}
