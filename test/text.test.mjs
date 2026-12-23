// FlarePlan is text, so these tests read text: the same paragraph everywhere, one version, nothing that runs.
// Run with: node --test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = path => readFileSync(join(root, path), "utf8");
const json = path => JSON.parse(read(path));
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" }).split("\n").filter(f => f && existsSync(join(root, f)));
const skill = "plugin/skills/flareplan";
const paragraph = { en: read(`${skill}/paragraph.en.md`).trim(), ja: read(`${skill}/paragraph.ja.md`).trim() };
const version = json("plugin/plugin.json").version;

test("the plugin holds text, manifests and the logo, and nothing that runs", () => {
  assert.deepEqual(files.filter(f => f.startsWith("plugin/")).sort(), [
    "plugin/.antigravity-plugin/plugin.json", "plugin/.claude-plugin/plugin.json", "plugin/README.md", "plugin/assets/logo.png", "plugin/assets/logo.svg", "plugin/plugin.json",
    `${skill}/SKILL.md`, `${skill}/paragraph.en.md`, `${skill}/paragraph.ja.md`,
  ]);
  for (const f of files.filter(f => /plugin\.json$|marketplace\.json$/.test(f))) assert.doesNotMatch(read(f), /mcpServers|"hooks"|"command"|nodejs\.org|"network"/, f);
});

test("every manifest, both READMEs and the changelog name the same version", () => {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  for (const f of ["plugin/.claude-plugin/plugin.json", "plugin/.antigravity-plugin/plugin.json"]) assert.equal(json(f).version, version, f);
  const omp = json(".omp-plugin/marketplace.json").plugins[0];
  assert.equal(omp.version, version);
  assert.equal(omp.source.ref, `v${version}`);
  for (const f of ["README.md", "README.ja.md"]) {
    const named = [...read(f).matchAll(/flareplan(?:\.git#|@|\/tree\/|\/)v(\d+\.\d+\.\d+)/g)].map(m => m[1]);
    assert.ok(named.length >= 5, `${f} names ${named.length} versions`);
    assert.deepEqual([...new Set(named)], [version], f);
  }
  assert.match(read("CHANGELOG.md"), new RegExp(`^## \\[?${version.replaceAll(".", "\\.")}`, "m"));
});

test("both languages of the paragraph have the same parts", () => {
  for (const [language, text] of Object.entries(paragraph)) {
    assert.equal(text.split("\n\n").length, 3, `${language}: heading and two parts`);
    assert.equal(text.split("YYYY-MM-DD").length, 2, `${language}: one day to fill in`);
    assert.match(text, /^## .*Cloudflare/, language);
    assert.match(text, /docs\/decisions/, language);
    assert.match(text, /30/, language);
  }
});

test("the READMEs show the paragraph word for word, for people who add it by hand", () => {
  assert.ok(read("README.md").includes(paragraph.en));
  assert.ok(read("README.ja.md").includes(paragraph.ja));
});

test("the skill is named, described and links to files that exist", () => {
  const text = read(`${skill}/SKILL.md`), head = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
  assert.match(head, /^name: flareplan$/m);
  const description = /^description: (.+)$/m.exec(head)?.[1] ?? "";
  assert.ok(description.includes("FlarePlan") && description.length <= 1024, `description has ${description.length} characters`);
  const links = [...text.matchAll(/\]\((?!https?:)([^)#]+)\)/g)].map(m => m[1]);
  assert.ok(links.length >= 2);
  for (const link of links) assert.ok(existsSync(join(root, skill, link)), link);
});

test("no file holds a home path, an account ID or a token", () => {
  for (const f of files.filter(f => /\.(?:md|json|ya?ml|mjs)$/.test(f) && f !== "test/text.test.mjs" && !f.startsWith("docs/superpowers/"))) {
    const text = read(f);
    assert.doesNotMatch(text, /\/(?:Users|home)\/[a-z][\w.-]+/, f);
    assert.doesNotMatch(text, /(?<![0-9a-zA-Z])[0-9a-f]{32}(?![0-9a-zA-Z])/, f);
    assert.doesNotMatch(text, /(?:gh[pousr]_|sk-ant-|cfut_|cfat_)[A-Za-z0-9_-]{16,}/, f);
  }
});
