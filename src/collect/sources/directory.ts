// The Directory page (https://developers.cloudflare.com/directory/) lists products as
// `[<index letter>?**Name** description](https://developers.cloudflare.com/<path>/)`. The slug is the last path
// segment, which is unique on the page and equals the product's docs root for top-level products (e.g. d1).
const ENTRY = /^\[[A-Z0-9#]?\*\*(.+?)\*\*[^\n]*\]\((https:\/\/developers\.cloudflare\.com\/[^)\s]*)\)$/;

export function parseDirectory(md: string): { slug: string; name: string; url: string }[] {
  return md.split("\n").flatMap((line) => {
    const m = ENTRY.exec(line.trim());
    const slug = m ? new URL(m[2]!).pathname.split("/").filter(Boolean).at(-1) : undefined;
    return m && slug ? [{ slug, name: m[1]!.trim(), url: m[2]! }] : [];
  });
}
