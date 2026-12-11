import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOOKING_KV, PROPOSAL, sandbox, type Sandbox } from "./helpers.ts";

const TOKEN = createHash("sha256").update("flareplan fake token report-html.test.ts 0").digest("base64url").slice(0, 40);
let sb: Sandbox;
beforeEach(async () => {
  sb = await sandbox(BOOKING_KV);
});
afterEach(() => sb.cleanup());

const edit = async (file: string, f: (rec: Record<string, unknown>) => void) => {
  const rec = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  f(rec);
  await writeFile(file, JSON.stringify(rec));
};
const recordFile = async (kind: string) => {
  const dir = join(sb.repo, ".flareplan/ledger", kind);
  return join(dir, (await readdir(dir)).find((n) => n.endsWith(".json"))!);
};
const section = (html: string) => html.slice(html.indexOf("<section>"), html.indexOf("</section>"));

describe("report --format html through main()", { timeout: 60_000 }, () => {
  it("leaves no 30-character prefix of a token used as a title, in the heading, the svg or the aria-label", async () => {
    const p = join(sb.repo, PROPOSAL);
    await edit(p, (rec) => {
      rec.title = TOKEN;
    });
    const r = await sb.run(["review", PROPOSAL, "--json"]);
    expect(JSON.stringify(r.env?.errors), "review output").toBe("[]");
    const out = (await sb.run(["report", "--format", "html"])).out;
    expect(out).toContain("<svg");
    expect(out).not.toContain(TOKEN.slice(0, 30));
    expect(out).not.toContain(TOKEN.slice(0, 12));
  });

  it("shows the finding for a hand-edited decision record inside that decision's section, with a mark", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    await edit(await recordFile("decisions"), (rec) => {
      rec.review = "reviewed";
      rec.context = "edited by hand";
    });
    const html = (await sb.run(["report", "--format", "html"])).out;
    const s = section(html);
    expect(s).toContain("ledger.out_of_band_edit");
    expect(s).toContain("hand-edited");
  });

  it("redacts both cited quotes before preparing untrusted text for JSON", async () => {
    const review = await sb.run(["review", PROPOSAL, "--json"]);
    expect(review.env?.errors).toEqual([]);
    const bearer = createHash("sha256").update("flareplan fake token report-html.test.ts 1").digest("base64url").slice(0, 40);
    const seeds = JSON.parse(await readFile(new URL("../../catalog/facts.seed.json", import.meta.url), "utf8")) as { id: string }[];
    const dir = join(sb.repo, ".flareplan/ledger/facts");
    await mkdir(dir, { recursive: true });
    for (const [id, quote] of [
      ["SF-kv-no-atomic", `${"a".repeat(260)} ${TOKEN} tail`],
      ["SF-kv-last-write-wins", `auth: Bearer\u200b${bearer} end`],
    ] as const) {
      const seed = seeds.find((f) => f.id === id);
      expect(seed).toBeDefined();
      await writeFile(join(dir, `${id}.json`), JSON.stringify({ ...seed, quote }));
    }
    const { exit, out, env } = await sb.run(["report", "--format", "html", "--json"]);
    expect(exit).toBe(4); // Actions remain, as check says (decision 18)
    expect(env?.untrusted).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "SF-kv-no-atomic", text: expect.stringContaining("a".repeat(260)) }),
      expect.objectContaining({ source: "SF-kv-last-write-wins", text: expect.stringContaining("auth: Bearer") }),
    ]));
    for (const token of [TOKEN, bearer]) expect.soft(out.includes(token.slice(0, 30))).toBe(false);
  });

  it("reports a mismatched file ID without showing the edited decision or claiming the ledger is empty", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    await edit(await recordFile("decisions"), (rec) => {
      rec.id = "DEC-edited-id";
      rec.review = "reviewed";
      rec.context = "edited context with a mismatched ID";
    });
    const html = (await sb.run(["report", "--format", "html"])).out;
    expect(html).toContain("ledger.bad_id");
    expect(html).not.toContain("DEC-edited-id");
    expect(html).not.toContain("edited context with a mismatched ID");
    expect(html).not.toContain("No decisions recorded yet.");
  });
});
