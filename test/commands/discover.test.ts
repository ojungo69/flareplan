import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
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
const page = (body: string): Fetch => async (url) => ({ status: 200, contentType: "text/markdown", body, finalUrl: url.href });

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
});
