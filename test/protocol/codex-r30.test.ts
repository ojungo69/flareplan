import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProjectConfig } from "../../src/collect/config/load.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { remoteRefusal } from "../../src/protocol/attest.ts";

const OBL = "OBL-single-winner-0001";
const SETTINGS = { project: "codex-r30" };

describe("Codex round-30 attest remoteRefusal with unresolved queues.producers vs queues.consumers", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr30-attest-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function loadTsConfig(name: string, configTs: string) {
    const sub = join(dir, name);
    await mkdir(sub, { recursive: true });
    await writeFile(join(sub, "cloudflare.config.ts"), configTs);
    const loaded = await loadProjectConfig(sub, SETTINGS);
    expect(loaded.config).not.toBeNull();
    return loaded.config!;
  }

  function refusalFor(config: NonNullable<Model["config"]>, argv: readonly string[] = [], allow: ReadonlySet<string> = new Set()) {
    return remoteRefusal({ config } as unknown as Model, argv, allow, OBL);
  }

  it("refuses attest when a Queue producer destination queue is dynamic even if binding name was allowed", async () => {
    const config = await loadTsConfig(
      "dynamic-producer-queue",
      [
        'const queueInfo = { queue: process.env.QUEUE_NAME ?? "jobs" };',
        "export default {",
        '  name: "app",',
        "  queues: {",
        '    producers: [{ ...queueInfo, binding: "JOBS" }],',
        "  },",
        "};",
      ].join("\n"),
    );
    expect(config.environments[0]!.bindings).toContainEqual({ type: "queue_producer", name: "JOBS", queue: "" });
    expect(config.environments[0]!.unresolved).toEqual([{ key: "queues.producers", reason: expect.any(String) }]);

    const noAllow = refusalFor(config, [], new Set());
    expect(noAllow?.infos).toEqual([
      expect.objectContaining({
        code: "E_REMOTE_BINDING",
        path: "cloudflare.config.ts#queues.producers",
        got: "config_unresolved",
        fix: expect.objectContaining({ why: { template: "attest_config_dynamic", params: { keys: "queues.producers" } } }),
      }),
    ]);

    // Even when `--allow-remote JOBS` is passed, the unresolved producer must be refused rather than silently reaching an unknown destination queue.
    const withAllow = refusalFor(config, ["--remote"], new Set(["JOBS"]));
    expect(withAllow?.infos).toEqual([
      expect.objectContaining({
        code: "E_REMOTE_BINDING",
        path: "cloudflare.config.ts#queues.producers",
        got: "config_unresolved",
      }),
    ]);
  });

  it("refuses attest when a Queue producer entry contains a spread or non-literal producers array", async () => {
    const spreadEntry = await loadTsConfig(
      "spread-producer-entry",
      [
        'const base = { queue: "jobs" };',
        "export default {",
        '  name: "app",',
        "  queues: {",
        '    producers: [{ ...base, binding: "JOBS" }],',
        "  },",
        "};",
      ].join("\n"),
    );
    expect(refusalFor(spreadEntry, ["--remote"], new Set(["JOBS"]))?.infos).toEqual([
      expect.objectContaining({
        code: "E_REMOTE_BINDING",
        path: "cloudflare.config.ts#queues.producers",
        got: "config_unresolved",
      }),
    ]);

    const spreadArray = await loadTsConfig(
      "spread-producers-array",
      [
        "const baseProducers = [];",
        "export default {",
        '  name: "app",',
        "  queues: {",
        "    producers: [...baseProducers],",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(refusalFor(spreadArray)?.infos).toEqual([
      expect.objectContaining({
        code: "E_REMOTE_BINDING",
        path: "cloudflare.config.ts#queues",
        got: "config_unresolved",
      }),
    ]);

    const nonLiteralProducers = await loadTsConfig(
      "non-literal-producers",
      [
        "const myProducers = [];",
        "export default {",
        '  name: "app",',
        "  queues: {",
        "    producers: myProducers,",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(refusalFor(nonLiteralProducers)?.infos).toEqual([
      expect.objectContaining({
        code: "E_REMOTE_BINDING",
        got: "config_unresolved",
      }),
    ]);
  });

  it("refuses attest on named environment unresolved queues.producers and on non-literal queues.consumers that clears queues", async () => {
    const namedEnv = await loadTsConfig(
      "named-env-dynamic-producer",
      [
        'const q = { queue: "staging-jobs" };',
        "export default {",
        '  name: "app",',
        "  env: {",
        "    staging: {",
        '      queues: { producers: [{ ...q, binding: "JOBS" }] },',
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(refusalFor(namedEnv)?.infos).toEqual([
      expect.objectContaining({
        code: "E_REMOTE_BINDING",
        path: "cloudflare.config.ts#env.staging.queues.producers",
        got: "config_unresolved",
        fix: expect.objectContaining({ why: { template: "attest_config_dynamic", params: { keys: "queues.producers" } } }),
      }),
    ]);

    // Non-literal `consumers: myConsumers` clears the enclosing `queues` object (including any sibling producers).
    const clearedQueues = await loadTsConfig(
      "non-literal-consumers-clears-queues",
      [
        "const myConsumers = [];",
        "export default {",
        '  name: "app",',
        "  queues: {",
        '    producers: [{ binding: "JOBS", queue: "jobs" }],',
        "    consumers: myConsumers,",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(refusalFor(clearedQueues)?.infos).toEqual([
      expect.objectContaining({
        code: "E_REMOTE_BINDING",
        path: "cloudflare.config.ts#queues",
        got: "config_unresolved",
      }),
    ]);
    const spreadConsumersClearedQueues = await loadTsConfig(
      "spread-consumers-array-clears-queues",
      [
        "const extraConsumers = [];",
        "export default {",
        '  name: "app",',
        "  queues: {",
        '    producers: [{ binding: "JOBS", queue: "jobs" }],',
        "    consumers: [...extraConsumers],",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(refusalFor(spreadConsumersClearedQueues)?.infos).toEqual([
      expect.objectContaining({
        code: "E_REMOTE_BINDING",
        path: "cloudflare.config.ts#queues",
        got: "config_unresolved",
      }),
    ]);
  });

  it("positive controls: keeps consumer/producer split intact and allows attest when producers are literal", async () => {
    const dynamicConsumersOnly = await loadTsConfig(
      "dynamic-consumers-literal-producers",
      [
        "const retries = 5;",
        "export default {",
        '  name: "app",',
        "  queues: {",
        "    producers: [],",
        '    consumers: [{ queue: "jobs", max_retries: retries }],',
        "  },",
        "};",
      ].join("\n"),
    );
    expect(refusalFor(dynamicConsumersOnly)).toBeNull();

    const spreadConsumerEntryOnly = await loadTsConfig(
      "spread-consumer-entry-literal-producers",
      [
        "const baseConsumer = { max_retries: 5 };",
        "export default {",
        '  name: "app",',
        "  queues: {",
        "    producers: [],",
        '    consumers: [{ ...baseConsumer, queue: "jobs" }],',
        "  },",
        "};",
      ].join("\n"),
    );
    expect(refusalFor(spreadConsumerEntryOnly)).toBeNull();

    const keptProducersAfterSpread = await loadTsConfig(
      "kept-producers-after-spread",
      [
        "const base = {};",
        "export default {",
        '  name: "app",',
        "  queues: {",
        "    ...base,",
        '    producers: [{ binding: "JOBS", queue: "jobs" }],',
        "  },",
        "};",
      ].join("\n"),
    );
    expect(refusalFor(keptProducersAfterSpread)).toBeNull();
    // With `--remote`, JOBS itself is still checked normally rather than blocked as unresolved.
    expect(refusalFor(keptProducersAfterSpread, ["--remote"], new Set(["JOBS"]))).toBeNull();
  });
});
