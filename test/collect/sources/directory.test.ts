import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseDirectory } from "../../../src/collect/sources/directory.ts";

const md = readFileSync(fileURLToPath(new URL("../../../fixtures/docs/directory.md", import.meta.url)), "utf8");

describe("parseDirectory", () => {
  const entries = parseDirectory(md);

  it("lists every product of the recorded Directory page once, slugged by its URL", () => {
    expect(entries).toHaveLength(139);
    expect(new Set(entries.map((e) => e.slug)).size).toBe(entries.length);
    expect(entries).toContainEqual({ slug: "agent-lee", name: "Agent Lee", url: "https://developers.cloudflare.com/agent-lee/" });
    expect(entries).toContainEqual({ slug: "d1", name: "D1", url: "https://developers.cloudflare.com/d1/" });
  });

  it("drops the alphabet marker glued to a name and keeps nested product paths", () => {
    expect(entries).toContainEqual({ slug: "account", name: "Account", url: "https://developers.cloudflare.com/fundamentals/account/" });
    expect(entries.find((e) => e.name === "1.1.1.1")?.slug).toBe("1.1.1.1");
  });

  it("keeps control, bidi, zero-width, soft-hyphen and tag characters out of names, slugs and URLs", () => {
    const tag = String.fromCodePoint(0xe0041);
    const line = `[**Ag${tag}ent­  Lee‮\u0007** x](https://developers.cloudflare.com/agent-lee​${tag}/)`;
    expect(parseDirectory(line)).toEqual([{ slug: "agent-lee", name: "Agent Lee", url: "https://developers.cloudflare.com/agent-lee/" }]);
  });

  it("ignores links that are not product entries on developers.cloudflare.com", () => {
    expect(parseDirectory("[Skip to content](#main-content)\n\n[**Evil** x](https://evil.example/x/)\n")).toEqual([]);
  });

  // `[**` and 320k stars once took minutes on one line; a 5 MB page of such lines must stay fast.
  it("reads adversarial pages in linear time", { timeout: 10_000 }, () => {
    const pages = [
      `[**${"*".repeat(5_000_000)}`,
      `[**a**${"](https://developers.cloudflare.com/".repeat(130_000)}`,
      `[**${"a".repeat(5_000_000)}**](https://developers.cloudflare.com/x/)`,
      `[**a**${"x".repeat(2_500)}](https://developers.cloudflare.com/x/)\n`.repeat(2_000),
    ];
    const started = performance.now();
    for (const page of pages) expect(parseDirectory(page)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
