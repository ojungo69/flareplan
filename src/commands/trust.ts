import { mkdir } from "node:fs/promises";
import { type Digest, digestText } from "../core/canonical.ts";
import { FlareplanError } from "../core/errors.ts";
import { flareplanHome, readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import { loadUserConfig } from "../core/registry.ts";
import { UserConfig } from "../core/schema/user.ts";
import { requireTty } from "../protocol/human.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const MAX_SETTINGS_BYTES = 256 * 1024;

async function settingsDigest(root: StateRoot): Promise<Digest> {
  return digestText(await readFileCapped(await safePath(root.root, "flareplan.yaml"), MAX_SETTINGS_BYTES));
}

/** Records the repository and the digest of its flareplan.yaml in config.json trusted[], replacing an older entry. */
export async function trustRepo(root: StateRoot): Promise<{ repo: string; settings_digest: Digest }> {
  const entry = { repo: root.repo, settings_digest: await settingsDigest(root) };
  // A malformed config.json stops here rather than being overwritten; its runners are kept.
  const config = (await loadUserConfig()) ?? { version: 1 as const, runners: {}, trusted: [] };
  const updated = UserConfig.parse({ ...config, trusted: [...config.trusted.filter((t) => t.repo !== root.repo), entry] });
  const home = flareplanHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFileAtomic(await safePath(home, "config.json"), `${JSON.stringify(updated, null, 2)}\n`, 0o600);
  return entry;
}

/** For hooks (spec §13.6): trusted only while flareplan.yaml still has the digest recorded by `trust`, like direnv. */
export async function isTrusted(root: StateRoot): Promise<boolean> {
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
