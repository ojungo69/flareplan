// FlarePlan is text, so these tests read text: the same paragraph everywhere, one version, nothing that runs.
// Run with: node --test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = path => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
const json = path => JSON.parse(read(path));
// -z: without it Git quotes names that are not ASCII, and such a file would escape every test.
const files = execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" }).split("\0").filter(f => f && existsSync(join(root, f)));
const skill = "plugin/skills/flareplan";
const paragraph = { en: read(`${skill}/paragraph.en.md`).trim(), ja: read(`${skill}/paragraph.ja.md`).trim() };
const version = json("plugin/plugin.json").version;

test("the plugin holds text, manifests and the logo, and nothing that runs", () => {
  assert.deepEqual(files.filter(f => f.startsWith("plugin/")).sort(), [
    "plugin/.antigravity-plugin/plugin.json", "plugin/.claude-plugin/plugin.json", "plugin/README.md", "plugin/assets/logo.png", "plugin/assets/logo.svg", "plugin/plugin.json",
    `${skill}/SKILL.md`, `${skill}/paragraph.en.md`, `${skill}/paragraph.ja.md`,
  ]);
  for (const f of files.filter(f => /plugin\.json$|marketplace\.json$/.test(f))) assert.doesNotMatch(read(f), /mcpServers|"hooks"|"command"|nodejs\.org|"network"/, f);
  // Claude Code runs hooks from the head of a skill and commands written as !`…` or in a block that starts with ```! in its text.
  assert.doesNotMatch(read(`${skill}/SKILL.md`), /^(?:hooks|allowed-tools):|!`|^```!/m);
});

test("every manifest, both READMEs and the changelog name the same version", () => {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  for (const f of ["plugin/.claude-plugin/plugin.json", "plugin/.antigravity-plugin/plugin.json"]) assert.equal(json(f).version, version, f);
  const omp = json(".omp-plugin/marketplace.json").plugins[0];
  assert.equal(omp.version, version);
  assert.equal(omp.source.ref, `v${version}`);
  for (const f of ["README.md", "README.ja.md"]) {
    const commands = [...read(f).matchAll(/```sh\n([\s\S]*?)```/g)].map(m => m[1]).join("");
    const named = [...commands.matchAll(/\bv(\d[^\s'"#/]*)/g)].map(m => m[1]);
    assert.deepEqual(named, Array(5).fill(version), `${f}: five install commands, and this version in all of them`);
  }
  assert.ok(read("CHANGELOG.md").split("\n").some(line => line.startsWith(`## [${version}] - 2`)), "an entry in the changelog");
});

test("both languages of the paragraph have the same parts", () => {
  const sentences = { en: /[.?](?=\s|$)/g, ja: /。/g }, days = { en: "30 days ahead", ja: "30 日後" };
  const count = Object.fromEntries(Object.entries(paragraph).map(([language, text]) => {
    assert.equal(text.split("YYYY-MM-DD").length, 2, `${language}: one day to fill in`);
    assert.match(text, /^## Cloudflare/, language);
    assert.ok(text.includes(days[language]), `${language}: the next check in 30 days`);
    assert.equal(text.split("docs/decisions").length, 3, `${language}: names the folder of the notes twice`);
    return [language, text.split("\n\n").slice(1).map(part => part.match(sentences[language])?.length)];
  }));
  assert.equal(count.en.length, 2, "a heading and two parts");
  assert.deepEqual(count.en, count.ja, "as many sentences in each part");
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

test("no file holds a home path, an account ID, a token or an email address", () => {
  const invented = new Set(["/Users/a", "/Users/alice", "/Users/x", "0".repeat(31) + "1"]);
  const secret = [
    /\/(?:Users|home)\/[A-Za-z][\w.-]*/g,
    /(?<![0-9a-zA-Z])[0-9a-f]{32}(?![0-9a-zA-Z])/g,
    /(?:gh[pousr]_|github_pat_|sk-ant-|cfut_|cfat_)[A-Za-z0-9_-]{16,}/g,
    /(?<![\w.+-])(?!noreply@)[\w.+-]+@(?!example\.|users\.noreply\.github\.com)(?:[\w-]+\.)+(?!example\b)[a-z]{2,}\b/gi,
  ];
  const found = [];
  for (const f of files.filter(f => !f.endsWith(".png") && lstatSync(join(root, f)).isFile())) read(f).split("\n").forEach((line, i) => {
    if (secret.some(pattern => [...line.matchAll(pattern)].some(m => !invented.has(m[0])))) found.push(`${f}:${i + 1}`);
  });
  assert.deepEqual(found, [], "the places, without what stands there");
});
