import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const doc = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const { version } = JSON.parse(doc("package.json"));

it("publishes the same checksum file that the installation instructions read", () => {
  const steps = doc("CONTRIBUTING.md");
  const install = doc("docs/mcp-clients.md");
  for (const tool of ["sha256sum", "shasum -a 256"]) {
    expect(steps).toContain(tool + " flareplan-*.tgz > SHA256SUMS");
    expect(install).toContain(tool + " -c SHA256SUMS");
  }
});

it.each(["README.md", "README.ja.md", "docs/mcp-clients.md"])("pins package manager examples to the same GitHub asset in %s", file => {
  const body = doc(file);
  expect(body).toContain(`https://github.com/ojungo69/flareplan/releases/download/v${version}/flareplan-${version}.tgz`);
  expect(body).toContain("pnpm dlx --package=");
  expect(body).toContain("bunx --bun --ignore-scripts --package");
  expect(body).toContain("yarn dlx -p");
  expect(body).toContain("npm install --ignore-scripts");
  expect(body).toContain("flareplan-plugin");
  expect(body).not.toMatch(/\b(?:npm|npx)\s[^\n]*--allow-remote/);
});
const reviewPaths = (file: string) => [...doc(file).matchAll(/flareplan review (?:--\S+ )*(\S+\.json)/g)].map((m) => m[1]!);

// `review` resolves a proposal path against the working directory, and the docs run every command from the repository
// root, where `proposal new` writes the scaffold under .flareplan/inputs/proposals/. A path without .flareplan/ fails
// with E_NOT_FOUND (found by running the published package as a new user).
describe("the proposal path the docs give review", () => {
  it.each(["plugin/skills/flareplan/SKILL.md", "README.md", "README.ja.md"])("is the one proposal new writes, in %s", (file) => {
    const paths = reviewPaths(file);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p).toMatch(/^\.flareplan\/inputs\/proposals\/[^/]+\.json$/);
  });

  it("is the one proposal new writes in every tracked Markdown file", () => {
    // -z: git quotes names with unusual characters otherwise, and the quoted name would not open.
    const files = execFileSync("git", ["ls-files", "-z", "*.md"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    const found = files.flatMap((file) => reviewPaths(file).map((p) => `${file}: ${p}`));
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((x) => !/: \.flareplan\/inputs\/proposals\/[^/]+\.json$/.test(x))).toEqual([]);
  });
});

it.each(["README.md", "README.ja.md", "plugin/README.md", "docs/mcp-clients.md"])(
  "registers the same fresh destination that was prepared in %s", file => {
    const content = doc(file);
    expect(content).toContain('PLUGIN_PACKAGE="$PWD/.local-plugins"');
    expect(content).toContain('PLUGIN_PACKAGE="$PWD/.local-plugins-advice"');
    expect(content).toContain('node plugin/prepare.mjs "$PLUGIN_PACKAGE" --advice-repo');
    for (const client of ["codex", "claude"]) expect(content).toContain(client + ' plugin marketplace add "$PLUGIN_PACKAGE"');
    for (const client of ["grok", "agy"]) expect(content).toContain(client + ' plugin install "$PLUGIN_PACKAGE/plugin"');
  },
);
