import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { expect, it } from "vitest";
import { VERSION } from "../../src/core/output.ts";

it("refuses an artifact that disagrees with the digest installed by the host", () => {
  const dir = mkdtempSync(join(tmpdir(), "fp stale release "));
  try {
    const pin = join(dir, "release.txt");
    writeFileSync(pin, "server " + VERSION + " " + "f".repeat(64) + "\n");
    const out = join(dir, "server.mjs");
    const result = spawnSync(process.execPath, ["scripts/build-plugin.mjs", out, "--check", pin], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not match");
    expect(existsSync(out)).toBe(false);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

it("runs all three public tools from just the release file, with no project or package directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fp detached plugin "));
  const file = join(dir, "server.mjs");
  const client = new Client({ name: "standalone-test", version: "1" });
  try {
    const build = spawnSync(process.execPath, ["scripts/build-plugin.mjs", file], { encoding: "utf8" });
    expect(build.status, build.stderr).toBe(0);
    const source = readFileSync(file, "utf8");
    expect(source).toContain("Apache License");
    expect(source).toContain("@modelcontextprotocol/server");
    expect(source).not.toContain(process.cwd());
    const env = { HOME: dir, PATH: "", FLAREPLAN_HOME: dir };
    const reject = spawnSync(process.execPath, [file, "--repo", dir], { cwd: dir, env, encoding: "utf8" });
    expect(reject.status).toBe(2);
    expect(reject.stdout).toBe("");
    const offline = "globalThis.fetch = async () => new Response(null, { status: 503 });";
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: dir, env,
      args: ["--import=data:text/javascript," + encodeURIComponent(offline), file],
    }));
    expect(client.getServerVersion()?.version).toBe(VERSION);
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(["flareplan_compare", "flareplan_products", "flareplan_recommend"]);
    expect(tools.every(t => t.annotations?.readOnlyHint && t.annotations.openWorldHint)).toBe(true);
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    const current = await call("flareplan_recommend", { query: "isolate generated JavaScript", workers_plan: "free" });
    expect(current.structuredContent).toMatchObject({
      flareplan: VERSION, results: [expect.objectContaining({
        profile: expect.objectContaining({ workers_plan: "free" }),
        options: expect.arrayContaining([expect.objectContaining({
          products: ["dynamic-workers"], access_unresolved: ["dynamic-workers"],
        })]),
      })],
    });
    const search = await call("flareplan_products", { query: "r2" });
    expect(search.isError).not.toBe(true);
    expect(JSON.stringify(search.structuredContent)).toMatch(/snapshot/);
    const compare = await call("flareplan_compare", { products: ["r2", "kv"] });
    expect(compare.isError).not.toBe(true);
    expect(JSON.stringify(compare.structuredContent)).toContain('"r2"');
    const project = await call("flareplan_recommend", { query: "a database", project: true });
    expect(project.isError).toBe(true);
    expect(JSON.stringify(project.structuredContent)).toContain("E_NOT_ALLOWED");
    expect(readdirSync(dir)).toEqual(["server.mjs"]);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
