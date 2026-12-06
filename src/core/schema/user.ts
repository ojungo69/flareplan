import * as z from "zod";
import { Digest, Key } from "./common.ts";

// Files under $FLAREPLAN_HOME, written only through paths.ts.

/** registry.json: projects and account labels with their matching hashes. */
export const Registry = z.object({
  version: z.literal(1),
  projects: z.array(z.object({ repo: z.string(), project: Key, account_label: z.string() })),
  accounts: z.array(z.object({ label: z.string(), hash: Digest })),
});
export type Registry = z.infer<typeof Registry>;

/** config.json: the test-runner allowlist for attest and the trusted repositories. */
export const UserConfig = z.object({
  version: z.literal(1),
  runners: z.record(z.string(), z.array(z.string())),
  trusted: z.array(z.object({ repo: z.string(), settings_digest: Digest })),
});
export type UserConfig = z.infer<typeof UserConfig>;
