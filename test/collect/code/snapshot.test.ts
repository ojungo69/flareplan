// Covers the Task 6 stub; Task 8 replaces both the stub and this file.
import { cp, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { digestText } from "../../../src/core/canonical.ts";

const FIXTURE = fileURLToPath(new URL("../../../fixtures/workers/booking-kv", import.meta.url));
const settings = { project: "booking-app" };

let base: string;
let repo: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-snap-")));
  repo = join(base, "repo");
  await cp(FIXTURE, repo, { recursive: true });
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("code snapshot stub", () => {
  it("normalizes the default environment without keeping secrets or the raw account ID", async () => {
    const s = await buildCodeSnapshot(repo, settings, "2026-12-06T12:00:00.000Z");
    const env = s.config?.environments[0];
    expect(env?.account_id_hash).toBe(digestText("00000000000000000000000000000001"));
    expect(env?.bindings).toContainEqual({ type: "kv", name: "BOOKINGS", id: "0000000000000000000000000000000a", remote: false });
    expect(env?.bindings).toContainEqual({ type: "var", name: "API_TOKEN", kept_value: null, value_type: "string", length: 27 });
    const text = JSON.stringify(s);
    expect(text).not.toContain("FLAREPLAN_CANARY_TOKEN_0001");
    expect(text).not.toContain("00000000000000000000000000000001");
  });

  it("keeps a digit-only var value whose name does not look secret", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), '{ "name": "x", "main": "src/index.ts", "vars": { "KILL_SWITCH_CACHE_MS": "30000", "SESSION_TTL_TOKEN": "123" } }');
    const vars = (await buildCodeSnapshot(repo, settings, "2026-12-06T12:00:00.000Z")).config?.environments[0]?.bindings;
    expect(vars).toContainEqual(expect.objectContaining({ name: "KILL_SWITCH_CACHE_MS", kept_value: "30000" }));
    expect(vars).toContainEqual(expect.objectContaining({ name: "SESSION_TTL_TOKEN", kept_value: null }));
  });

  it("finds env.X uses with spec §6.4 keys and positions", async () => {
    const s = await buildCodeSnapshot(repo, settings, "2026-12-06T12:00:00.000Z");
    const bookings = s.facts.flatMap((f) => (f.kind === "env.use" && f.binding === "BOOKINGS" ? [f] : []));
    expect(bookings.map((f) => f.key)).toEqual(["env.use:src/booking.ts#BOOKINGS", "env.use:src/booking.ts#BOOKINGS~2"]);
    expect(bookings[0]?.loc).toEqual({ file: "src/booking.ts", line: 8, column: 27 });
  });

  it("digests content only: the clock does not change it, an edit does", async () => {
    const a = await buildCodeSnapshot(repo, settings, "2026-12-06T12:00:00.000Z");
    const b = await buildCodeSnapshot(repo, settings, "2027-01-01T00:00:00.000Z");
    expect(b.digest).toBe(a.digest);
    expect(b.id).toBe(a.id);
    await writeFile(join(repo, "src/booking.ts"), "// rewritten\n");
    expect((await buildCodeSnapshot(repo, settings, "2026-12-06T12:00:00.000Z")).digest).not.toBe(a.digest);
  });

  it("never picks one of several configs silently, and never follows a symlink", async () => {
    await writeFile(join(repo, "wrangler.toml"), 'name = "x"\n');
    await symlink(join(base, "elsewhere.ts"), join(repo, "src", "linked.ts"));
    const s = await buildCodeSnapshot(repo, settings, "2026-12-06T12:00:00.000Z");
    expect(s.config).toBeNull();
    expect(s.scope.not_examined).toContainEqual({ item: "wrangler.jsonc, wrangler.toml", reason: "not_configured" });
    expect(s.scope.not_examined).toContainEqual({ item: "src/linked.ts", reason: "outside_root" });
  });
});
