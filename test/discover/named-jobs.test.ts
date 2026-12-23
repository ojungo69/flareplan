import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { splitGoal } from "../../src/discover/goal.ts";
import { guessCapabilities } from "../../src/discover/lexicon.ts";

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
  options: { id: string; products: string[]; mapped_role_indexes?: number[]; unmapped_role_indexes?: number[] }[];
  inferred_capabilities: string[];
  unconfirmed_capabilities?: string[];
  baseline: { products: string[]; unmapped: string[] };
  products: { slug: string }[];
  role_searches: { candidates: string[]; supported_by: string[]; inferred_capabilities: string[]; researched: string | null; new_listings: string[] | null }[];
}
const denied = async (): Promise<never> => { throw new Error("offline"); };
async function recommend(query: string | string[], roles: string[] = [], current: string[] = [], flags: string[] = []) {
  let raw = "";
  await main(["recommend", "--json", "--offline", ...(typeof query === "string" ? ["--query", query] : query), ...(roles.length ? ["--roles", roles.join(",")] : []),
    ...(current.length ? ["--current", current.join(",")] : []), ...flags],
  { cwd: dir, now: "2026-12-23T00:00:00.000Z", exec: denied, fetcher: denied, stdout: chunk => { raw += chunk; } });
  const env = Envelope.parse(JSON.parse(raw));
  return { env, advice: env.results[0] as Advice };
}

const { capabilities, products } = loadCatalog();
const jobs = capabilities.map(c => c.id).filter(id => id !== "web-search-routing");
const goal = "Build the service we described.";
const every = capabilities.map(c => c.id);

it.each(every)("takes %s as the job it names and reads nothing else into it", id => {
  expect([...splitGoal(goal, [id]).roles[0]!.capabilities]).toEqual([id]);
});

it.each([
  ["No order may be lost, so never run the queue without a dead-letter queue.", "dead-letter"],
  ["We cannot ship without strong-consistency.", "strong-consistency"],
  ["No key-value read may return a stale price.", "key-value"],
])("reads an ID in the request as words, so it cannot refuse a job that needs it: %s", (text, id) => {
  expect([...splitGoal(text, [id]).terms.capabilities]).toEqual([id]);
});

it.each([
  ["No web search.", "public-web-search"], ["Do not send emails.", "transactional-email"], ["録画は不要。", "video-storage"],
  ["No image resizing.", "image-transformation"], ["No object expiration.", "object-lifecycle"], ["Do not use video streaming.", "video-streaming"],
])("applies a refusal in words to a job named by its ID: %s", (refusal, id) => {
  expect([...splitGoal(goal + " " + refusal, [id, "key-value"]).terms.capabilities]).toEqual(["key-value"]);
});

it("neither searches for a refused job nor claims that it has no new listing", async () => {
  const { env, advice } = await recommend(goal + " No web search.", ["public-web-search"]);
  expect(advice).toMatchObject({ options: [], inferred_capabilities: [], role_searches: [{ candidates: [], supported_by: [], new_listings: null }] });
  expect(advice.products.map(p => p.slug)).not.toContain("web-search");
  expect(env.actions.map(a => a.why.template)).not.toContain("recommend.name-jobs");
});

it("keeps the SQL job open when the request only refuses one database", () => {
  const { terms, roles } = splitGoal("Do not run SQL queries on D1.", ["sql-relational"]);
  expect([...roles[0]!.capabilities]).toEqual(["sql-relational"]);
  expect(terms.blocked).toContain("sql-relational");
});

it("reads an ID in a sentence as words, and a job in plain words as a description", async () => {
  expect(guessCapabilities("We settled on single winner for now. See signed-object-upload.")).toEqual([]);
  const { advice } = await recommend("Keep files. Visitors need a waiting room.", ["object storage"]);
  expect(advice.inferred_capabilities.toSorted()).toEqual(["object-storage", "visitor-admission"]);
  expect(advice).not.toHaveProperty("unconfirmed_capabilities");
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

it.each([
  ["Keep files in object storage. Visitors need a waiting room.", "object-storage", ["r2"], "visitor-admission"],
  ["Our existing Postgres app needs to send transactional email.", "transactional-email", ["email-service"], "external-db-acceleration"],
  ["We already use feature flags. Export pages as PDFs.", "browser-page-export", ["browser-run"], "feature-rollout"],
])("offers a design for the job the agent named and none for the rest of the wording: %s", async (text, id, products, other) => {
  const { advice } = await recommend(text, [id]);
  expect(advice.options.map(o => o.products)).toEqual([products]);
  expect(advice.unconfirmed_capabilities).toEqual([other]);
});

it.each([
  ["Ingest sensor readings into Apache Iceberg tables.", "streaming-ingestion", ["basin-pipelines", "r2", "basin-catalog"]],
  ["Run untrusted JavaScript snippets from each tenant.", "isolated-code-execution", ["dynamic-workers"]],
  ["Stop bots on the signup form and rate limit repeated attempts.", "form-bot-check", ["turnstile", "waf"]],
  ["Build a service that loads customer logic at runtime.", "runtime-worker-loading", ["dynamic-workers"]],
  ["Give every student a terminal.", "isolated-linux-commands", ["sandbox"]],
])("lets the wording say how a job named by its ID has to be done: %s", async (text, id, products) => {
  const { advice } = await recommend(text, [id]);
  expect(advice.options.map(o => o.products)).toContainEqual(products);
});

it("reads how a job has to be done from a role in plain words as well", async () => {
  const { advice } = await recommend("Protect signup.", ["form-bot-check", "rate limit form submissions"]);
  expect(advice.options.map(o => o.products)).toContainEqual(["turnstile", "waf"]);
});

it("takes an ID as a job only when it is a role, not when it is the whole request", () => {
  expect(splitGoal("signed-object-upload", []).terms.capabilities).toEqual(new Set());
});

it("still lets the wording limit a job named by its ID", async () => {
  const { advice } = await recommend("Bookings live in our existing Postgres database.", ["single-winner"]);
  expect(advice.options.map(o => o.id)).toContain("existing-authority");
  expect(advice.options.flatMap(o => o.products)).not.toContain("durable-objects");
});

it("keeps a separate cache when only the database needs strong consistency", async () => {
  const { advice } = await recommend("Keep KV as a separate cache. D1 reads require strong consistency.", ["key-value", "strong-consistency"], ["kv"]);
  expect(advice.role_searches[0]).toMatchObject({ supported_by: ["kv"] });
});

it("does not call a recorded requirement unconfirmed", async () => {
  const inputs = join(dir, ".flareplan", "inputs", "requirements");
  await mkdir(inputs, { recursive: true });
  await writeFile(join(inputs, "files.yaml"), JSON.stringify({
    key: "files", title: "Files", statement: "Keep uploads in object storage. Visitors need a waiting room.", capabilities: ["object-storage"], priority: "must", semantics: {},
  }));
  const { env, advice } = await recommend(["--requirement", "REQ-files"], ["transactional-email"]);
  expect(env.errors).toEqual([]);
  expect(advice).toMatchObject({ declared_capabilities: ["object-storage"], unconfirmed_capabilities: ["visitor-admission"] });
});

const replaceable = products.filter(p => p.id !== "workers" && p.capabilities.length);
it.each(replaceable.map(p => p.id))("offers no design with %s once the agent has ruled it out", async id => {
  const does = replaceable.find(p => p.id === id)!.capabilities.map(c => c.capability).slice(0, 4);
  const offered = async (flags: string[]) => (await recommend(goal, does, [], flags)).advice.options.flatMap(o => o.products);
  expect(await offered([])).toContain(id);
  expect(await offered(["--exclude", id])).not.toContain(id);
  // The commercial listing of the same product counts too, whatever it is called.
  const otherNames: Record<string, string> = { sandbox: "product:sandboxes", "cloudflare-one/access-controls/policies": "product:access" };
  expect(await offered(["--exclude", otherNames[id] ?? "product:" + id])).not.toContain(id);
});

it("rules out every service of a family by the name of the family", async () => {
  for (const family of ["basin", "product:data-platform"]) {
    const { advice } = await recommend(goal, ["streaming-ingestion", "iceberg-analytics"], [], ["--exclude", family]);
    expect(advice.options.flatMap(o => o.products).filter(p => p.startsWith("basin"))).toEqual([]);
  }
  const { advice } = await recommend(goal, ["streaming-ingestion"], [], ["--exclude", "basin-sql"]);
  expect(advice.options.flatMap(o => o.products)).toContain("basin-pipelines");
});

it("keeps a product in use in the current stack when it is ruled out, and offers it nowhere else", async () => {
  const { advice } = await recommend("Store files in R2.", ["object-storage"], ["r2", "kv"], ["--exclude", "r2"]);
  expect(advice).toMatchObject({ baseline: { products: ["r2", "kv"] }, options: [], role_searches: [{ supported_by: [] }] });
  expect(advice.products.map(p => p.slug)).not.toContain("r2");
});

it("asks for no replacement when every job is covered without the product ruled out", async () => {
  const { env, advice } = await recommend(goal, ["object-storage"], [], ["--exclude", "kv"]);
  expect(advice.options[0]).toMatchObject({ products: ["r2"] });
  expect(env.actions.map(a => a.why.template)).not.toContain("recommend.unmapped-workload");
});

it("does not pass off plain files as the Iceberg tables a request names", async () => {
  const { advice } = await recommend("Ingest sensor readings into Apache Iceberg tables.", ["streaming-ingestion"], [], ["--exclude", "basin-catalog"]);
  expect(advice.options).toEqual([]);
});

it("still needs a shell for a build when Sandbox itself is ruled out", async () => {
  const { advice } = await recommend("Run JavaScript builds for each pull request.", ["isolated-code-execution"], [], ["--exclude", "sandbox"]);
  expect(advice.options.map(o => o.id)).not.toContain("runtime-script");
});

it("designs the permitted jobs together when the request refuses another", async () => {
  const { advice } = await recommend(goal + " No web search.", ["object-storage", "key-value", "public-web-search"]);
  expect(advice.options.map(o => o.products.toSorted())).toContainEqual(["kv", "r2"]);
});

it("leaves a job open when the product it cannot run without is ruled out", async () => {
  const { env, advice } = await recommend(goal, ["iceberg-catalog"], [], ["--exclude", "r2"]);
  expect(advice).toMatchObject({ options: [], profile: { excluded_products: ["r2"] }, role_searches: [{ supported_by: [] }] });
  expect(env.actions.map(a => a.why.template)).toContain("recommend.unmapped-workload");
});

it("says when it does not know a product it was told to leave out", async () => {
  const { env, advice } = await recommend(goal, ["object-storage"], [], ["--exclude", "r3"]);
  expect(advice).toMatchObject({ profile: { excluded_products: [], unrecognized_products: 1 } });
  expect(env.actions.map(a => a.why.template)).toContain("recommend.confirm-product-ids");
  const { env: refused } = await recommend(goal, [], [], ["--exclude", "r2,r2"]);
  expect(refused.errors[0]).toMatchObject({ code: "E_VALIDATION", path: "--exclude" });
});

const unreviewed = "manage dns records";
it("plans the jobs it can cover together and leaves the one without a reviewed product open", async () => {
  const { env, advice } = await recommend(goal, ["sql-relational", "transactional-email", unreviewed]);
  expect(advice.options).toMatchObject([{ id: "single-service" }, { id: "partial-roles", products: ["d1", "email-service"], mapped_role_indexes: [0, 1], unmapped_role_indexes: [2] }]);
  expect(advice.options.map(o => o.id)).not.toContain("complementary-roles");
  expect(env.actions.map(a => a.why.template)).toContain("recommend.unmapped-workload");
});

it.each(jobs)("keeps a design for %s when another job has none", async id => {
  const { advice } = await recommend(goal, [id, id === "object-storage" ? "transactional-email" : "object-storage", unreviewed]);
  for (const [index, job] of advice.role_searches.entries()) {
    if (job.supported_by.length) expect(advice.options.some(o => o.mapped_role_indexes?.includes(index)), advice.role_searches[index]!.supported_by.join()).toBe(true);
  }
});
