// The client belongs to this checkout. Only the installed binary and its dependencies serve the requests.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const [binary, cwd, version] = process.argv.slice(2);
const client = new Client({ name: "flareplan-pack-smoke", version: "1" });
try {
  await client.connect(new StdioClientTransport({ command: binary, cwd, env: { FLAREPLAN_HOME: cwd }, stderr: "pipe" }));
  assert.equal(client.getServerVersion()?.version, version);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["flareplan_compare", "flareplan_products"]);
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
