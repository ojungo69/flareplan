import { afterEach, beforeEach, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "../../src/cli.ts";
import type { Fetcher } from "../../src/core/io.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { BOOKING_KV, NOW, sandbox, type Sandbox } from "../cli/helpers.ts";

let box: Sandbox;
const directory = "https://developers.cloudflare.com/directory/";
const index = "https://developers.cloudflare.com/llms.txt";
const portfolio = "https://www.cloudflare.com/products/";
const req = "REQ-no-double-booking";
const requests: string[] = [];
const fetcher: Fetcher = async url => {
  requests.push(url.href);
  const isDir = url.href === directory;
  const docs = "https://developers.cloudflare.com/example-not-in-seed/";
  if (url.href === portfolio) return { status: 200, body: "Compute\n\n[**Example Edge**Sample computing](/products/example-edge/)", contentType: "text/markdown", finalUrl: url.href };
  const body = isDir ? "[**Workers** Run code](https://developers.cloudflare.com/workers/)\n~~~md\n[**Example Only** Sample](https://developers.cloudflare.com/example-only/)\n~~~" : `## Compute\n- [Example Scheduler](${docs}llms.txt): orchestrate concurrent jobs with checkpoints`;
  return { status: isDir || url.href === index ? 200 : 404, body, contentType: "text/markdown", finalUrl: url.href };
};
async function run(args: string[]) {
  let text = "";
  await main([...args, "--json"], { cwd: box.repo, now: NOW, fetcher, exec: async () => { throw new Error("offline"); }, stdout: s => { text += s; } });
  return Envelope.parse(JSON.parse(text));
}
beforeEach(async () => { box = await sandbox(BOOKING_KV); requests.length = 0; });
afterEach(() => box.cleanup());

it("brings a never-packaged product from the live docs index into ordinary requirement discovery", async () => {
  const out = await run(["discover", req, "--query", "orchestrate concurrent jobs"]);
  expect(out.errors).toEqual([]);
  expect(out.results[0]).toMatchObject({ listed_products: { inventory_size: 3, items: [expect.objectContaining({ slug: "example-not-in-seed" })] } });
  expect(out.untrusted.map(u => u.text)).toContain("Example Scheduler");
  expect(out.untrusted.map(u => u.text)).not.toContain("Example Only");
  expect(requests.toSorted()).toEqual([directory, index, portfolio].toSorted());
  expect(JSON.stringify(out.actions)).not.toContain("Example Scheduler");
});
it("offers offline product options from the initial requirement and performs no network calls", async () => {
  const started = await run(["start", "Run code in isolated sandbox environments."]);
  expect(started.errors).toEqual([]);
  expect(started.results[0]).toMatchObject({ listed_products: { sources: expect.arrayContaining([expect.objectContaining({ origin: "packaged_snapshot" })]), items: expect.arrayContaining([expect.objectContaining({ slug: "sandbox" })]) } });
  const offline = await run(["discover", req, "--offline", "--query", "sandbox"]);
  expect(offline.errors).toEqual([]);
  expect(offline.results[0]).toMatchObject({ listed_products: { items: expect.arrayContaining([expect.objectContaining({ slug: "sandbox" })]) } });
  expect(requests).toEqual([]);
});


it("checks local changes from a packaged snapshot without a live retry or a product disappearance", async () => {
  const out = await run(["changes", "--offline"]);
  expect(out.errors).toEqual([]);
  expect(out.results.at(-1)).toMatchObject({ directory: { status: "offline" }, listing_changes: { new_listings: null, no_longer_listed: null } });
  expect(out.actions.some(a => a.why.template.includes("directory-unavailable"))).toBe(false);
  expect(requests).toEqual([]);
});


it("retains a declared capability when an older requirement contains no search prose", async () => {
  const path = join(box.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
  const yaml = await readFile(path, "utf8");
  await writeFile(path, yaml.replace(/^title:.*$/m, 'title: ""').replace(/^statement:.*$/m, 'statement: ""'));
  const out = await run(["discover", req, "--offline"]);
  expect(out.errors).toEqual([]);
  expect(out.results[0]).toMatchObject({ capabilities: ["single-winner", "atomic-conditional-write"], candidates: expect.arrayContaining([expect.objectContaining({ kind: "minimal-change" })]) });
  expect((await run(["discover", req, "--query", "   ", "--offline"])).errors[0]?.code).toBe("E_VALIDATION");
});
