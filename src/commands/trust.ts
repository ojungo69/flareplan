import { mkdir } from "node:fs/promises";
import { type Digest, digestText } from "../core/canonical.ts";
import { FlareplanError } from "../core/errors.ts";
import { acquireLock } from "../core/lock.ts";
import { flareplanHome, readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import { loadUserConfig } from "../core/registry.ts";
import { UserConfig } from "../core/schema/user.ts";
import { requireTty } from "../protocol/human.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const MAX_SETTINGS_BYTES = 256 * 1024;
/** registry.ts reads config.json with the same cap. */
const MAX_CONFIG_BYTES = 1024 * 1024;

async function settingsDigest(root: Pick<StateRoot, "root">): Promise<Digest> {
  return digestText(await readFileCapped(await safePath(root.root, "flareplan.yaml"), MAX_SETTINGS_BYTES, { retryTransientHardLink: true }));
}

/** Records the repository and the digest of its flareplan.yaml in config.json trusted[], replacing an older entry. */
export async function trustRepo(root: StateRoot): Promise<{ repo: string; settings_digest: Digest }> {
  const entry = { repo: root.repo, settings_digest: await settingsDigest(root) };
  const home = flareplanHome();
  const path = await safePath(home, "config.json");
  await mkdir(home, { recursive: true, mode: 0o700 });
  // Read, change and write under one lock, like updateRegistry: two repositories trusted at once must not drop each other's entry.
  const release = await acquireLock(await safePath(home, "config.lock"), 10_000, "config.lock");
  try {
    // A malformed config.json stops here rather than being overwritten. The schema drops keys it does not know, so
    // they are taken from the file itself: the runners and anything else a person put there are kept.
    const config = await loadUserConfig();
    const raw: object = config ? JSON.parse(await readFileCapped(path, MAX_CONFIG_BYTES)) : {};
    const base = config ?? { version: 1 as const, runners: {}, trusted: [] };
    const updated = { ...raw, ...UserConfig.parse({ ...base, trusted: [...base.trusted.filter((t) => t.repo !== root.repo), entry] }) };
    await writeFileAtomic(path, `${JSON.stringify(updated, null, 2)}\n`, 0o600);
  } finally {
    await release();
  }
  return entry;
}

/**
 * For hooks (spec §13.6): trusted only while flareplan.yaml still has the digest recorded by `trust`, like direnv.
 * Takes only the paths, so a hook can ask before resolveStateRoot creates anything for an untrusted repository.
 */
export async function isTrusted(root: Pick<StateRoot, "repo" | "root">): Promise<boolean> {
  const entry = (await loadUserConfig())?.trusted.find((t) => t.repo === root.repo);
  if (!entry) return false;
  try {
    return entry.settings_digest === (await settingsDigest(root));
  } catch (e) {
    if (e instanceof FlareplanError) return false;
    throw e;
  }
}

/** flareplan trust: a person lets hooks run in this repository. Human only: refuses without a terminal. */
export const trust: Command = (argv, ctx) =>
  runCommand(ctx, "trust", argv, {}, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "flareplan trust", got: positionals.join(" ") });
    requireTty("trust");
    const entry = await trustRepo(await stateRootFor(flags, ctx));
    return {
      parts: {
        results: [{ trusted: { settings_digest: entry.settings_digest } }],
        actions: [],
        errors: [],
        summary: "this repository is trusted until its flareplan.yaml changes; run flareplan trust again after a change",
      },
    };
  });
