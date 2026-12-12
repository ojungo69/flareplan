import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../../src/commands/context.ts";
import { discover } from "../../src/commands/discover.ts";
import { exitCodeFor } from "../../src/core/errors.ts";
import * as engine from "../../src/core/engine.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import type { Model } from "../../src/core/schema/model.ts";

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

  async function withEvidence(edit: (m: Model) => void) {
    const m = await engine.loadModel(await resolveStateRoot({ repo }), { now: "2026-12-12T14:00:00.000Z" });
    edit(m);
    const spy = vi.spyOn(engine, "loadModel").mockResolvedValue(m);
    try {
      return await run(["REQ-no-double-booking", "--offline"], notFound);
    } finally {
      spy.mockRestore();
    }
  }

  async function withSender(fn: () => Promise<void>) {
    const file = join(repo, "wrangler.jsonc");
    const original = await readFile(file, "utf8");
    try {
      await writeFile(file, JSON.stringify({ name: "worker", main: "src/index.ts", send_email: [{ name: "MAIL" }] }));
      await withCapabilities("capabilities: [transactional-email]", fn);
    } finally {
      await writeFile(file, original);
    }
  }

  it("asks for a preview availability decision even when a send_email binding already exists", async () => {
    await withSender(async () => {
      const { env, exit } = await run(["REQ-no-double-booking", "--offline"], notFound);
      expect(env.errors).toEqual([]);
      expect(env.results[0].candidates).toMatchObject([
        { kind: "status-quo", products: ["email-service"], satisfies: [], unverified: ["transactional-email"] },
        { kind: "minimal-change", products: ["email-service"], satisfies: [], unverified: ["transactional-email"] },
      ]);
      expect(env.state).toBe("needs_input");
      expect(exit).toBe(4);
      expect(env.actions).toMatchObject([{
        kind: "review_decision", actor: "agent",
        why: { template: "discover.preview-availability", params: { requirement: "REQ-no-double-booking", capability: "transactional-email" } },
        do: { argv: ["flareplan", "review", "<proposal.json>"] },
        options: [expect.stringMatching(/availability.*limits/i)],
        done_when: expect.stringMatching(/reviewed decision.*availability.*defer/i),
      }]);
    });
  });

  it.each([
    ["stale", "fetch_source", ["sources", "sync"]],
    ["awaiting review", "ask_user", ["facts", "review", "SF-email-service-outbound"]],
  ] as const)("asks for the right next step when preview evidence is %s", async (state, kind, argv) => {
    await withSender(async () => {
      const { env } = await withEvidence(m => {
        const id = "SF-email-service-outbound";
        m.facts.set(id, { ...m.facts.get(id)!, freshness: state === "stale" ? "stale" : "current", needs_review: state === "awaiting review" });
      });
      expect(["needs_input", "blocked_on_human"]).toContain(env.state);
      expect(env.actions).toMatchObject([{ kind, do: { argv: ["flareplan", ...argv] } }]);
    });
  });

  it("asks for review of a preview fact even when no binding or proposal mentions the product", async () => {
    await withCapabilities("capabilities: [transactional-email]", async () => {
      const id = "SF-email-service-outbound";
      const { env } = await withEvidence(m => m.facts.set(id, { ...m.facts.get(id)!, needs_review: true }));
      expect(env.results[0].candidates.every((c: { products: string[] }) => !c.products.includes("email-service"))).toBe(true);
      expect(env.actions).toMatchObject([{ kind: "ask_user", do: { argv: ["flareplan", "facts", "review", id] } }]);
    });
  });

  it.each(["unavailable", "stale", "review", "retired", "missing", "set aside"] as const)(
    "checks independent Artifacts GA evidence when it is %s", async state => {
      await withCapabilities("capabilities: [git-compatible-repositories]", async () => {
        const id = "SF-status-artifacts";
        const { env } = await withEvidence(m => {
          m.config!.environments[0]!.bindings = [{ type: "other", name: "REPOS", config_key: "artifacts[0]", remote: false }];
          const fact = m.facts.get(id)!;
          const reason = { at: m.now, reason: "Replaced by a newer reference." };
          if (state === "missing") m.facts.delete(id);
          else if (state === "review") m.facts.set(id, { ...fact, needs_review: true });
          else if (state === "retired") m.facts.set(id, { ...fact, freshness: "stale", retired: reason });
          else if (state === "set aside") m.facts.set(id, { ...fact, freshness: "stale", set_aside: { ...reason, kept: "SF-artifacts-git-client" } });
          else m.facts.set(id, { ...fact, freshness: state });
        });
        expect(env.results[0].candidates.every((c: { satisfies: string[] }) => c.satisfies.length === 0)).toBe(true);
        expect(env.actions).toHaveLength(1);
        const [action] = env.actions;
        if (state === "review") expect(action.do.argv).toEqual(["flareplan", "facts", "review", id]);
        else if (state === "stale" || state === "unavailable") expect(action.do.argv).toEqual(["flareplan", "sources", "sync"]);
        else expect(action).toMatchObject({ kind: "review_decision", done_when: expect.stringMatching(/defer/i) });
      });
    });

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

  it("requests an availability review for a known private beta, keeping every option unverified", async () => {
    await withCapabilities("capabilities: [agent-memory]", async () => {
      const { env } = await run(["REQ-no-double-booking"], page(await md()));
      expect(env.results[0].candidates[0].missing).toEqual([]);
      expect(env.results[0].candidates[0].unverified).toContain("agent-memory");
      expect(env.results[0].candidates.every((c: { satisfies: string[] }) => !c.satisfies.includes("agent-memory"))).toBe(true);
      expect(env.actions).toMatchObject([{ kind: "review_decision", why: { template: "discover.preview-availability", params: { capability: "agent-memory" } } }]);
    });
  });

  it("asks for a seed fact when the catalog has no basis for the capability", async () => {
    await withCapabilities("capabilities: [agent-memory]", async () => {
      const { env } = await withEvidence(m => {
        m.catalog = { ...m.catalog, products: m.catalog.products.filter(p => p.id !== "agent-memory") };
      });
      expect(env.results[0].candidates[0]).toMatchObject({ missing: [], unverified: ["agent-memory"] });
      expect(env.actions).toContainEqual(expect.objectContaining({ kind: "fetch_source", why: { template: "discover.seed-fact-needed", params: { capability: "agent-memory" } } }));
    });
  });
});
