import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { loadRegistry, loadUserConfig, saveRegistry, updateRegistry } from "../../src/core/registry.ts";

describe("registry and user config", () => {
  const saved = process.env.FLAREPLAN_HOME;
  let home: string;
  beforeEach(({ onTestFinished }) => {
    const base = mkdtempSync(join(tmpdir(), "fp-reg-"));
    onTestFinished(() => {
      expect(process.env.FLAREPLAN_HOME).toBe(saved);
      expect(existsSync(base)).toBe(false);
    });
    home = join(base, "home");
    process.env.FLAREPLAN_HOME = home;
    return () => {
      if (saved === undefined) delete process.env.FLAREPLAN_HOME;
      else process.env.FLAREPLAN_HOME = saved;
      rmSync(base, { recursive: true, force: true });
    };
  });

  it("an absent registry is empty and an absent config is null", async () => {
    expect(await loadRegistry()).toEqual({ version: 1, projects: [], accounts: [] });
    expect(await loadUserConfig()).toBeNull();
  });

  it("round-trips a registry with private file modes", async () => {
    const r = { version: 1 as const, projects: [{ repo: "/r", project: "app", account_label: "main" }], accounts: [{ label: "main", hash: `sha256:${"a".repeat(64)}` as const }] };
    await saveRegistry(r);
    expect(await loadRegistry()).toEqual(r);
    expect(statSync(join(home, "registry.json")).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });

  it("a malformed registry or config is an error, never silently empty", async () => {
    await saveRegistry({ version: 1, projects: [], accounts: [] });
    writeFileSync(join(home, "registry.json"), "{not json");
    await expect(loadRegistry()).rejects.toMatchObject({ code: "E_VALIDATION" });
    writeFileSync(join(home, "registry.json"), JSON.stringify({ version: 2 }));
    await expect(loadRegistry()).rejects.toMatchObject({ code: "E_VALIDATION" });
    writeFileSync(join(home, "config.json"), JSON.stringify({ version: 1, runners: {} }));
    await expect(loadUserConfig()).rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("updateRegistry serializes concurrent writers so no entry is lost", async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        updateRegistry((r) => ({ ...r, projects: [...r.projects, { repo: `/r${i}`, project: `app-${i}`, account_label: "main" }] })),
      ),
    );
    expect((await loadRegistry()).projects.map((p) => p.repo).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `/r${i}`).sort());
  });

  it("updateRegistry skips the write when the change returns null", async () => {
    expect(await updateRegistry(() => null)).toEqual({ version: 1, projects: [], accounts: [] });
    expect(existsSync(join(home, "registry.json"))).toBe(false);
  });
});
