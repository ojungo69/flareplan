import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as jsoncParse } from "jsonc-parser";
import { describe, expect, it, vi } from "vitest";
import { type ExecCall, fakeRunner, run, sandbox, seedDecision, writeUserConfig } from "../protocol/helpers-15b.ts";

vi.setConfig({ testTimeout: 60_000 });

// Audit: config/read.ts readJsonc builds the value with jsonc-parser's getNodeValue(parseTree()), which keeps a
// `__proto__` key as an own property of a null-prototype object. jsonc-parser's own parse() assigns it, so the key
// sets the binding object's prototype and `binding.remote` reads true. normalize.ts asks Object.hasOwn(b, "remote")
// and records `remote: false`, a definite "local", so attest's --allow-remote gate never sees the binding as remote.
// Not verified here (no Wrangler source or run): that Wrangler reads wrangler.jsonc with parse() and keeps an
// inherited `remote` when it builds its bindings. Reading `__proto__` as unresolved would make this test pass.
const config = (binding: Record<string, unknown>) =>
  JSON.stringify({
    name: "booking-api",
    main: "src/index.ts",
    compatibility_date: "2026-11-01",
    d1_databases: [{ binding: "DB", database_name: "bookings", database_id: "00000000-0000-4000-8000-0000000000d1", ...binding }],
  });
// JSON.stringify would drop a "__proto__" set through an object literal, so the key is written into the text.
const PROTO_REMOTE = config({}).replace('"database_id"', '"__proto__": { "remote": true }, "database_id"');

describe("audit: a D1 binding made remote through __proto__", () => {
  it("is remote as jsonc-parser's parse() (Wrangler's reader) reads the same text", () => {
    const binding = (jsoncParse(PROTO_REMOTE) as { d1_databases: { remote?: unknown }[] }).d1_databases[0]!;
    expect(binding.remote).toBe(true);
  });

  async function attestWith(text: string) {
    const s = await sandbox("booking-d1");
    try {
      await writeUserConfig(s);
      const { obligation } = await seedDecision(s);
      await writeFile(join(s.repo, "wrangler.jsonc"), text);
      const calls: ExecCall[] = [];
      const res = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls));
      return { codes: res.env.errors.map((e) => e.code), calls };
    } finally {
      await s.cleanup();
    }
  }

  it("control: an own `remote: true` is refused without --allow-remote", async () => {
    const { codes, calls } = await attestWith(config({ remote: true }));
    expect(codes).toContain("E_REMOTE_BINDING");
    expect(calls).toHaveLength(0);
  });

  it("attest refuses the run when `remote: true` comes through __proto__", async () => {
    const { codes, calls } = await attestWith(PROTO_REMOTE);
    expect(calls).toHaveLength(0);
    expect(codes).toContain("E_REMOTE_BINDING");
  });
});
