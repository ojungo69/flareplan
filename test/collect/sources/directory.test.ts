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

  it("ignores links that are not product entries on developers.cloudflare.com", () => {
    expect(parseDirectory("[Skip to content](#main-content)\n\n[**Evil** x](https://evil.example/x/)\n")).toEqual([]);
  });
});
