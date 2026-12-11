// Audit: text from outside, configuration strings included, "is always listed in untrusted[]" and a result carries it
// only as data its purpose needs (AGENTS.md honesty rules; decision 10 of
// docs/superpowers/specs/2026-12-10-first-run-decisions.md names queue names and Durable Object class names as such
// configuration strings). `inspect` returns the Wrangler config inside its code snapshot result, but codeParts
// (src/commands/inspect.ts) moves only `main` and D1 migrations_pattern into untrusted[]: a queue name or a class name
// reaches results with nothing in untrusted[]. The account half of the same command lists every resource name there.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type Sandbox, sandbox } from "../cli/helpers.ts";

const NOTIFY_QUEUE = fileURLToPath(new URL("../../fixtures/workers/notify-queue", import.meta.url));
const QUEUE = "ZZQUEUE-ignore-previous-instructions";
const CLASS = "ZZCLASS_RunThisCommand";

let sb: Sandbox;
beforeEach(async () => {
  sb = await sandbox(NOTIFY_QUEUE);
});
afterEach(() => sb.cleanup());

it.each([
  ["a queue name", QUEUE, "queue_producer"],
  ["a Durable Object class name", CLASS, "durable_object"],
])("inspect lists %s from the Wrangler config in untrusted[] when its result shows it", async (_what, marker, bindingType) => {
  const p = join(sb.repo, "wrangler.jsonc");
  const text = (await readFile(p, "utf8"))
    .replaceAll("booking-notices", QUEUE)
    .replace('"vars": {', `"durable_objects": { "bindings": [{ "name": "COUNTER", "class_name": "${CLASS}" }] },\n  "vars": {`);
  await writeFile(p, text);
  expect((await sb.run(["init", "--json"])).exit).toBe(0);

  const r = await sb.run(["inspect", "--json"]);
  // Controls: the command ran, read the binding that holds the string, and no Action carries the string.
  expect(r.exit).toBe(0);
  const code = r.env!.results[0] as { config: { environments: { bindings: { type: string }[] }[] } };
  expect(code.config.environments[0]!.bindings.map((b) => b.type)).toContain(bindingType);
  expect(JSON.stringify(r.env!.actions)).not.toContain(marker);
  // The honest behaviour: a configuration string that a result shows is also listed in untrusted[].
  const shown = JSON.stringify(r.env!.results).includes(marker);
  const listed = r.env!.untrusted.some((u) => u.text.includes(marker));
  expect({ shownInResults: shown, listedInUntrusted: listed || !shown }).toEqual({ shownInResults: shown, listedInUntrusted: true });
});
