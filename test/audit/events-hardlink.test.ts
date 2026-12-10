import { link, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { sandbox, seedDecision } from "../protocol/helpers-15b.ts";

vi.setConfig({ testTimeout: 60_000 });

// Audit: paths.ts appendFileSafe (ledger events.jsonl) opens with O_NOFOLLOW and checks isFile(), but never nlink, unlike
// openReadableFile. A hard link planted at .flareplan/ledger/events.jsonl therefore makes every ledger write append to
// a file outside the repository's .flareplan/ and the private home (SECURITY.md: an out-of-bounds write).
it("a ledger write never appends through a hard link to a file outside the state root", async () => {
  const s = await sandbox();
  try {
    const outside = join(dirname(s.repo), "outside-profile.sh");
    const original = "# a file outside the repository, e.g. a shell profile\n";
    await writeFile(outside, original);
    const root = await s.root();
    await mkdir(root.ledger, { recursive: true });
    await link(outside, join(root.ledger, "events.jsonl"));

    const refused = await seedDecision(s).then(() => null, (e: unknown) => e);
    expect(refused).toMatchObject({ code: "E_NOT_ALLOWED" });

    expect(await readFile(outside, "utf8")).toBe(original);
    // The events file is checked before the record is written, so the refused write leaves no record behind either.
    expect(await readdir(join(root.ledger, "decisions")).catch(() => [])).toEqual([]);
  } finally {
    await s.cleanup();
  }
});
