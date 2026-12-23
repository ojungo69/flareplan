import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { cp, link, lstat, mkdtemp, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/canonical.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { startupOptions } from "../../src/mcp/context.ts";

const entry = fileURLToPath(new URL("../../src/mcp.ts", import.meta.url));
let tmp: string;
let repo: string;
let home: string;
let clients: Client[] = [];

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "flareplan-mcp-"));
  repo = join(tmp, "project");
  home = join(tmp, "state");
  await mkdir(repo);
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients = [];
  await rm(tmp, { recursive: true, force: true });
});

const docsUrl = "https://developers.cloudflare.com/r2/example/";
const quote = "Objects can be stored with a key.";

async function connect(args: string[] = [], modern = false, pages: Record<string, string> = {}) {
  const probe = join(tmp, "offline-probe.mjs");
  await writeFile(probe, [
    'import { writeFileSync } from "node:fs";',
    `const pages = ${JSON.stringify(pages)};`,
    `globalThis.fetch = (url) => { writeFileSync(${JSON.stringify(join(tmp, "attempted-network"))}, "called");`,
    'return new Response(pages[url.href] ?? "", {status: Object.hasOwn(pages, url.href) ? 200 : 404, headers: {"content-type": "text/markdown"}}); };',
  ].join("\n"));
  const client = new Client({ name: "flareplan-test", version: "1.0" }, modern ? { versionNegotiation: { mode: "auto" } } : {});
  clients.push(client);
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--import", pathToFileURL(probe).href, entry, ...args],
    env: { FLAREPLAN_HOME: home }, cwd: tmp, stderr: "pipe",
  }));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name: "flareplan_" + name, arguments: args });
  const text = result.content[0];
  if (text?.type !== "text") throw new Error("missing text result");
  // Some hosts give the model this block instead of the structured one, so it must not spend room on indentation.
  expect(text.text).toBe(JSON.stringify(result.structuredContent));
  return { error: result.isError === true, e: Envelope.parse(result.structuredContent) };
}

async function refused(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args }).catch(() => ({ isError: true }));
  expect(result.isError).toBe(true);
}

describe("local MCP stdio", () => {
  it("rechecks public catalog sources only with network access and a query", async () => {
    const request = { products: ["d1"], query: "prevent double booking", verify: true };
    const offline = await connect();
    expect((await call(offline, "compare", request)).e.errors[0]?.code).toBe("E_NOT_ALLOWED");
    expect(await readdir(tmp)).not.toContain("attempted-network");
    const online = await connect(["--allow-network"]);
    expect((await call(online, "compare", { products: ["d1"], verify: true })).e.errors[0]?.code).toBe("E_VALIDATION");
    expect(await readdir(tmp)).not.toContain("attempted-network");
    const { e } = await call(online, "compare", request);
    expect(e.results[0]).toMatchObject({ items: [{ slug: "d1", fit: "not_assessed", catalog_check: {
      facts: expect.arrayContaining([expect.objectContaining({ freshness: "unavailable", quote_ref: null })]),
    } }] });
    expect(await readdir(tmp)).not.toContain("state");
  });

  it("shows the inferred storage lead in Japanese before opening a project", async () => {
    const client = await connect();
    const { e } = await call(client, "products", { query: "画像を保存したい", limit: 1 });
    expect(e.results[0]).toMatchObject({
      items: [{ slug: "r2", catalog_hint: { provenance: "inferred", claims: [{ capability: "object-storage", condition_ref: null }] } }],
    });
    expect(await readdir(tmp)).not.toContain("attempted-network");
    expect(await readdir(tmp)).not.toContain("state");
  });

  it("keeps migration research separate from a required role in the MCP response", async () => {
    const client = await connect();
    const { e, error } = await call(client, "recommend", {
      query: "今の KV の読み取りを SQL に移す利点はある？", current_products: ["kv"], roles: ["key-value lookup"],
    });
    expect(error).toBe(false);
    expect(e.results[0]).toMatchObject({
      comparison_only_capabilities: ["sql-relational"], inferred_capabilities: ["key-value"],
      baseline: { products: ["kv"], unmapped: [] },
      options: [{ id: "reuse-kv", products: ["kv"], added: [], fit: "not_assessed" }],
      products: expect.arrayContaining([expect.objectContaining({ slug: "d1" })]),
    });
    expect(await readdir(tmp)).not.toContain("attempted-network");
    expect(await readdir(tmp)).not.toContain("state");
  });

  it("leaves out the products an MCP client rules out", async () => {
    const client = await connect();
    const { e } = await call(client, "recommend", { query: "Keep our files.", roles: ["object-storage", "key-value"], excluded_products: ["r2"] });
    expect(e.results[0]).toMatchObject({ profile: { excluded_products: ["r2"] }, role_searches: [{ supported_by: [] }, { supported_by: ["kv"] }] });
    expect(JSON.stringify((e.results[0] as { options: unknown }).options)).not.toContain('"r2"');
  });

  it("returns launch leads and separate plan passages to a public MCP client without changing its project", async () => {
    const docs = "https://developers.cloudflare.com/";
    const product = docs + "orbit/";
    const feed = docs + "changelog/";
    const post = feed + "post/2026-12-03-Orbit_v4.1/";
    const client = await connect(["--allow-network"], true, {
      [docs + "directory/"]: "[**Orbit** A new tool for astronomy.](" + product + ")",
      [product]: "# Orbit\n\nArchive lunar telemetry.\n\nOrbit is in private beta.",
      [feed]: "Dec 3, 2026\n\n[<h2>Archive lunar telemetry</h2>](" + post + ")\n\n" +
        "[Orbit](" + product + ")\n\nA new integration.\n\n```json\n" + JSON.stringify({ "@type": "BlogPosting", url: feed }) + "\n```",
    });
    const { e, error } = await call(client, "recommend", {
      query: "Investigate alternatives", roles: ["archive lunar telemetry"], workers_plan: "free", ga_only: true,
    });
    expect(error).toBe(false);
    expect(e.results[0]).toMatchObject({
      emerging: {
        investigations: [{ role_index: 0, basis: "changelog_tag", product: "orbit", documentation: "direct_match",
          fit: "not_assessed", access: "unverified", review_topics: expect.arrayContaining(["availability", "integration"]) }],
        sources: expect.arrayContaining([expect.objectContaining({
          date_range: { dated: 1, undated: 0, newest_day: "2026-12-03", oldest_day: "2026-12-03" },
        })]),
      },
      ga_requested: true, options: [],
    });
    expect(e.untrusted.some(row => row.text === "Orbit is in private beta.")).toBe(true);
    const found = await call(client, "products", { query: "lunar telemetry", updates: true });
    expect(found.error).toBe(false);
    const [advice] = e.results as { emerging: { leads: { url_ref: string }[] } }[];
    for (const [envelope, source] of [[e, advice!.emerging.leads[0]!.url_ref], [found.e, "updates.changelog[0].url"]] as const) {
      expect(envelope.untrusted).toContainEqual({ source, text: post, provenance: "documented" });
      expect(JSON.stringify([envelope.results, envelope.actions])).not.toContain(post);
    }
    expect(await readdir(tmp)).not.toContain("state");
  });

  it("reports a partial handler assignment in MCP without exposing the names in the action", async () => {
    const client = await connect();
    const { e, error } = await call(client, "recommend", {
      query: "Our existing backend handles membership forms.", current_products: ["pages"],
      roles: ["membership and signup form handler on Pages", "form spam"],
    });
    expect(error).toBe(false);
    expect(e.results[0]).toMatchObject({
      form_handler_conflict: { in_query: false, role_indexes: [0] },
      options: expect.arrayContaining([expect.objectContaining({
        id: "pages-form-check", mapped_role_indexes: [1], unmapped_role_indexes: [0], fit: "not_assessed",
      })]),
    });
    expect(e.actions.some(a => a.kind === "ask_user" && a.why.template === "recommend.confirm-form-handler")).toBe(true);
    expect(JSON.stringify(e.actions)).not.toMatch(/membership|signup/);
    expect(await readdir(tmp)).not.toContain("attempted-network");
  });

  it.each([false, true])("lists and calls a catalog without a workspace (modern = %s)", async (modern) => {
    const client = await connect([], modern);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["flareplan_compare", "flareplan_products", "flareplan_recommend"]);
    expect(tools.find((tool) => tool.name === "flareplan_products")?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    // Without it, Claude Code replaces a reply over 50,000 characters with its first 2 KB.
    for (const tool of tools) expect(tool._meta).toEqual({ "anthropic/maxResultSizeChars": 100_000 });
    const products = await call(client, "products", { query: "r2", limit: 3 });
    expect(products.error).toBe(false);
    expect(products.e.command).toBe("products");
    expect(JSON.stringify(products.e).toLowerCase()).toContain("snapshot");
    const comparison = await call(client, "compare", { products: ["r2", "workers"] });
    expect(comparison.error).toBe(false);
    const recommendation = await call(client, "recommend", { query: "run generated JavaScript in isolation", workers_plan: "free" });
    expect(recommendation.error).toBe(false);
    expect(recommendation.e.results[0]).toMatchObject({ profile: { workers_plan: "free", project: null } });
    const roles = await call(client, "recommend", { query: "Handle two responsibilities", roles: ["object storage", "image transformation"] });
    expect(roles.e.results[0]).toMatchObject({ role_searches: [{ index: 0 }, { index: 1 }] });
    const both = await call(client, "recommend", {
      query: "Compare implementations", roles: ["isolated code execution", "Git repositories"], current_products: ["sandbox", "artifacts"],
    });
    expect(both.e.results[0]).toMatchObject({
      baseline: { mapped_role_indexes: [0, 1], unmapped_role_indexes: [] },
      role_comparisons: [{
        reference: "baseline", role_index: 0, keep_products: ["artifacts"], supported_alternatives: ["dynamic-workers"], fit: "not_assessed",
      }],
    });
    await refused(client, "flareplan_recommend", { query: "test", roles: ["a,b"] });
    await refused(client, "flareplan_recommend", { query: "test", project: true });
    await refused(client, "flareplan_recommend", { query: "test", repo });
    await refused(client, "flareplan_recommend", { query: "test", archive: true });
    expect(JSON.stringify(comparison.e.results)).toContain("workers");
    expect(await readdir(repo)).toEqual([]);
    expect(await readdir(tmp)).not.toContain("attempted-network");
    expect(await readdir(tmp)).not.toContain("state");
    const noLive = await call(client, "products", { query: "workers", updates: true });
    expect(noLive.error).toBe(true);
    expect(noLive.e.errors[0]?.expected).toContain("--allow-network");
    expect(await readdir(tmp)).not.toContain("attempted-network");
    await refused(client, "flareplan_start", { requirement: "no implicit workspace" });
    await refused(client, "flareplan_products", { repo, query: "r2" });
    await refused(client, "flareplan_compare", { products: ["--repo"] });
  });

  it("searches public announcements without a repository and preserves unavailable-source Actions", async () => {
    const client = await connect(["--allow-network"]);
    const searched = await call(client, "products", { query: "R2", updates: true });
    expect(searched.error).toBe(false);
    const updates = (searched.e.results[0] as { updates: { sources: { status: string }[] } }).updates;
    expect(updates.sources).toHaveLength(3);
    expect(updates.sources.every((source) => source.status !== "ok")).toBe(true);
    expect(searched.e.actions.length).toBeGreaterThan(0);
    expect(await readdir(tmp)).toContain("attempted-network");
    expect(await readdir(tmp)).not.toContain("state");
  });

  it("routes archive searches through network-enabled MCP and refuses them offline", async () => {
    const offline = await connect([]);
    const refused = await call(offline, "products", { query: "vault", archive: true });
    expect(refused.e.errors[0]?.code).toBe("E_NOT_ALLOWED");
    const client = await connect(["--allow-network"]);
    const filters = { query: "vault", archive: true, archive_page: 2, publication_offset: 5 };
    const expected = { updates: { mode: "archive", offset: 5, sources: expect.arrayContaining([expect.objectContaining({ source: "blog", archive: expect.objectContaining({ page: 2 }) })]) } };
    expect((await call(client, "products", filters)).e.results[0]).toMatchObject(expected);
    const workspace = await connect(["--allow-network", "--repo", repo]);
    const started = await call(workspace, "start", { requirement: "Store releases" });
    const { requirement } = started.e.results[0] as { requirement: string };
    expect((await call(workspace, "discover", { ...filters, requirement })).e.results.at(-1)).toMatchObject(expected);
    expect((await call(workspace, "changes", filters)).e.results.at(-1)).toMatchObject(expected);
  });

  it("rejects duplicate startup options before resolving a repository", async () => {
    const missing = join(tmp, "missing");
    await expect(startupOptions(["--repo", missing, "--repo", repo])).rejects.toThrow("Unknown or repeated option");
    await expect(startupOptions(["--repo", missing, "--allow-network", "--allow-network"])).rejects.toThrow("Unknown or repeated option");
  });

  it("refuses startup flags that grant account access without writing to the protocol stream", () => {
    const started = spawnSync(process.execPath, [entry, "--allow-account"], { cwd: repo, encoding: "utf8", input: "", timeout: 10000 });
    expect(started.status).toBe(2);
    expect(started.stdout).toBe("");
    expect(started.stderr).toContain("--allow-network");
  });

  it("can pin a read-only advisor without any ledger or project administration tools", async () => {
    await expect(startupOptions(["--repo", repo, "--advice-repo", repo])).rejects.toThrow("Unknown or repeated option");
    await expect(startupOptions(["--advice-repo", repo, "--repo", repo])).rejects.toThrow("Unknown or repeated option");
    const client = await connect(["--advice-repo", repo]);
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(["flareplan_compare", "flareplan_products", "flareplan_recommend"]);
    expect(tools.every(t => t.annotations?.readOnlyHint)).toBe(true);
    await refused(client, "flareplan_start", { requirement: "a task" });
    await refused(client, "flareplan_recommend", { project: true, query: "a task", repo: tmp });
    const inputs = join(repo, ".flareplan", "inputs");
    await mkdir(inputs, { recursive: true });
    await writeFile(join(inputs, "profile.yaml"), "version: 1\nworkers_plan: free\n");
    const goal = { query: "replay retained events", ga_only: true };
    expect((await call(client, "recommend", goal)).e.results[0]).toMatchObject({ profile: { project: null, workers_plan: null } });
    const checked = await call(client, "recommend", { ...goal, project: true });
    expect(checked.e.results[0]).toMatchObject({ ga_requested: true, profile: { workers_plan: "free", workers_plan_source: "profile" } });
    expect(await readdir(tmp)).not.toContain("state");
    expect(await readdir(join(repo, ".flareplan"))).toEqual(["inputs"]);
    await rename(repo, join(tmp, "old-project"));
    await mkdir(repo);
    await refused(client, "flareplan_recommend", { ...goal, project: true });
    expect(await readdir(repo)).toEqual([]);
  });

  it("pins the workspace and closes every account, process and user-only route", async () => {
    const client = await connect(["--repo", repo]);
    const { tools } = await client.listTools();
    const advice = await call(client, "recommend", { query: "prevent a double booking", project: true });
    expect(advice.error).toBe(false);
    expect(advice.e.results[0]).toMatchObject({ profile: { project: { config: "unavailable" } } });
    expect(await readdir(repo)).toEqual([]);
    expect(await readdir(tmp)).not.toContain("state");
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["flareplan_start", "flareplan_discover", "flareplan_answer", "flareplan_status", "flareplan_next", "flareplan_explain", "flareplan_changes", "flareplan_draft", "flareplan_save", "flareplan_submit"]));
    expect(names).not.toEqual(expect.arrayContaining(["flareplan_record_source"]));
    expect(names).not.toEqual(expect.arrayContaining(["flareplan_sync"]));
    expect(names.some((name) => /account|trust|exec|attest|approve|waive|triage/.test(name))).toBe(false);
    expect(tools.find((tool) => tool.name === "flareplan_status")?.annotations?.readOnlyHint).toBe(false);
    await refused(client, "flareplan_start", { requirement: "store objects", repo: tmp });
    await refused(client, "flareplan_next", { argv: ["inspect", "--account"] });
    await refused(client, "flareplan_answer", { requirement: "REQ-objects", question: "Q-priority", value: "must" });
    await refused(client, "flareplan_submit", { key: "../outside" });
    expect(await readdir(repo)).toEqual([]);
    const started = await call(client, "start", { requirement: "Store objects for the application" });
    expect(started.error).toBe(false);
    expect(started.e.actions.length).toBeGreaterThan(0);
    const row = started.e.results[0] as { requirement: string };
    expect((await call(client, "answer", { requirement: row.requirement, capabilities: ["object-storage"] })).error).toBe(false);
    expect((await call(client, "next", { requirement: row.requirement })).error).toBe(false);
    expect((await call(client, "discover", { requirement: row.requirement })).error).toBe(false);
    for (const tool of ["changes", "discover"]) {
      const input = tool === "discover" ? { requirement: row.requirement, updates: true } : { updates: true };
      const denied = await call(client, tool, input);
      expect(denied.e.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED" });
      expect(denied.e.errors[0]!.expected).toContain("--allow-network");
    }
    const denied = await call(client, "changes", { refresh_sources: true });
    expect(denied.e.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED" });
    expect(denied.e.errors[0]!.expected).toContain("--allow-network");
    const changes = await call(client, "changes", {});
    expect(changes.e.results.at(-1)).toMatchObject({ directory: { status: "offline" } });
    expect(await readdir(tmp)).not.toContain("attempted-network");
  });

  it("rechecks a recorded rejection over stdio after a fresh server starts", async () => {
    await cp(fileURLToPath(new URL("../../fixtures/workers/booking-kv", import.meta.url)), repo, { recursive: true });
    const args = ["--repo", repo, "--allow-network"];
    const first = await connect(args);
    const key = "booking-write-path";
    const draft = await call(first, "draft", { key });
    const row = draft.e.results[0] as { digest: string };
    const reviewed = await call(first, "submit", { key, expect_digest: row.digest });
    expect(reviewed.e.errors).toEqual([]);
    await first.close();

    const how = "https://developers.cloudflare.com/kv/concepts/how-kv-works/";
    const second = await connect(args, false, { [how]: "# Current guidance\n\nThe previous text has been withdrawn." });
    const impact = await call(second, "changes", { refresh_sources: true });
    expect(impact.e.errors).toEqual([]);
    expect(impact.e.results.at(-1)).toMatchObject({ source_refresh: { facts: expect.arrayContaining([
      expect.objectContaining({ id: "SF-kv-no-atomic", freshness: "stale" }),
    ]) } });
    expect(impact.e.results).toContainEqual(expect.objectContaining({
      trigger: { fact_changed: "SF-kv-no-atomic" }, previous_reason: "単一の勝者を保証できない。",
    }));
    await second.close();

    const third = await connect(["--repo", repo]);
    const original = (reviewed.e.results[0] as { decision: { id: string; revision: string } }).decision;
    const explained = await call(third, "explain", { decision: original.id });
    expect(explained.e.results[0]).toMatchObject({ decision: { id: original.id, revision: original.revision } });
    const persisted = await call(third, "changes", {});
    expect(persisted.e.results.at(-1)).not.toHaveProperty("source_refresh");
    expect(persisted.e.results).toContainEqual(expect.objectContaining({
      trigger: { fact_changed: "SF-kv-no-atomic" }, previous_reason: "単一の勝者を保証できない。",
    }));
  }, 30_000);

  it("exposes the source tools only with both permissions and still checks URLs", async () => {
    const client = await connect(["--repo", repo, "--allow-network"]);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["flareplan_record_source", "flareplan_sync"]));
    const denied = await call(client, "record_source", { url: "https://example.invalid/page", key: "sample", quote: "one fact", claim: "a claim" });
    expect(denied.error).toBe(true);
    expect(denied.e.errors.length).toBeGreaterThan(0);
    expect(await readdir(tmp)).not.toContain("attempted-network");
  });

  it("fetches a matching official quotation only after network opt-in", async () => {
    const client = await connect(["--allow-network", "--repo", repo], false, { [docsUrl]: "# Storage\n\n" + quote + "\n" });
    const fact = await call(client, "record_source", { url: docsUrl, key: "mcp-object", quote, claim: "Object keys are available" });
    expect(fact.error).toBe(false);
    expect(fact.e.errors).toEqual([]);
    expect(fact.e.untrusted.some((row) => row.text.includes(quote))).toBe(true);
    const missing = await call(client, "record_source", { url: docsUrl, key: "mcp-other", quote: "An unsupported assertion.", claim: "Another claim" });
    expect(missing.e.errors[0]?.code).toBe("E_QUOTE_NOT_FOUND");
    expect(missing.e.state).toBe("needs_input");
    expect(missing.error).toBe(false);
  });

  it("records a pinned public source URL while keeping its other fields private", async () => {
    const revision = "a1".repeat(20);
    const url = `https://raw.githubusercontent.com/cloudflare/example/${revision}/README.md`;
    const quote = "The example supports durable objects.";
    const client = await connect(["--allow-network", "--repo", repo], false, { [url]: "# Example\n\n" + quote });
    const input = { url, key: "pinned-source", quote, claim: "A stable reference." };
    const added = await call(client, "record_source", input);
    expect(added.e.errors).toEqual([]);
    expect(added.e.results[0]).toMatchObject({ url, freshness: "current" });
    const blocked = await call(client, "record_source", { ...input, claim: "Contact " + ["example", "example.invalid"].join("@") });
    expect(blocked.e.errors[0]?.code).toBe("E_VALIDATION");
  });

  it("uses cwd-relative project paths and canonical IDs in a bound state root", () => {
    const pathsModule = new URL("../../src/core/paths.ts", import.meta.url).href;
    const pinModule = new URL("../../src/core/pinned-repo.ts", import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      import { realpath, stat } from "node:fs/promises";
      import { join } from "node:path";
      const { resolveStateRoot } = await import(process.argv[1]);
      const { assertPinnedRepo, inPinnedRepo, storedPath } = await import(process.argv[2]);
      const path = await realpath(".");
      const { dev, ino } = await stat(".", { bigint: true });
      const pin = { path, dev, ino };
      await inPinnedRepo(pin, async () => {
        const root = await resolveStateRoot({ repo: path });
        assert.equal(root.repo, ".");
        assert.equal(root.root, ".flareplan");
        assert.equal(root.inputs, join(".flareplan", "inputs"));
        assert.equal(storedPath(root.root), join(path, ".flareplan"));
        await assert.rejects(resolveStateRoot({ repo: path, stateDir: root.root }), { code: "E_OUT_OF_ROOT" });
      });
      await assert.rejects(assertPinnedRepo({ ...pin, ino: ino + 1n }), { code: "E_OUT_OF_ROOT" });
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script, pathsModule, pinModule], {
      cwd: repo, env: { FLAREPLAN_HOME: home }, encoding: "utf8", timeout: 10000,
    });
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
  });

  it("checks code in a repository selected by alias", async () => {
    await cp(new URL("../../fixtures/workers/booking-kv/", import.meta.url), repo, { recursive: true });
    const alias = join(tmp, "workspace-alias");
    await symlink(repo, alias, "dir");
    const client = await connect(["--repo", alias]);
    const checked = await call(client, "status");
    expect(checked.e.errors).toEqual([]);
    expect(checked.e.results).toContainEqual(expect.objectContaining({ rule: "kv.atomic-requirement" }));
  });

  it("uses a workspace alias for the same repository and recovers a journaled proposal publication", async () => {
    const alias = join(tmp, "selected-workspace");
    await symlink(repo, alias, "dir");
    const client = await connect(["--repo", alias]);
    const start = await call(client, "start", { requirement: "Compare object storage" });
    const scaffold = (start.e.results[0] as { scaffold: string }).scaffold;
    const canonicalRepo = await realpath(repo);
    const file = join(canonicalRepo, scaffold);
    const key = basename(file, ".json");
    const journalDir = join(home, "state", sha256Hex(canonicalRepo).slice(0, 16), "publish");
    await mkdir(journalDir, { recursive: true });
    const pid = 99999999;
    const tempName = "." + basename(file) + "." + pid + ".abcdef12.tmp";
    const tempFile = join(dirname(file), tempName);
    await link(file, tempFile);
    const st = await lstat(file);
    const pidns = await readlink("/proc/self/ns/pid").catch(() => null);
    const pathHash = sha256Hex(file);
    const journal = join(journalDir, pathHash.slice(0, 16) + ".12345678.json");
    await writeFile(journal, JSON.stringify({ path_hash: pathHash, tmp_name: tempName, pid, host: hostname(), pidns, dev: st.dev, ino: st.ino }));
    const draft = await call(client, "draft", { key });
    expect(draft.e.errors).toEqual([]);
    expect((draft.e.results[0] as { key: string }).key).toBe(key);
    expect((await lstat(file)).nlink).toBe(1);
    expect(await readdir(journalDir)).not.toContain(basename(journal));
    const registry = JSON.parse(await readFile(join(home, "registry.json"), "utf8"));
    expect(registry.projects).toContainEqual(expect.objectContaining({ repo: canonicalRepo, project: basename(repo) }));

    await link(file, tempFile);
    const unjournaled = await call(client, "draft", { key });
    expect(unjournaled.e.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", got: "hard_link" });
    expect((await lstat(file)).nlink).toBe(2);
  });

  it("refuses operations when another directory replaces the workspace selected at startup", async () => {
    const client = await connect(["--repo", repo]);
    await rename(repo, join(tmp, "original"));
    await mkdir(repo);
    const blocked = await call(client, "start", { requirement: "Keep project state with the selected checkout" });
    expect(blocked.error).toBe(true);
    expect(blocked.e.errors[0]?.code).toBe("E_OUT_OF_ROOT");
    expect(await readdir(repo)).toEqual([]);
  });

  it("rejects private inputs before a write or a public fetch", async () => {
    const client = await connect(["--allow-network", "--repo", repo]);
    const privateText = ["dev", "example.invalid"].join("@");
    const result = await call(client, "start", { requirement: "Send updates to " + privateText });
    expect(result.error).toBe(true);
    expect(JSON.stringify(result)).not.toContain(privateText);
    const source = await call(client, "record_source", { url: docsUrl + privateText, key: "redact", quote, claim: "example" });
    expect(source.error).toBe(true);
    expect(JSON.stringify(source)).not.toContain(privateText);
    expect(await readdir(tmp)).not.toContain("attempted-network");
    expect(await readdir(repo)).toEqual([]);
  });

  it("saves and reviews a decision with a digest, without a file-editing host", async () => {
    const client = await connect(["--repo", repo]);
    const start = await call(client, "start", { requirement: "Store each asset as an object" });
    const row = start.e.results[0] as { requirement: string; scaffold: string };
    const key = basename(row.scaffold, ".json");
    const draft = await call(client, "draft", { key });
    const initial = draft.e.results[0] as { digest: string };
    expect(initial.digest).toMatch(/^sha256:/);
    const proposal = {
      proposal_version: 1, decision: { key, existing: null }, title: "Asset storage",
      context: "Keep the assets available to the application.", drivers: ["Durability"],
      requirements: [row.requirement], selected: "existing", not_selected: [],
      candidates: [{ key: "existing", kind: "status-quo", title: "Continue current design", products: [],
        claims: [{ about: row.requirement, verdict: "insufficient", text: "No verified evidence yet.", evidence: [] }] }],
    };
    const invalid = { ...proposal, requirements: ["REQ-missing"] };
    const rejected = await call(client, "save", { key, expect_digest: initial.digest, proposal: invalid });
    expect(rejected.error).toBe(true);
    const saves = await Promise.all([
      call(client, "save", { key, expect_digest: initial.digest, proposal }),
      call(client, "save", { key, expect_digest: initial.digest, proposal: { ...proposal, title: "Another title" } }),
    ]);
    const saved = saves.find((reply) => !reply.error)!;
    expect(saved).toBeDefined();
    expect(saves.filter((reply) => reply.e.errors[0]?.code === "E_REVISION_CONFLICT")).toHaveLength(1);
    const stored = saved.e.results[0] as { digest: string };
    expect(stored.digest).not.toBe(initial.digest);
    const conflict = await call(client, "submit", { key, expect_digest: initial.digest });
    expect(conflict.e.errors[0]?.code).toBe("E_REVISION_CONFLICT");
    const reviewed = await call(client, "submit", { key, expect_digest: stored.digest });
    expect(reviewed.error).toBe(false);
    const decision = (reviewed.e.results[0] as { decision: { id: string; revision: string } }).decision;
    expect(decision.id).toMatch(/^DEC-/);
    expect((await call(client, "explain", { decision: decision.id })).error).toBe(false);
    const stale = { ...proposal, title: "Changed", decision: { key, existing: decision.id, expect_revision: "sha256:" + "0".repeat(64) } };
    const changed = await call(client, "save", { key, expect_digest: stored.digest, proposal: stale });
    expect(changed.error).toBe(false);
    const resubmit = await call(client, "submit", { key, expect_digest: (changed.e.results[0] as { digest: string }).digest });
    expect(resubmit.e.errors[0]?.code).toBe("E_REVISION_CONFLICT");
    const file = join(repo, row.scaffold);
    await rm(file);
    const outside = join(tmp, "elsewhere.json");
    await writeFile(outside, JSON.stringify(proposal));
    await symlink(outside, file);
    const blocked = await call(client, "draft", { key });
    expect(blocked.e.errors[0]?.code).toBe("E_SYMLINK");
    expect(JSON.parse(await readFile(outside, "utf8"))).toEqual(proposal);
    expect(await readdir(tmp)).not.toContain("attempted-network");
  });
});
