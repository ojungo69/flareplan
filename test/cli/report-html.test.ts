import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOOKING_KV, PROPOSAL, sandbox, type Sandbox } from "./helpers.ts";

const TOKEN = "Zq7Xw2Lp9Rk4Tn6Vb1Hc8Md3Fs5Gj0Ya2Ue4Wo6K";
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
});
