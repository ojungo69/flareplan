import { cp, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { trustRepo } from "../../src/commands/trust.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { BOOKING_KV, sandbox, type Sandbox } from "../cli/helpers.ts";

let sb: Sandbox;
beforeEach(async () => {
  sb = await sandbox(BOOKING_KV);
});
afterEach(() => sb.cleanup());

describe("trustRepo", () => {
  it("keeps every entry when two repositories are trusted at the same time", async () => {
    const other = join(sb.base, "other");
    await cp(sb.repo, other, { recursive: true });
    const roots = await Promise.all([sb.repo, other].map((repo) => resolveStateRoot({ repo })));
    await Promise.all(roots.map((r) => trustRepo(r)));
    const config = JSON.parse(await readFile(join(sb.base, "home/config.json"), "utf8")) as { trusted: { repo: string }[] };
    expect(config.trusted.map((t) => t.repo).sort()).toEqual(roots.map((r) => r.repo).sort());
    expect(await readdir(join(sb.base, "home"))).not.toContain("config.lock");
  });
});
