import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { products } from "../../src/commands/products.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { Envelope } from "../../src/core/schema/actions.ts";

it("can pass every packaged listing through the public comparison command without a project or a network", async () => {
  const work = await mkdtemp(join(tmpdir(), "fp-listed-comparison-"));
  let networkCalls = 0;
  const ctx: CommandContext = {
    cwd: work, now: "2026-12-12T00:00:00.000Z",
    fetcher: async () => { networkCalls++; throw new Error("offline"); },
    exec: async () => { throw new Error("no account"); }, stdout: () => {},
  };
  async function run(args: string[]) {
    let text = "";
    await products([...args, "--offline", "--json"], { ...ctx, stdout: s => { text += s; } });
    const e = Envelope.parse(JSON.parse(text));
    expect(e.errors).toEqual([]);
    return e;
  }
  try {
    const ids: string[] = [];
    let offset: number | null = 0;
    let total = 0;
    while (offset !== null) {
      const e = await run(["list", "--offset", String(offset), "--limit", "31"]);
      const page = e.results[0] as { total: number; next_offset: number | null; items: { slug: string }[] };
      ids.push(...page.items.map(item => item.slug));
      total = page.total;
      expect(page.next_offset === null || page.next_offset > offset).toBe(true);
      offset = page.next_offset;
    }
    expect(ids).toHaveLength(total);
    expect(new Set(ids).size).toBe(total);
    expect(ids).toEqual(expect.arrayContaining(["sandbox", "product:rdp"]));
    for (let i = 0; i < ids.length; i += 5) {
      const selected = ids.slice(i, i + 5);
      const e = await run(["compare", ...selected]);
      const rows = (e.results[0] as { items: { slug: string; evidence: string; fit: string; action_ids: string[] }[] }).items;
      expect(rows.map(row => row.slug)).toEqual(selected);
      for (const row of rows) {
        expect(row.evidence).toBe("listing_only");
        expect(row.fit).toBe("not_assessed");
        expect(e.actions.some(action => row.action_ids.includes(action.id))).toBe(true);
      }
    }
    expect(networkCalls).toBe(0);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
