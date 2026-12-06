import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { makeAction } from "../../core/actions.ts";
import { FlareplanError } from "../../core/errors.ts";
import { readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../../core/paths.ts";
import { loadRegistry } from "../../core/registry.ts";
import { AccountSnapshot } from "../../core/schema/account.ts";
import { accountDigest } from "./inventory.ts";

// The private state directory holds the latest account snapshot only (spec §6.1): it is per user and per repo,
// outside the repository, and an older snapshot's contents are not needed once a new one is taken.
const FILE = "snapshots/account.json";
const MAX_BYTES = 16 * 1024 * 1024;

export class AccountRegistryUnreadableError extends FlareplanError {
  readonly repair = this.info.fix!;

  constructor() {
    super("E_VALIDATION", {
      path: "registry.json",
      expected: "a readable registry to check the saved snapshot's account label",
      got: "registry_unreadable",
      fix: makeAction("account-snapshot:repair-registry", {
        kind: "resolve_conflict",
        actor: "user",
        blocking: ["account"],
        template: "account_registry_unreadable",
        argv: [],
        options: ["Restore registry.json in FLAREPLAN_HOME from a known-good copy, or repair it so it is a readable regular file with valid registry JSON. Then rerun the original command."],
        doneWhen: "registry.json can be read and the snapshot can be checked against its account mapping",
      }),
    });
  }
}

const bad = (got: "bad_schema" | "bad_digest") =>
  new FlareplanError("E_VALIDATION", {
    path: FILE,
    expected: "an account snapshot whose digest matches its content (accountDigest)",
    got,
    fix: makeAction("account-snapshot:retake", {
      kind: "refresh_snapshot",
      actor: "agent",
      template: "account_snapshot_unreadable",
      argv: ["inspect", "--account"],
      doneWhen: "the private account snapshot parses and matches its digest",
    }),
  });

/** The schema and digest checks run on save and on load alike, so a snapshot that saves also loads. */
function verified(value: unknown): AccountSnapshot {
  const parsed = AccountSnapshot.safeParse(value);
  if (!parsed.success) throw bad("bad_schema");
  const { id: _id, digest: d, ...body } = parsed.data;
  if (accountDigest(body) !== d) throw bad("bad_digest");
  return parsed.data;
}

export async function saveAccountSnapshot(root: StateRoot, snapshot: AccountSnapshot): Promise<void> {
  const text = JSON.stringify(verified(snapshot));
  const path = await safePath(root.privateDir, FILE);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, text, 0o600);
}

/** Removes the latest snapshot, so a run that cannot confirm the account leaves none for `check` to read. */
export async function clearAccountSnapshot(root: StateRoot): Promise<void> {
  await rm(await safePath(root.privateDir, FILE), { force: true });
}

/**
 * null before the first `inspect --account`, and once registry.json maps the snapshot's label to another account:
 * its labels serve every repository on this machine, so another one may have re-pointed it, and the snapshot no
 * longer shows the account the label names (the next `inspect --account` takes one that does). A file that fails its
 * schema or digest is an error, never trusted.
 */
export async function loadLatestAccountSnapshot(root: StateRoot): Promise<AccountSnapshot | null> {
  let text: string;
  try {
    text = await readFileCapped(await safePath(root.privateDir, FILE), MAX_BYTES);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return null;
    throw e;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw bad("bad_schema");
  }
  const snapshot = verified(value);
  const { label, hash } = snapshot.account;
  const registry = await loadRegistry().catch(() => {
    // The digest establishes the snapshot's contents, but cannot establish what its label names now.
    throw new AccountRegistryUnreadableError();
  });
  const repointed = registry.accounts.some((a) => a.label === label && a.hash !== hash);
  return repointed ? null : snapshot;
}
