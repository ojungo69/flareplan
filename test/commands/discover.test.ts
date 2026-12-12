import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/commands/context.ts";
import { discover } from "../../src/commands/discover.ts";
import { exitCodeFor } from "../../src/core/errors.ts";

const root = (rel: string) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
let repo: string;
beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), "flareplan-discover-"));
  await cp(root("fixtures/workers/booking-kv"), repo, { recursive: true });
});
afterAll(() => rm(repo, { recursive: true, force: true }));

type Fetch = CommandContext["fetcher"];
const notFound: Fetch = async (url) => ({ status: 404, contentType: "text/plain", body: "", finalUrl: url.href });
const page = (body: string): Fetch => async (url) => ({
  status: 200, contentType: "text/markdown", finalUrl: url.href,
  body: url.hostname === "www.cloudflare.com" ? "Compute\n\n[**Example Edge**Sample computing](/products/example-edge/)"
    : url.pathname === "/llms.txt" ? "## Storage\n- [D1](https://developers.cloudflare.com/d1/llms.txt): SQL storage" : body,
});

async function run(args: string[], fetcher: Fetch) {
  let out = "";
  const exit = await discover([...args, "--repo", repo, "--json"], {
    cwd: repo,
    now: "2026-12-06T12:00:00.000Z",
    exec: async () => ({ stdout: "", stderr: "", code: 1, signal: null }),
    fetcher,
    stdout: (s) => (out += s),
  });
  return { exit, env: JSON.parse(out), raw: out };
}

describe("flareplan discover", () => {
  it("lists unclassified Directory products and keeps their names out of Actions", async () => {
    const md = await readFile(root("fixtures/docs/directory.md"), "utf8");
    const { exit, env, raw } = await run(["REQ-no-double-booking"], page(md));
    expect(exit).toBe(0);
    const [res] = env.results;
    expect(res.directory).toEqual({ status: "ok" });
    expect(res.unclassified_products).toContainEqual({ slug: "agent-lee", name: "Agent Lee" });
    expect(res.unclassified_products.map((p: { slug: string }) => p.slug)).not.toContain("d1");
    expect(env.untrusted).toContainEqual({ source: "directory:https://developers.cloudflare.com/directory/", provenance: "documented", text: "Agent Lee" });
    expect(JSON.stringify(env.actions)).not.toContain("Agent Lee");
    expect(res.candidates.map((c: { kind: string }) => c.kind)).toEqual(expect.arrayContaining(["status-quo", "minimal-change", "new-service"]));
    expect(raw).not.toContain("FLAREPLAN_CANARY_TOKEN_0001");
  });

  it("does not turn an unreachable Directory into an empty list: it says so and asks to retry", async () => {
    for (const fetcher of [notFound, async () => { throw new Error("boom https://evil.example"); }, page("# nothing here")] as Fetch[]) {
      const { exit, env, raw } = await run(["REQ-no-double-booking"], fetcher);
      expect(exit).toBe(4);
      expect(env.results[0].directory.status).toBe("unavailable");
      expect(env.results[0].unclassified_products).toEqual([]);
      expect(env.actions).toHaveLength(1);
      expect(env.actions[0]).toMatchObject({ kind: "fetch_source", actor: "agent", do: { argv: ["flareplan", "discover", "REQ-no-double-booking"] } });
      expect(raw).not.toContain("evil.example");
    }
  });

  it("reports an unknown requirement with the ones that exist", async () => {
    const { exit, env } = await run(["REQ-no-double-bookin"], notFound);
    expect(exit).toBe(exitCodeFor("E_NOT_FOUND"));
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_FOUND", allowed: ["REQ-no-double-booking"], did_you_mean: ["REQ-no-double-booking"] });
  });

  it("rejects a malformed or missing ID as a usage error", async () => {
    expect((await run(["not-an-id"], notFound)).env.errors[0].code).toBe("E_BAD_ID");
    expect((await run([], notFound)).env.errors[0].code).toBe("E_VALIDATION");
  });

  const reqFile = () => join(repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
  async function withCapabilities(line: string, fn: () => Promise<void>) {
    const orig = await readFile(reqFile(), "utf8");
    await writeFile(reqFile(), orig.replace(/^capabilities:.*$/m, line));
    try {
      await fn();
    } finally {
      await writeFile(reqFile(), orig);
    }
  }
  const md = () => readFile(root("fixtures/docs/directory.md"), "utf8");

  it("treats Artifacts as the current setup when the selected Wrangler config binds it", async () => {
    await withCapabilities("capabilities: [git-compatible-repositories]", async () => {
      const file = join(repo, "wrangler.jsonc");
      const original = await readFile(file, "utf8");
      try {
        await writeFile(file, JSON.stringify({ name: "example-worker", main: "src/index.ts", artifacts: [{ binding: "REPOS", namespace: "example" }] }));
        const { env } = await run(["REQ-no-double-booking"], page(await md()));
        expect(env.errors).toEqual([]);
        expect(env.results[0].candidates[0]).toMatchObject({ kind: "status-quo", products: ["artifacts"], satisfies: ["git-compatible-repositories"] });
      } finally {
        await writeFile(file, original);
      }
    });
  });

  it("asks the agent to confirm capabilities the lexicon guessed, and not ones it declared", async () => {
    const declared = await run(["REQ-no-double-booking"], page(await md()));
    expect(declared.env.results[0].capabilities_source).toBe("declared");
    expect(declared.env.actions.map((a: { why: { template: string } }) => a.why.template)).not.toContain("discover.confirm-capabilities");
    await withCapabilities("capabilities: []", async () => {
      const { exit, env } = await run(["REQ-no-double-booking"], page(await md()));
      expect(exit).toBe(4);
      expect(env.results[0]).toMatchObject({ capabilities: ["single-winner"], capabilities_source: "guessed" });
      expect(env.actions).toContainEqual(expect.objectContaining({ kind: "fill_requirement", why: { template: "discover.confirm-capabilities", params: { requirement: "REQ-no-double-booking", capabilities: "single-winner" } } }));
    });
  });

  it("fails on a capability id that is not in the vocabulary, listing the allowed ones", async () => {
    await withCapabilities("capabilities: [single-winer]", async () => {
      const { exit, env } = await run(["REQ-no-double-booking"], page(await md()));
      expect(exit).toBe(exitCodeFor("E_VALIDATION"));
      expect(env.errors[0]).toMatchObject({ code: "E_VALIDATION", did_you_mean: ["single-winner"] });
      expect(env.errors[0].allowed).toContain("single-winner");
    });
  });

  it.each(["git-compatible-repositories", "scheduled-execution"])("keeps the alternative unverified when another candidate has evidence for %s", async (capability) => {
    await withCapabilities(`capabilities: [${capability}]`, async () => {
      const { env } = await run(["REQ-no-double-booking"], page(await md()));
      const candidates = env.results[0].candidates;
      expect(candidates[0].unverified).toContain(capability);
      expect(candidates[1].satisfies).toContain(capability);
      expect(env.actions.map((a: { why: { template: string } }) => a.why.template)).not.toContain("discover.seed-fact-needed");
      expect(env.actions).toContainEqual(expect.objectContaining({ kind: "review_decision", do: { argv: ["flareplan", "review", "<proposal.json>"] } }));
    });
  });

  it("asks for a seed fact when a capability has no basis, instead of calling it missing", async () => {
    await withCapabilities("capabilities: [agent-memory]", async () => {
      const { env } = await run(["REQ-no-double-booking"], page(await md()));
      expect(env.results[0].candidates[0].missing).toEqual([]);
      expect(env.results[0].candidates[0].unverified).toContain("agent-memory");
      expect(env.results[0].candidates.every((c: { satisfies: string[] }) => !c.satisfies.includes("agent-memory"))).toBe(true);
      expect(env.actions).toContainEqual(expect.objectContaining({ kind: "fetch_source", why: { template: "discover.seed-fact-needed", params: { capability: "agent-memory" } } }));
    });
  });
});
