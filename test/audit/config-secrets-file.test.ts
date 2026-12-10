import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadProjectConfig } from "../../src/collect/config/load.ts";
import { digestText } from "../../src/core/canonical.ts";
import { run, sandbox } from "../protocol/helpers-15b.ts";

vi.setConfig({ testTimeout: 60_000 });

// Audit: walk.ts and paths.ts isSecretsFile treat every `.dev.vars*` and `.env*` name as a secrets file that is never
// opened (spec §8.1), but config/load.ts reads the file flareplan.yaml's `config:` names with no such check (RelPath
// only refuses "/" and ".."). `config: .dev.vars.json` makes FlarePlan open and parse the secrets file as the Wrangler
// config, record its digest and print its key names.
const SECRET = JSON.stringify({ name: "booking-api", main: "src/index.ts", STRIPE_SECRET_KEY: "FLAREPLAN_AUDIT_CANARY_CONFIG" });

// `.env\\prod.jsonc` is one file name on POSIX: a check that reads the backslash as a separator must not miss it.
describe.each([".dev.vars.json", ".env.jsonc", ".env\\prod.jsonc"])("audit: flareplan.yaml config: %s", (name) => {
  it("loadProjectConfig never opens a secrets file named by config:", async () => {
    const s = await sandbox("booking-kv");
    try {
      await writeFile(join(s.repo, name), SECRET);
      const loaded = await loadProjectConfig(s.repo, { project: "booking-app", config: name });
      expect(loaded.file).toBeNull();
    } finally {
      await s.cleanup();
    }
  });

  it("inspect --json prints neither the digest nor the key names of the secrets file", async () => {
    const s = await sandbox("booking-kv");
    try {
      await writeFile(join(s.repo, name), SECRET);
      const settings = join(s.repo, ".flareplan/flareplan.yaml");
      await writeFile(settings, (await readFile(settings, "utf8")).replace("config: wrangler.jsonc", `config: ${name}`));
      const { raw } = await run(s, ["inspect"]);
      expect.soft(raw).not.toContain(digestText(SECRET));
      expect.soft(raw).not.toContain("STRIPE_SECRET_KEY");
      // The value itself is not printed (normalize.ts keeps no unknown values); this one holds today.
      expect(raw).not.toContain("FLAREPLAN_AUDIT_CANARY_CONFIG");
    } finally {
      await s.cleanup();
    }
  });
});
