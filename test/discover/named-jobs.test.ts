import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { splitGoal } from "../../src/discover/goal.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "flareplan-jobs-"));
  vi.stubEnv("FLAREPLAN_HOME", join(dir, "state"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

interface Advice {
  options: { id: string; products: string[]; unmapped_role_indexes?: number[] }[];
  inferred_capabilities: string[];
  unconfirmed_capabilities?: string[];
  baseline: { unmapped: string[] };
  products: { slug: string }[];
  role_searches: { candidates: string[]; supported_by: string[]; inferred_capabilities: string[]; researched: string | null }[];
}
const denied = async (): Promise<never> => { throw new Error("offline"); };
async function recommend(query: string, roles: string[] = [], current: string[] = []) {
  let raw = "";
  await main(["recommend", "--json", "--offline", "--query", query, ...(roles.length ? ["--roles", roles.join(",")] : []),
    ...(current.length ? ["--current", current.join(",")] : [])],
  { cwd: dir, now: "2026-12-23T00:00:00.000Z", exec: denied, fetcher: denied, stdout: chunk => { raw += chunk; } });
  const env = Envelope.parse(JSON.parse(raw));
  return { env, advice: env.results[0] as Advice };
}

const { capabilities, products } = loadCatalog();
const jobs = capabilities.map(c => c.id).filter(id => id !== "web-search-routing");
const goal = "Build the service we described.";
const read = (id: string) => [...splitGoal(goal, [id]).roles[0]!.capabilities];

it.each(jobs.filter(id => id !== "isolated-linux-commands"))("takes %s as a job and reads nothing else into it", id => {
  expect(read(id)).toEqual([id]);
  expect(read(id.replaceAll("-", " "))).toContain(id);
});

it("reads the two IDs that stand for more than themselves the way the goal's wording is read", () => {
  expect(read("isolated-linux-commands").toSorted()).toEqual(["isolated-code-execution", "isolated-linux-commands"]);
  expect(read("web-search-routing")).toEqual(["public-web-search"]);
});

it.each(jobs)("starts the search for %s with a product reviewed for it", async id => {
  const reviewed = products.filter(p => p.capabilities.some(c => c.capability === id)).map(p => p.id);
  const { advice } = await recommend(goal, [id]);
  const [job] = advice.role_searches;
  expect(reviewed).toContain(job!.candidates[0]);
  expect(job!.supported_by.length).toBeGreaterThan(0);
  // The first design holds everything the job cannot run without, such as the R2 bucket under an Iceberg catalog.
  expect(advice.options[0]).toMatchObject({ unmapped: [], unmapped_role_indexes: [] });
});

it("puts a product reviewed for the job ahead of a listing that only shares its words", async () => {
  const { advice } = await recommend(goal, ["object storage"]);
  expect(advice.role_searches[0]).toMatchObject({ candidates: ["r2", "durable-objects", "product:r2"], supported_by: ["r2"] });
});

const booking = "Two customers must never both get the same booking slot";
it("asks the agent to name the jobs when the wording matches no capability", async () => {
  const { env } = await recommend(booking, [], ["workers", "kv"]);
  const ask = env.actions.find(a => a.why.template === "recommend.name-jobs");
  expect(ask).toMatchObject({ kind: "fill_requirement", actor: "agent", options: jobs });
  expect(ask!.do.argv.join(" ")).toContain("--roles");
});

it("asks for the jobs even when some wording was recognized, since a request says more than its keywords", async () => {
  const { env, advice } = await recommend("Keep uploaded files in object storage and tell staff when one arrives");
  expect(advice.inferred_capabilities).toContain("object-storage");
  expect(env.actions.map(a => a.why.template)).toContain("recommend.name-jobs");
});

it("compares designs once the agent has named the job", async () => {
  const { env, advice } = await recommend(booking, ["single-winner"], ["workers", "kv"]);
  expect(env.actions.map(a => a.why.template)).not.toContain("recommend.name-jobs");
  expect(advice.inferred_capabilities).toEqual(["single-winner"]);
  expect(advice.options.flatMap(o => o.products)).toEqual(expect.arrayContaining(["d1", "durable-objects"]));
});

it("asks for the one job it could not place and keeps the others", async () => {
  const { env, advice } = await recommend(goal, ["object-storage", "polish the brass"]);
  expect(env.actions.find(a => a.why.template === "recommend.name-jobs")).toBeDefined();
  expect(advice.role_searches.map(r => r.inferred_capabilities)).toEqual([["object-storage"], []]);
});

const history = "Sensors report all day. Analysts want to run SQL queries over a year of readings.";
it("requires the jobs the agent named and only reports what the wording also suggests", async () => {
  const { advice } = await recommend(history, ["streaming-ingestion", "iceberg-analytics"]);
  expect(advice.inferred_capabilities).toEqual(["streaming-ingestion", "iceberg-analytics"]);
  expect(advice.unconfirmed_capabilities).toEqual(["sql-relational"]);
  expect(advice.baseline.unmapped).not.toContain("sql-relational");
  expect(advice.options[0]).toMatchObject({ unmapped: [], unmapped_role_indexes: [],
    products: expect.arrayContaining(["basin-pipelines", "basin-catalog", "basin-sql"]) });
});

it("looks up nothing for words that belong to no job the agent named", async () => {
  const { advice } = await recommend("Billing and a fraud checker each read every order event at their own pace.", ["durable-event-replay"]);
  const [job] = advice.role_searches;
  expect(advice.products.map(p => p.slug).toSorted()).toEqual(job!.candidates.toSorted());
});

it("keeps reading the wording when the agent described its jobs in its own words", async () => {
  const { advice } = await recommend(history, ["ingest a stream of readings"]);
  expect(advice.inferred_capabilities).toContain("sql-relational");
  expect(advice).not.toHaveProperty("unconfirmed_capabilities");
});

it("still applies a refusal in the request to a job the agent named", async () => {
  const { advice } = await recommend("Find the answer in our own handbook. Do not search the public web.", ["managed-retrieval", "public-web-search"]);
  expect(advice.options.flatMap(o => o.products)).not.toContain("web-search");
  expect(advice.role_searches[1]!.supported_by).toEqual([]);
});
