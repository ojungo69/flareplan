import { setImmediate } from "node:timers/promises";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";
import { createServer } from "../../src/mcp/tools.ts";

it.each([
  { name: "flareplan_recommend", arguments: { query: "isolate generated JavaScript" } },
  { name: "flareplan_products", arguments: { query: "R2", updates: true } },
  { name: "flareplan_compare", arguments: { products: ["kv", "d1"] } },
])("cancelling $name stops its reads and leaves concurrent searches alone", async (request) => {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "cancellation-test", version: "1" });
  const server = createServer({ allowNetwork: true });
  const release = Promise.withResolvers<void>();
  // Each command captures its own fetch implementation on entry.
  function pauseReads() {
    const started = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", async (_url: URL, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      started.resolve();
      await release.promise;
      signal.throwIfAborted();
      return new Response(null, { status: 503 });
    });
    return { signals, started: started.promise };
  }

  try {
    await server.connect(remote);
    await client.connect(local);
    const stop = new AbortController();
    const first = pauseReads();
    const cancelled = client.callTool(request, { signal: stop.signal });
    await first.started;
    const second = pauseReads();
    const other = client.callTool({ name: "flareplan_products", arguments: { limit: 1 } });
    await second.started;
    const count = first.signals.length;
    stop.abort();
    await expect(cancelled).rejects.toThrow();
    release.resolve();
    expect((await other).isError).not.toBe(true);
    await setImmediate();
    expect(first.signals).toHaveLength(count);
    expect(first.signals.every(s => s.aborted)).toBe(true);
    expect(second.signals.some(s => s.aborted)).toBe(false);
  } finally {
    release.resolve();
    await client.close();
    vi.unstubAllGlobals();
  }
});
