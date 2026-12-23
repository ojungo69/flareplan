import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const workflow = (name: string) => parse(read(".github/workflows/" + name + ".yml"));

describe("the GitHub plugin distribution", () => {
  it("keeps the development manifest private and removes package entry points and lifecycle hooks", () => {
    const manifest = JSON.parse(read("package.json"));
    expect(manifest.private).toBe(true);
    expect(manifest.packageManager).toMatch(/^pnpm@/);
    for (const key of ["bin", "files", "publishConfig"]) expect(manifest).not.toHaveProperty(key);
    for (const key of ["prepack", "prepublishOnly", "publish", "postpublish"]) expect(manifest.scripts).not.toHaveProperty(key);
  });

  it("covers the plugin in each supported Node job without a registry or a second runtime", () => {
    const { jobs } = workflow("ci");
    expect(jobs.test.strategy.matrix.node).toEqual(["22", "24", "26"]);
    expect(jobs.test.steps).toContainEqual(expect.objectContaining({ run: "pnpm test:pack" }));
    expect(jobs.gates).toBeDefined();
    const commands = [JSON.stringify(jobs), read("scripts/pack-smoke.sh"), read("scripts/mcp-pack-smoke.mjs")].join("\n");
    expect(commands).not.toMatch(/\b(?:bun|bunx|npx|npm|yarn)\b/i);
    const checks = read("scripts/pack-smoke.sh");
    expect(checks).toContain(".omp-plugin/marketplace.json");
    expect(checks.split("\n").find(line => line.includes("ls-files --others"))).toContain(".omp-plugin");
  });

  it("checks the tag, main ancestry and matching main CI before running project code", () => {
    const { jobs } = workflow("release");
    const steps = jobs.plugin.steps;
    const check = steps.findIndex((s: { run?: string }) => s.run?.includes("git merge-base"));
    const install = steps.findIndex((s: { run?: string }) => s.run === "pnpm install --frozen-lockfile");
    expect(check).toBeGreaterThanOrEqual(0);
    expect(install).toBeGreaterThan(check);
    const guard = steps[check].run;
    expect(guard).toContain('"$GITHUB_REF_NAME" != "v$version"');
    expect(guard).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/main');
    expect(guard).toContain('--workflow ci.yml --branch main --event push --commit "$GITHUB_SHA" --status success');
  });

  it("only uploads the tested public server and its checksums with read-only repository permissions", () => {
    const release = workflow("release");
    expect(Object.keys(release.jobs)).toEqual(["plugin"]);
    expect(release.permissions).toEqual({ contents: "read" });
    expect(release.jobs.plugin.permissions).toEqual({ contents: "read", actions: "read" });
    expect(JSON.stringify(release)).not.toMatch(/id-token|\bnpm\b|\.tgz|registry-url/);
    const steps = release.jobs.plugin.steps;
    const build = steps.findIndex((s: { run?: string }) => s.run === 'pnpm test:pack --release "$RUNNER_TEMP/plugin"');
    expect(build).toBeGreaterThan(0);
    const uploads = steps.filter((s: { uses?: string }) => s.uses?.startsWith("actions/upload-artifact@"));
    expect(uploads).toHaveLength(1);
    expect(steps.indexOf(uploads[0])).toBeGreaterThan(build);
    expect(uploads[0].with).toMatchObject({
      name: "plugin-server", path: "${{ runner.temp }}/plugin/", "if-no-files-found": "error",
    });
  });
});
