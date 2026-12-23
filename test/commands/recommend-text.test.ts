import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { main } from "../../src/cli.ts";
import { fixtureFetcher } from "../../src/collect/sources/fetcher.ts";
import { BLOG } from "../../src/collect/sources/publication-formats.ts";
import { Envelope } from "../../src/core/schema/actions.ts";

async function run(...args: string[]) {
  const deny = async (): Promise<never> => { throw new Error("Unexpected external operation"); };
  let text = "";
  const exit = await main(["recommend", "--offline", ...args], {
    now: "2026-12-13T13:00:00Z", cwd: ".", fetcher: deny, exec: deny, stdout: s => { text += s; },
  });
  return { text, exit };
}

it("separates the dates in a publication sample from unavailable sources and the retrieval day", async () => {
  const blog = `<rss><channel><item><title>Example headline to withhold from text output</title>
    <link>https://blog.cloudflare.com/example-article/</link>
    <pubDate>2026-12-07T10:00:00Z</pubDate></item></channel></rss>`;
  let text = "";
  const exit = await main(["recommend", "--query", "Manage a Git repository"], {
    cwd: ".", now: "2026-12-13T13:00:00Z", fetcher: fixtureFetcher({ [BLOG]: blog }),
    exec: async () => { throw new Error("Must not query an account"); }, stdout: s => { text += s; },
  });
  expect(exit).toBe(4);
  expect(text).toContain("Publication samples");
  expect(text).toContain("Check product indexes");
  expect(text).toMatch(/blog +ok .*2026-12-07/);
  expect(text).toMatch(/changelog +\S+ .*unknown/);
  expect(text).not.toMatch(/blog +ok .*2026-12-13/);
  expect(text).not.toContain("Example headline");
});

it("prints the actual ranked products, access and stage conflicts before the actions", async () => {
  const args = ["--query", "Run isolated Linux shell commands and retain Git history", "--workers-plan", "free",
    "--roles", "isolated Linux commands,Git repositories", "--current", "workers", "--ga-only"];
  const { text, exit } = await run(...args);
  const machine = await run(...args, "--json");
  const env = Envelope.parse(JSON.parse(machine.text));
  expect(exit).toEqual(machine.exit);
  expect(exit).toBe(4);
  expect(text).toContain("needs_input");
  expect(text).toContain("Current products");
  expect(text).toContain("Fit not assessed");
  const r = env.results[0] as { options: { products: string[]; plan_changes: string[]; stage_conflicts: string[] }[] };
  expect(r.options.length).toBeGreaterThan(0);
  for (const [i, o] of r.options.entries()) {
    const option = (i + 1) + ". " + o.products.join(" + ");
    expect(text).toContain(option);
    expect(text.indexOf(option)).toBeLessThan(text.indexOf("next ("));
  }
  expect(text).toMatch(/Plan change.*sandbox/);
  expect(text).toMatch(/Conflicts with GA only.*sandbox/);
  expect(text.match(/^next \(/gm)).toHaveLength(env.actions.length);
  expect(text).toContain("--json");
  expect(env.untrusted.length).toBeGreaterThan(0);
  expect(text).not.toContain("untrusted [");
  expect(text).not.toContain(args[1]);
  expect(text.length).toBeLessThan(machine.text.length);
});

it("shows open work in Japanese and leaves the unresolved state visible with --allow-needs", async () => {
  const { text, exit } = await run("--query", "匿名の固有業務テスト", "--lang", "ja", "--allow-needs");
  expect(exit).toBe(0);
  expect(text).toContain("needs_input");
  expect(text).toContain("構成案を特定できません");
  expect(text).toContain("適合性は未評価");
  expect(text).toContain("--json");
  expect(text).not.toContain("匿名の固有業務テスト");
});

it("prints the capability IDs an agent can name its jobs with, and what the wording suggested beyond the jobs named", async () => {
  const goal = ["--query", "Keep files in object storage. Visitors need a waiting room."];
  const asked = await run(...goal);
  expect(asked.text).toMatch(/Capability IDs for --roles {2}.*\bobject-storage, .*\bvisitor-admission\b/);
  expect(asked.text).not.toContain("Suggested by the wording");
  const { text } = await run(...goal, "--roles", "object-storage");
  expect(text).toMatch(/Suggested by the wording, not required {2}visitor-admission$/m);
  expect(text).not.toContain("Capability IDs for --roles");
});

it("keeps normal CLI error rendering for invalid inputs", async () => {
  const { text, exit } = await run("--query", "Read an object", "--workers-plan", "invalid");
  expect(exit).not.toBe(0);
  expect(text).toContain("E_VALIDATION");
  expect(text).not.toContain("Fit not assessed");
});

it("names a design that retains an external system without a new Cloudflare product", async () => {
  const { text } = await run("--query", "Keep existing PostgreSQL authoritative. Prevent double booking.");
  expect(text).toContain("1. Keep the existing source of truth");
  expect(text).not.toMatch(/^\d+\.\s*$/m);
});

it("labels the gaps when there is no reported stack", async () => {
  const { text } = await run("--query", "Send a transactional email", "--lang", "ja");
  expect(text).toContain("既存の製品情報なし");
  expect(text).toContain("1. email-service");
});

it.each(["unlisted-product", "workers,unlisted-product"])("reports ignored identifiers from %s without printing them", async current => {
  const { text } = await run("--query", "Use a custom TCP proxy", "--current", current, "--zone-plan", "free");
  expect(text).not.toContain("No current products reported");
  expect(text).toContain("Unrecognized product IDs  1");
  expect(text).not.toContain("unlisted-product");
});

it("distinguishes the direction of two operations on the same product", async () => {
  const { text } = await run("--query", "Use presigned GET and presigned PUT for private objects.");
  expect(text).toContain("r2  [direct-upload]");
  expect(text).toContain("r2  [direct-download]");
});

it("does not claim a complete inventory when a project has different environments", async () => {
  const root = mkdtempSync(join(tmpdir(), "flareplan-text-"));
  try {
    writeFileSync(join(root, "wrangler.json"), JSON.stringify({ name: "example", main: "index.js",
      r2_buckets: [{ binding: "DEMO", bucket_name: "sample-images" }], env: { preview: {} } }));
    writeFileSync(join(root, "index.js"), "export default {fetch() { return new Response() }}");
    const { text } = await run("--project", "--repo", root, "--query", "Store original images");
    expect(text).toContain("Project inventory incomplete");
    expect(text).not.toContain("No current products reported");
    expect(text).not.toContain("sample-images");
    expect(readdirSync(root).sort()).toEqual(["index.js", "wrangler.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["README.md", "README.ja.md"])("shows the same release conflict as the first example in %s", async file => {
  const source = readFileSync(new URL("../../" + file, import.meta.url), "utf8");
  const examples = [...source.matchAll(/--query "([^"\n]+)" \\\n +--roles "([^"\n]+)" --current ai-gateway \\\n +--ga-only --offline --allow-needs/g)];
  expect(examples).toHaveLength(1);
  const [, query, roles] = examples[0]!;
  expect(source).toContain("node src/cli.ts recommend");
  const args = ["--query", query!, "--roles", roles!, "--current", "ai-gateway", "--ga-only", "--allow-needs"];
  const human = await run(...args, "--lang", file.includes(".ja.") ? "ja" : "en");
  expect(human.exit).toBe(0);
  expect(human.text).toMatch(/(?:Conflicts with GA only|正式版のみの条件に抵触) +web-search/);
  const { text } = await run(...args, "--json");
  const result = Envelope.parse(JSON.parse(text)).results[0];
  expect(result).toMatchObject({
    basis: "snapshot", fit: "not_assessed",
    options: expect.arrayContaining([expect.objectContaining({
      products: expect.arrayContaining(["web-search", "ai-gateway", "ai-search"]),
      added: expect.not.arrayContaining(["ai-gateway"]), stage_conflicts: ["web-search"], unmapped: [],
    })]),
  });
});
