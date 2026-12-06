import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { parseDirectory } from "../../src/discover/directory.ts";
import { unclassifiedProducts } from "../../src/discover/discover.ts";

const page = readFileSync(fileURLToPath(new URL("../../fixtures/docs/directory.md", import.meta.url)), "utf8");
const entries = parseDirectory(page);
const catalog = loadCatalog();

describe("parseDirectory", () => {
  it("reads the recorded Directory page, with unique slugs", () => {
    expect(entries.length).toBeGreaterThan(100);
    expect(new Set(entries.map((e) => e.slug)).size).toBe(entries.length);
    expect(entries).toContainEqual({ slug: "agent-lee", name: "Agent Lee", url: "https://developers.cloudflare.com/agent-lee/" });
    // The stray letter before a bold name ("[A**Account**") must not break the entry.
    expect(entries.find((e) => e.slug === "fundamentals/account")?.name).toBe("Account");
  });

  it("finds every catalog product by its docs URL", () => {
    const urls = new Set(entries.map((e) => e.url));
    for (const p of catalog.products) expect(urls.has(p.docs_url), p.id).toBe(true);
  });

  it("ignores links to other hosts and cleans names", () => {
    const md = "[**Evil** x](https://evil.example/d1/) [**Bad‮\u0007Name** y](https://developers.cloudflare.com/bad/?q=1#z)";
    expect(parseDirectory(md)).toEqual([{ slug: "bad", name: "BadName", url: "https://developers.cloudflare.com/bad/" }]);
  });

  it("keeps tag characters and soft hyphens out of names, and invisible characters out of slugs", () => {
    const tag = String.fromCodePoint(0xe0041);
    const md = `[**Ag${tag}ent­ Lee** x](https://developers.cloudflare.com/agent-lee​${tag}‮/)`;
    expect(parseDirectory(md)).toEqual([{ slug: "agent-lee", name: "Agent Lee", url: "https://developers.cloudflare.com/agent-lee/" }]);
  });

  it("turns line feeds, tabs and carriage returns in a name into single spaces", () => {
    const md = "[** Agent\nLee\tX\r\n Y ** x](https://developers.cloudflare.com/agent-lee/)";
    expect(parseDirectory(md)).toEqual([{ slug: "agent-lee", name: "Agent Lee X Y", url: "https://developers.cloudflare.com/agent-lee/" }]);
  });

  it("returns nothing for a page without entries", () => {
    expect(parseDirectory("# Docs directory\n\nNo folders found")).toEqual([]);
  });
});

describe("unclassifiedProducts", () => {
  it("lists Agent Lee but no catalog product", () => {
    const out = unclassifiedProducts(entries, catalog);
    expect(out).toContainEqual({ slug: "agent-lee", name: "Agent Lee" });
    for (const p of catalog.products) expect(out.map((o) => o.slug)).not.toContain(p.id);
  });

  it("matches by URL, not by name", () => {
    const fake = [{ slug: "d1-clone", name: "D1", url: "https://developers.cloudflare.com/d1-clone/" }];
    expect(unclassifiedProducts(fake, catalog)).toEqual([{ slug: "d1-clone", name: "D1" }]);
  });
});

describe("parseDirectory on hostile pages", () => {
  it("a malformed page of unclosed '[**' starts is read in linear time (160 KB took 9 s when quadratic)", () => {
    const t = Date.now();
    expect(parseDirectory("[**a".repeat(40_000))).toEqual([]);
    expect(Date.now() - t).toBeLessThan(2000);
  });
  it("a slug outside the plain docs-path grammar never passes, whatever its characters", () => {
    const md = ["Up", "x;rm", "x%2e", "ok/sub-1"].map((p, i) => `[**N${i}** x](https://developers.cloudflare.com/${p}/)`).join("\n");
    expect(parseDirectory(md).map((e) => e.slug)).toEqual(["ok/sub-1"]);
  });
});
