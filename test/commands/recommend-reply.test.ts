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

async function reply(roles: string[], goal = `We need ${roles.join(", ")} for one application`, pages: Record<string, string> = {}, flags: string[] = []) {
  let raw = "";
  await main(["recommend", "--json", "--query", goal, "--roles", roles.join(","), "--current", "workers", ...flags], {
    cwd: ".", now: "2026-12-23T00:00:00.000Z", stdout: chunk => { raw += chunk; },
    exec: async () => { throw new Error("no account"); },
    fetcher: async url => ({ status: 200, finalUrl: url.href, body: pages[url.href] ?? fullest(url.href), contentType: url.href === BLOG ? "application/rss+xml" : "text/markdown" }),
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

interface Advice {
  emerging: { new_listings: string[] | null; leads: { product_ids: string[]; direct_role_indexes: number[] }[]; investigations: { product: string | null }[] };
  role_searches: { candidates: string[]; supported_by: string[]; new_listings: string[] | null }[];
  research: { slug: string; excerpts: { quote_ref: string }[] }[];
}
const goal = "Build what we described.";
/** Adds listings that were not there when the packaged index was reviewed. */
const launched = (...rows: [name: string, description: string][]) => ({
  [docs + "directory/"]: listings[docs + "directory/"] + rows.map(([name, text]) => `\n[**${name}** ${text}](${docs}${name.toLowerCase().replaceAll(" ", "-")}/)`).join(""),
});
const advise = async (roles: string[], pages: Record<string, string>) => (await reply(roles, goal, pages)).results[0] as Advice;

it("reports a new listing for a job named by its ID, and still reads up on the product reviewed for it", async () => {
  const advice = await advise(["object-storage"], launched(["Object Storage Vault", "Object storage for files nobody opens"]));
  expect(advice.role_searches[0]).toMatchObject({ candidates: expect.arrayContaining(["object-storage-vault", "r2"]), supported_by: ["r2"] });
  expect(advice.role_searches[0]!.candidates[0]).toBe("object-storage-vault");
  expect(advice.emerging.new_listings).toEqual(["object-storage-vault"]);
  expect(advice.research.map(r => r.slug)).toEqual(expect.arrayContaining(["object-storage-vault", "r2"]));
});

it("reports no new listing only after looking for one", async () => {
  expect((await advise(["object-storage"], {})).emerging.new_listings).toEqual([]);
  expect((await advise(["object-storage"], { [docs + "directory/"]: "# Moved" })).emerging.new_listings).toBeNull();
});

it("keeps the best match among the candidates when weaker new listings share a word with an unreviewed job", async () => {
  const pages = launched(["Lamp Tools", "Tools for lamps"], ["Desk Tools", "Tools for desks"], ["Yard Tools", "Tools for yards"]);
  const [job] = (await advise(["run third-party tools on the cloud"], pages)).role_searches;
  expect(job).toMatchObject({ supported_by: [] });
  expect(job!.candidates[0]).toBe("zaraz");
});

it("keeps reading while no candidate covers all that a job asks for", async () => {
  const advice = await advise(["scheduled job that writes to object storage"], {});
  const [job] = advice.role_searches;
  // R2 is reviewed for the storage half only, so it settles nothing.
  expect(job).toMatchObject({ candidates: expect.arrayContaining(["r2"]), supported_by: [] });
  expect(advice.research.map(r => r.slug)).toEqual(expect.arrayContaining(job!.candidates));
  // Each is read for the job. The goal's own words appear on none of these pages.
  for (const { excerpts } of advice.research) expect(excerpts.length).toBeGreaterThan(0);
});

it("reads the reviewed product of every job before the other candidates of an open one", async () => {
  const pages = launched(["Object Storage Vault", "Object storage for files nobody opens"]);
  const advice = await advise(["manage dns records", "translate the weather", "object-storage", "transactional-email"], pages);
  expect(advice.role_searches[2]!.candidates[0]).toBe("object-storage-vault");
  expect(advice.research.map(r => r.slug)).toEqual(expect.arrayContaining(["r2", "email-service"]));
});

it("looks in the documentation for the phrases an ID stands for", async () => {
  const text = "Retry delivery when a consumer fails, and move slow work into a background job.";
  const env = await reply(["async-messaging"], goal, { [docs + "queues/"]: "# Queues\n\n" + text });
  const { research } = env.results[0] as Advice;
  const quotes = research.find(r => r.slug === "queues")!.excerpts.map(e => env.untrusted.find(u => u.source === e.quote_ref)?.text);
  expect(quotes).toContain(text);
});

const headline = (title: string) => ({
  [BLOG]: `<rss><channel><item><title>${title}</title><link>https://blog.cloudflare.com/news/</link></item></channel></rss>`,
  [CHANGELOG]: "# Changelog", [WRANGLER]: "# wrangler",
});
it.each([
  ["browser-page-export", "Take a screenshot of any page in one call"], ["single-winner", "Settle simultaneous writes without a race condition"],
  ["transactional-email", "Send email from your application"],
])("finds the news for %s in the words an article uses for it", async (id, title) => {
  expect((await advise([id], headline(title))).emerging.leads).toMatchObject([{ direct_role_indexes: [0] }]);
});

it.each([
  ["isolated-linux-commands", "How to run user code in a JavaScript engine"], ["scheduled-execution", "What we learn from every day of attacks"],
])("does not take an article as news for %s because of another capability or an everyday phrase", async (id, title) => {
  const { leads } = (await advise([id], headline(title))).emerging;
  expect(leads.flatMap(l => l.direct_role_indexes)).toEqual([]);
});

it("does not look for news about a job the request refuses", async () => {
  const env = await reply(["public-web-search"], goal + " No web search.", headline("Introducing web search for your agents"));
  expect((env.results[0] as Advice).emerging).toMatchObject({ leads: [], new_listings: null });
});

it("looks for something new when the usual product for a job is ruled out", async () => {
  const pages = { ...launched(["Object Storage Vault", "Object storage for files nobody opens"]), ...headline("Object storage gets cheaper with R2") };
  const advice = (await reply(["object-storage"], goal, pages, ["--exclude", "r2"])).results[0] as Advice;
  expect(advice.emerging.investigations.map(i => i.product)).toContain("object-storage-vault");
  expect(advice.emerging.leads.flatMap(l => l.product_ids)).not.toContain("r2");
  expect(advice.research.map(r => r.slug)).not.toContain("r2");
});
