import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const doc = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const { version } = JSON.parse(doc("package.json"));

it.each(["README.md", "README.ja.md", "plugin/README.md", "docs/mcp-clients.md"])(
  "offers a direct, versioned install for every agent before local setup in %s", file => {
    const body = doc(file);
    const first = body.split(/(?:node plugin\/prepare|pnpm install|node src\/cli)/, 1)[0]!;
    const repo = "ojungo69/flareplan";
    const git = "https://github.com/" + repo;
    expect(first).toContain("codex plugin marketplace add " + repo + "@v" + version + " && codex plugin add flareplan@flareplan");
    expect(first).toContain("claude plugin install flareplan --marketplace '" + git + ".git#v" + version + "'");
    expect(first).toContain("grok plugin install '" + repo + "@v" + version + "#plugin' --trust");
    expect(first).toContain("agy plugin install " + git + "/tree/v" + version + "/plugin");
    const omp = "https://raw.githubusercontent.com/" + repo + "/v" + version + "/.omp-plugin/marketplace.json";
    expect(first).toContain("omp plugin marketplace add " + omp + " && omp plugin install flareplan@flareplan");
  },
);

it("covers OMP's server name, incomplete displays and the separate manual MCP path", () => {
  const guide = doc("docs/mcp-clients.md");
  expect(guide).toContain("/mcp test flareplan:flareplan");
  expect(guide).toContain("/mcp add flareplan-public --scope user -- flareplan-mcp --allow-network");
  const skill = doc("plugin/skills/flareplan/SKILL.md");
  expect(skill).toContain("flareplan:flareplan");
  expect(skill).toContain("result.text");
  expect(skill).toContain("result.hasError");
});

it("checks the public server before running the versioned file as a manual MCP server", () => {
  const steps = doc("CONTRIBUTING.md");
  const install = doc("docs/mcp-clients.md");
  const server = "flareplan-" + version + ".mjs";
  expect(steps).toContain("SHA256SUMS");
  expect(steps).toContain("--check plugin/release.txt");
  expect(install).toContain(server);
  for (const tool of ["sha256sum", "shasum -a 256"]) {
    const check = install.indexOf(tool + " -c SHA256SUMS");
    expect(check).toBeGreaterThan(0);
    expect(install.indexOf("node " + server)).toBeGreaterThan(check);
  }
});

it("shows how to replace the old marketplace before registering a same-name local copy", () => {
  const guide = doc("docs/mcp-clients.md");
  const section = guide.split("### Switch installations")[1]?.split("\n## ")[0] ?? "";
  for (const command of [
    "codex plugin remove flareplan@flareplan", "codex plugin marketplace remove flareplan",
    "claude plugin uninstall flareplan@flareplan --keep-data", "claude plugin marketplace remove flareplan --scope user",
    "grok plugin uninstall flareplan --keep-data", "agy plugin uninstall flareplan",
    "omp plugin uninstall flareplan@flareplan && omp plugin marketplace remove flareplan",
  ]) expect(section).toContain(command);
  expect(guide.split("## Register the native plugin")[1]).toContain("#switch-installations");
  const local = doc("plugin/README.md");
  expect(local).toContain("#switch-installations");
  expect(local.split("## Optional Claude Code hooks")[1]).toContain('export PATH="$PWD/plugin/scripts:$PATH"');
});

it.each(["README.md", "README.ja.md", "docs/mcp-clients.md", "plugin/README.md", "CONTRIBUTING.md"])("has no retired package installation or publishing recipe in %s", file => {
  const body = doc(file);
  expect(body).not.toMatch(/\b(?:npm|bun|pnpm|yarn)\s+(?:install\s+--ignore-scripts|install\s+flareplan|add\s+["']?flareplan|pack\b|publish\b|stage\b|dlx\b|--bun\b)|\bbunx\b|\bflareplan-plugin\b|\.tgz\b|node_modules\/\.bin\/flareplan/i);
  expect(body).not.toMatch(/\b(?:npm|npx)\s[^\n]*--allow-remote/);
});
const reviewPaths = (file: string) => [...doc(file).matchAll(/flareplan review (?:--\S+ )*(\S+\.json)/g)].map((m) => m[1]!);

// `review` resolves a proposal path against the working directory, and the docs run every command from the repository
// root, where `proposal new` writes the scaffold under .flareplan/inputs/proposals/. A path without .flareplan/ fails
// with E_NOT_FOUND (found by running the published package as a new user).
describe("the proposal path the docs give review", () => {
  it.each(["plugin/skills/flareplan/SKILL.md", "plugin/skills/flareplan/references/project.md", "README.md", "README.ja.md"])("is the one proposal new writes, in %s", (file) => {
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
    expect(content).toContain('omp plugin marketplace add "$PLUGIN_PACKAGE" && omp plugin install flareplan@flareplan');
    for (const client of ["grok", "agy"]) expect(content).toContain(client + ' plugin install "$PLUGIN_PACKAGE/plugin"');
  },
);
