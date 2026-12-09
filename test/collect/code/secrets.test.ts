import * as fsp from "node:fs/promises";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectSecretNames } from "../../../src/collect/code/secrets.ts";
import { buildCodeSnapshot, codeSnapshotUntrusted } from "../../../src/collect/code/snapshot.ts";
import { digestText } from "../../../src/core/canonical.ts";

// Every open and readFile in this file's module graph is recorded, so a read of .dev.vars or .env* cannot hide.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, open: vi.fn(real.open), readFile: vi.fn(real.readFile) };
});

const CANARY = "FLAREPLAN_CANARY_SECRET_0002";
let base: string;
let repo: string;

async function put(rel: string, text: string): Promise<void> {
  await mkdir(join(repo, rel, ".."), { recursive: true });
  await writeFile(join(repo, rel), text);
}

const opened = () =>
  [...vi.mocked(fsp.open).mock.calls, ...vi.mocked(fsp.readFile).mock.calls].map(([p]) => basename(String(p)));
// Lower case: macOS volumes ignore it, so `.DEV.VARS` opens `.dev.vars`.
const secretFiles = (names: string[]) =>
  names.filter((n) => /^\.(?:dev\.vars|env)(?:\..*)?$/.test(n.toLowerCase()) && n !== ".dev.vars.example" && n !== ".env.example");

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-secrets-")));
  repo = join(base, "repo");
  await put(".dev.vars", `API_KEY=${CANARY}\n`);
  await put(".env", `API_KEY=${CANARY}\n`);
  await put(".env.local", `OTHER=${CANARY}\n`);
  await put(".dev.vars.example", "# names only\nSTRIPE_KEY=\nexport WEBHOOK_SECRET=\"example\"\nKV=\n");
  await put("worker-configuration.d.ts", "declare namespace Cloudflare { interface Env { SESSION_SECRET: string; KV: KVNamespace } }\n");
  vi.mocked(fsp.open).mockClear();
  vi.mocked(fsp.readFile).mockClear();
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("collectSecretNames", () => {
  it("returns names from the example file and interface Env, minus declared ones, and never opens .dev.vars or .env*", async () => {
    const names = await collectSecretNames(repo, new Set(["KV"]));
    expect(names).toEqual([
      { name: "SESSION_SECRET", source: "worker-configuration.d.ts" },
      { name: "STRIPE_KEY", source: ".dev.vars.example" },
      { name: "WEBHOOK_SECRET", source: ".dev.vars.example" },
    ]);
    expect(opened()).toContain(".dev.vars.example");
    expect(secretFiles(opened())).toEqual([]);
    expect(JSON.stringify(names)).not.toContain(CANARY);
  });

  // dotenv lets a quoted value span lines (a PEM key): a `NAME=` inside it is part of the value, not a name.
  it("reads no names from the lines of a quoted multi-line value", async () => {
    await put(".dev.vars.example", 'PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nFOO=bar\n-----END PRIVATE KEY-----"\nSINGLE=\'a\nBAR=b\'\nNEXT=\n');
    const names = await collectSecretNames(repo, new Set(["KV"]));
    expect(names.map((n) => n.name)).toEqual(["NEXT", "PRIVATE_KEY", "SESSION_SECRET", "SINGLE"]);
  });

  it("SCAN-23 closes a quote after a pair of backslashes", async () => {
    for (const q of ["'", '"', "`"]) {
      const slash = "\\";
      await put(".dev.vars.example", `FIRST=${q}sample${slash.repeat(2)}${q}\nMIDDLE=\nNEXT=${q}sample${slash}${q}\nINSIDE=sample${q}\n`);
      const names = await collectSecretNames(repo, new Set(["KV"]));
      expect(names.map((n) => n.name)).toEqual(["FIRST", "MIDDLE", "NEXT", "SESSION_SECRET"]);
    }
  });

  // Review Focus 1: another Worker's `interface Env` is that Worker's secrets, not this one's.
  it("skips the declaration files of a sub-directory that holds its own Worker config", async () => {
    await put("wrangler.jsonc", "{}");
    await put("workers/other/wrangler.toml", "");
    await put("workers/other/worker-configuration.d.ts", "interface Env { OTHER_SECRET: string }\n");
    await put("types/env.d.ts", "interface Env { MINE: string }\n");
    const names = await collectSecretNames(repo, new Set(["KV"]));
    expect(names.map((n) => n.name)).toEqual(["MINE", "SESSION_SECRET", "STRIPE_KEY", "WEBHOOK_SECRET"]);
  });

  it("a whole snapshot never opens them either, and lists the candidates the config does not declare", async () => {
    await put("wrangler.jsonc", '{ "name": "example-worker", "main": "src/index.ts", "kv_namespaces": [{ "binding": "KV", "id": "0000000000000000000000000000a001" }] }');
    await put("src/index.ts", "interface Env { A?: string; KV: KVNamespace }\nexport default { async fetch(r: Request, env: Env) { return new Response(env.A); } };\n");
    const s = await buildCodeSnapshot(repo, { project: "example" }, "2026-12-06T12:00:00.000Z");
    expect(s.secret_names.map((n) => n.name)).toEqual(["A", "SESSION_SECRET", "STRIPE_KEY", "WEBHOOK_SECRET"]);
    expect(secretFiles(opened())).toEqual([]);
    expect(JSON.stringify(s)).not.toContain(CANARY);
  });

  it("records the digest of every file it takes names from; one that does not parse is not examined", async () => {
    await put("wrangler.jsonc", '{ "name": "example-worker", "main": "src/index.ts" }');
    await put("src/index.ts", "export default { async fetch() { return new Response(); } };\n");
    await put("types/broken.d.ts", "declare const = ;\n");
    const s = await buildCodeSnapshot(repo, { project: "example" }, "2026-12-06T12:00:00.000Z");
    const digestOf = async (rel: string) => digestText(await fsp.readFile(join(repo, rel), "utf8"));
    expect(s.files).toEqual(
      expect.arrayContaining([
        { path: ".dev.vars.example", digest: await digestOf(".dev.vars.example") },
        { path: "worker-configuration.d.ts", digest: await digestOf("worker-configuration.d.ts") },
        { path: "types/broken.d.ts", digest: await digestOf("types/broken.d.ts") },
      ]),
    );
    expect(s.scope.examined).toEqual(expect.arrayContaining([".dev.vars.example", "worker-configuration.d.ts"]));
    expect(s.scope.examined).not.toContain("types/broken.d.ts");
    expect(s.scope.not_examined).toContainEqual({ item: "types/broken.d.ts", reason: "unsupported_syntax" });
  });

  // The config is project input: its `main` must not be a way to read real values.
  it.each([".dev.vars", ".env", ".DEV.VARS", ".dev.vars.staging", "src/.env.local"])("a config main of %s is refused before it is opened", async (main) => {
    await put(".dev.vars.staging", `API_KEY=${CANARY}\n`);
    await put("src/.env.local", `API_KEY=${CANARY}\n`);
    await put("wrangler.jsonc", JSON.stringify({ name: "example-worker", main }));
    const s = await buildCodeSnapshot(repo, { project: "example" }, "2026-12-06T12:00:00.000Z");
    expect(secretFiles(opened())).toEqual([]);
    expect(s.files.map((f) => f.path)).not.toContain(main);
    expect(s.scope.examined).not.toContain(main);
    expect(s.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#main", reason: "other" });
    expect(codeSnapshotUntrusted(s)).toContainEqual({
      source: "wrangler.jsonc#main",
      provenance: "observed",
      text: main,
    });
    expect(JSON.stringify(s)).not.toContain(CANARY);
  });
});
