import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot } from "../../src/collect/code/snapshot.ts";
import { digestText } from "../../src/core/canonical.ts";
import { run, sandbox } from "../protocol/helpers-15b.ts";

vi.setConfig({ testTimeout: 60_000 });

// Audit: walk.ts readInside guards secrets files with `name.toLowerCase()` only, while paths.ts isSecretsFile also applies
// NFKC. U+017F LATIN SMALL LETTER LONG S is not lower-cased to "s", but NFKC maps it to "s", and a case-insensitive
// APFS volume (the macOS default) opens ".dev.varſ" as ".dev.vars". A config `main` of that name reads the real
// secrets file, parses it as a module and records (and prints) its digest.
const LONG_S_MAIN = ".dev.varſ";
const SECRET = "API_KEY=FLAREPLAN_AUDIT_CANARY_LONG_S\n";

/** The real .dev.vars; on a case-sensitive volume the long-s name is created too, so the name check is what is tested. */
async function plantSecrets(repo: string): Promise<void> {
  await writeFile(join(repo, ".dev.vars"), SECRET);
  if (!existsSync(join(repo, LONG_S_MAIN))) await writeFile(join(repo, LONG_S_MAIN), SECRET);
}

describe("audit: a config main spelled with U+017F reaches .dev.vars", () => {
  it("buildCodeSnapshot never reads the secrets file named through a long s", async () => {
    const s = await sandbox("booking-kv");
    try {
      await plantSecrets(s.repo);
      await writeFile(join(s.repo, "wrangler.jsonc"), JSON.stringify({ name: "booking-api", main: LONG_S_MAIN, compatibility_date: "2026-11-01" }));
      const snap = await buildCodeSnapshot(s.repo, { project: "booking-app", config: "wrangler.jsonc" }, "2026-12-06T12:00:00.000Z");
      // The digest of the secrets file's bytes is in the snapshot only if FlarePlan opened and read it.
      expect(snap.files.map((f) => f.digest)).not.toContain(digestText(SECRET));
    } finally {
      await s.cleanup();
    }
  });

  it("inspect --json never prints the digest of .dev.vars", async () => {
    const s = await sandbox("booking-kv");
    try {
      await plantSecrets(s.repo);
      await writeFile(join(s.repo, "wrangler.jsonc"), JSON.stringify({ name: "booking-api", main: LONG_S_MAIN, compatibility_date: "2026-11-01" }));
      const out = await run(s, ["inspect"]);
      expect(out.raw).not.toContain(digestText(SECRET));
    } finally {
      await s.cleanup();
    }
  });
});
