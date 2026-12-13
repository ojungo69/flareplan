// The client belongs to this checkout. Only the installed binary and its dependencies serve the requests.
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const [binary, cwd, version, entry] = process.argv.slice(2);
const bun = !!process.versions.bun;
const env = { FLAREPLAN_HOME: cwd, HOME: cwd };
let launch = { command: binary };
if (entry) {
  const { command, args } = JSON.parse(readFileSync(binary, "utf8")).mcpServers.flareplan;
  const windows = process.platform === "win32";
  const runtime = bun ? "bun" : "node";
  assert.equal(command, windows ? runtime : "env");
  assert.deepEqual(args, [...(windows ? [] : [process.execPath]), realpathSync(entry), "--allow-network"]);
  launch = { command, args };
  env.PATH = windows ? dirname(process.execPath) : "/usr/bin:/bin";
  // Bun does not consume Node's fetch stub. Verify the flag above and run the same path offline.
  if (bun) launch.args = args.slice(0, -1);
  else env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent("globalThis.fetch = async () => new Response(null, { status: 503 });");
}
const client = new Client({ name: "flareplan-pack-smoke", version: "1" });
try {
  await client.connect(new StdioClientTransport({ ...launch, cwd, env, stderr: "pipe" }));
  assert.equal(client.getServerVersion()?.version, version);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["flareplan_compare", "flareplan_products", "flareplan_recommend"]);
  const advice = await client.callTool({ name: "flareplan_recommend", arguments: { query: "isolate generated JavaScript", workers_plan: "free" } });
  assert.ok(!advice.isError);
  const choices = advice.structuredContent.results[0];
  assert.equal(choices.profile.workers_plan, "free");
  const script = choices.options.find(option => option.id === "runtime-script");
  assert.deepEqual(script.products, ["dynamic-workers"]);
  if (entry && !bun) {
    // A live 503 cannot silently restore the packaged eligibility judgment.
    assert.deepEqual(script.access_unresolved, ["dynamic-workers"]);
    assert.deepEqual(script.plan_changes, []);
    assert.ok(choices.facts.every(fact => fact.freshness === "unavailable"));
  } else {
    assert.deepEqual(script.plan_changes, ["dynamic-workers"]);
    assert.equal(choices.basis, "snapshot");
    const roles = await client.callTool({ name: "flareplan_recommend", arguments: {
      query: "Look for combinations", roles: ["background job queue", "browser screenshots"],
    } });
    assert.ok(!roles.isError);
    const first = roles.structuredContent.results[0].options[0];
    assert.deepEqual(first.products, ["queues", "browser-run"]);
    assert.deepEqual(first.mapped_role_indexes, [0, 1]);
    assert.deepEqual(first.example_fact_ids, ["SF-queues-browser-run-example"]);
    assert.equal(first.fit, "not_assessed");
  }
  const result = await client.callTool({ name: "flareplan_products", arguments: { query: "workers", limit: 2 } });
  assert.ok(!result.isError);
  assert.equal(result.content[0]?.type, "text");
  const envelope = JSON.parse(result.content[0].text);
  assert.deepEqual(envelope, result.structuredContent);
  assert.equal(envelope.command, "products");
  assert.equal(envelope.flareplan, version);
  assert.ok(envelope.results.length > 0);
  assert.match(JSON.stringify(envelope.results), /snapshot/);
} finally {
  await client.close();
}
