import { expect, it } from "vitest";
import { fixtureFetcher } from "../../src/collect/sources/fetcher.ts";
import { productSourceFetcher } from "../../src/discover/product-source.ts";

const now = "2026-12-12T03:30:00.000Z";
const docs = "https://developers.cloudflare.com/";
const portfolio = "https://www.cloudflare.com/products/";

it("retains a previously known nested documentation boundary when the live indexes omit it", async () => {
  const child = docs + "dns/dns-firewall/overview/";
  const parent = docs + "dns/records/";
  const pages = {
    [docs + "directory/"]: "[**DNS** Manage records](" + docs + "dns/)",
    [docs + "llms.txt"]: "- [DNS](/dns/llms.txt): Manage records",
    [child]: "A DNS Firewall setting.", [parent]: "A DNS record setting.",
  };
  const owners = new Map([[child, new Set(["dns"])], [parent, new Set(["dns"])]]);
  const fetch = productSourceFetcher(fixtureFetcher(pages), now, owners);
  await expect(fetch(new URL(child))).rejects.toMatchObject({ info: { got: "different_product_or_index" } });
  await expect(fetch(new URL(parent))).resolves.toMatchObject({ status: 200 });
});

it("verifies a commercial offering against its independently readable portfolio and own page", async () => {
  const home = portfolio + "training/";
  const doc = docs + "training/";
  const pages = { [portfolio]: "## Security\n[**Training**Test offering](/products/training/)", [home]: "A training service.", [doc]: "Training documentation." };
  const reads: string[] = [];
  const raw = fixtureFetcher(pages);
  const owners = new Map([[home, new Set(["product:training"])], [doc, new Set(["product:training"])]]);
  const fetch = productSourceFetcher(async url => { reads.push(url.href); return raw(url); }, now, owners);
  await expect(fetch(new URL(home))).resolves.toMatchObject({ status: 200 });
  await expect(fetch(new URL(doc))).rejects.toMatchObject({ code: "E_VALIDATION" });
  expect(reads).toEqual([portfolio, home]);
});
