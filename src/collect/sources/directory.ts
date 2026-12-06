import { HIDDEN } from "./markdown.ts";

// The Directory page (https://developers.cloudflare.com/directory/) lists products as
// `[<index letter>?**Name** description](https://developers.cloudflare.com/<path>/)`. The slug is the last path
// segment, which is unique on the page and equals the product's docs root for top-level products (e.g. d1).
// Every part has a length bound and the name cannot hold `*`: a free `(.+?)` before `[^\n]*` backtracked
// quadratically, minutes on one 5 MB line of `[**` and stars. Real entries are under 250 characters.
const ENTRY = /^\[[A-Z0-9#]?\*\*([^*\n]{1,200})\*\*[^\n]{0,2000}\]\((https:\/\/developers\.cloudflare\.com\/[^)\s]{0,500})\)$/;

// Names and slugs are page text: invisible characters (bidi controls, soft hyphens, tag characters) never pass.
export function parseDirectory(md: string): { slug: string; name: string; url: string }[] {
  return md.split("\n").flatMap((line) => {
    const m = ENTRY.exec(line.trim());
    if (!m) return [];
    const url = m[2]!.replace(HIDDEN, "");
    const name = m[1]!.replace(HIDDEN, "").replace(/\s+/g, " ").trim();
    const slug = new URL(url).pathname.split("/").filter(Boolean).at(-1);
    return slug && name ? [{ slug, name, url }] : [];
  });
}
