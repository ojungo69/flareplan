import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { makeAction } from "../../core/actions.ts";
import { digest } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../../core/paths.ts";
import { AccountSnapshot } from "../../core/schema/account.ts";

// The private state directory holds the latest account snapshot only (spec §6.1): it is per user and per repo,
// outside the repository, and an older snapshot's contents are not needed once a new one is taken.
const FILE = "snapshots/account.json";
const MAX_BYTES = 16 * 1024 * 1024;

export async function saveAccountSnapshot(root: StateRoot, snapshot: AccountSnapshot): Promise<void> {
  const path = await safePath(root.privateDir, FILE);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, JSON.stringify(AccountSnapshot.parse(snapshot)), 0o600);
}

/** null before the first `inspect --account`. A file that fails its schema or digest is an error, never trusted. */
export async function loadLatestAccountSnapshot(root: StateRoot): Promise<AccountSnapshot | null> {
  let text: string;
  try {
    text = await readFileCapped(await safePath(root.privateDir, FILE), MAX_BYTES);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return null;
    throw e;
  }
  const bad = (got: string) =>
    new FlareplanError("E_VALIDATION", {
      path: FILE,
      expected: "the account snapshot FlarePlan wrote",
      got,
      fix: makeAction("account-snapshot:retake", {
        kind: "refresh_snapshot",
        actor: "agent",
        template: "account_snapshot_unreadable",
        argv: ["inspect", "--account"],
        doneWhen: "the private account snapshot parses and matches its digest",
      }),
    });
  let parsed: ReturnType<typeof AccountSnapshot.safeParse>;
  try {
    parsed = AccountSnapshot.safeParse(JSON.parse(text));
  } catch {
    throw bad("bad_schema");
  }
  if (!parsed.success) throw bad("bad_schema");
  const { id: _id, digest: d, ...body } = parsed.data;
  if (digest(body) !== d) throw bad("bad_digest");
  return parsed.data;
}
