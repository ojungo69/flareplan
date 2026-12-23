import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BLOG, CHANGELOG, WRANGLER } from "../../src/collect/sources/publication-formats.ts";
import { main } from "../../src/cli.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { loadSeedFacts } from "../../src/discover/catalog.ts";

const jobs = ["object storage", "image transformation", "background job retries", "identity aware access"];
const docs = "https://developers.cloudflare.com/";
const market = "https://www.cloudflare.com/products/";
const index = (file: string) => readFileSync(new URL(`../../fixtures/docs/product-index/${file}`, import.meta.url), "utf8");
const portfolio = JSON.parse(index("portfolio-facts.json")) as { entries: { slug: string; name: string }[] };
const listings: Record<string, string> = {
  [docs + "directory/"]: index("directory.md"), [docs + "llms.txt"]: index("llms.txt"),
  [market]: portfolio.entries.map(p => `[**${p.name}**Example description](/products/${p.slug.slice("product:".length)}/)`).join("\n"),
};
// As long as a quotation may be, and different every time, so nothing is shared or clipped away.
const long = (text: string, i: number) => `${text} number ${i} ${"in enough detail to fill the space a quotation may take ".repeat(6)}`.slice(0, 288).trim() + ".";
const post = (job: string, i: number) => long(`Introducing ${job} for R2, Images and Queues`, i);

/** Every page answers, quotes each reviewed fact it carries and then talks about every job and condition at length. */
function fullest(url: string): string {
  if (listings[url]) return listings[url];
  if (url === BLOG) {
    return `<rss><channel>${jobs.map((job, i) => `<item><title>${post(job, i)}</title><link>https://blog.cloudflare.com/post-${i}/</link>` +
      `<pubDate>Tue, 22 Dec 2026 00:00:00 GMT</pubDate><description>${post(job, i + 10)}</description></item>`).join("")}</channel></rss>`;
  }
  if (url === CHANGELOG) {
    return jobs.map((job, i) => `[<h2>${post(job, i)}</h2>](${CHANGELOG}post/2026-12-2${i}-post-${i}/)\n\n${post(job, i + 20)}\n\n`).join("");
  }
  if (url === WRANGLER) return "# wrangler\n\n" + jobs.map((job, i) => `## 4.${i}.0\n\n- ${post(job, i + 30)}\n\n`).join("");
  const facts = loadSeedFacts().filter(f => f.url === url).map(f => f.context || f.quote);
  const talk = jobs.flatMap((job, i) => [0, 1, 2, 3].map(n => long(`This service handles ${job}`, i * 10 + n)));
  const terms = ["is available on the Free plan in public beta", "has a daily limit", "has a price per request", "integrates with Workers"];
  return ["# Guide", ...facts, ...talk, ...terms.map((term, i) => long(`The service ${term}`, i))].join("\n\n");
}

async function reply(roles: string[], goal = `We need ${roles.join(", ")} for one application`) {
  let raw = "";
  await main(["recommend", "--json", "--query", goal, "--roles", roles.join(","), "--current", "workers"], {
    cwd: ".", now: "2026-12-23T00:00:00.000Z", stdout: chunk => { raw += chunk; },
    exec: async () => { throw new Error("no account"); },
    fetcher: async url => ({ status: 200, finalUrl: url.href, body: fullest(url.href), contentType: url.href === BLOG ? "application/rss+xml" : "text/markdown" }),
  });
  return Envelope.parse(JSON.parse(raw));
}

it("keeps the fullest reply an agent can ask for well inside what the MCP server tells hosts to pass on", async () => {
  const env = await reply(jobs);
  expect((env.results[0] as { role_searches: unknown[] }).role_searches).toHaveLength(4);
  expect(env.untrusted.length).toBeGreaterThan(100);
  expect(JSON.stringify(env).length).toBeLessThan(60_000);
});

it("lists each text once and spends no more on the names and labels around them than on the results", async () => {
  const env = await reply(jobs);
  expect(new Set(env.untrusted.map(u => u.provenance + u.text)).size).toBe(env.untrusted.length);
  const results = JSON.stringify(env.results);
  for (const { source } of env.untrusted) expect(results).toContain(`"${source}"`);
  expect(env.untrusted.every(u => /^t\d+$/.test(u.source))).toBe(true);
});

it("reads up on the product reviewed for a job, and on every candidate only when there is none", async () => {
  const researched = async (...roles: string[]) =>
    ((await reply(roles, "Build what we described.")).results[0] as { research: { slug: string }[] }).research.map(r => r.slug);
  expect(await researched("durable-event-replay")).toEqual(["k2"]);
  expect(await researched("durable-event-replay", "feature-rollout")).toEqual(["k2", "flagship"]);
  const open = await researched("durable-event-replay", "manage dns records");
  expect(open).toContain("k2");
  expect(open.length).toBeGreaterThan(2);
});

it("shows the announcements for the jobs the agent named, not for other words in the goal", async () => {
  const leads = async (roles: string[]) =>
    ((await reply(roles, "Object storage stays as it is. Billing must replay its events.")).results[0] as { emerging: { leads: unknown[] } }).emerging.leads;
  expect(await leads(["durable-event-replay"])).toEqual([]);
  expect((await leads(["object-storage"])).length).toBeGreaterThan(0);
});
