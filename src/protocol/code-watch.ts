import { matchesGlob } from "node:path";
import { type Digest, digest } from "../core/canonical.ts";
import type { Model } from "../core/schema/model.ts";

/** Only a whole path segment is a globstar. Every other star counts toward the backtracking limit. */
export function allowedCodeGlob(glob: string): boolean {
  return !/[{}]|[@!+*?]\(/.test(glob) && glob.split("/").filter((part) => part !== "**").join("/").split("*").length <= 4;
}

export function matchesCodeGlob(file: string, glob: string): boolean {
  return allowedCodeGlob(glob) && matchesGlob(file, glob);
}

/** A scan rooted at Wrangler's main can establish the digest of a named file it read, but not a matching set. */
export function entrypointLimitsWatch(m: Model, glob: string): boolean {
  return Boolean(m.config?.main) && (/[*?[\\]/.test(glob) || !m.code.files.some((f) => f.path === glob));
}

/** The digest of the matching scanned set, including an empty set. A partial inventory cannot establish that set. */
export function codeWatchDigest(m: Model, glob: string): Digest | null {
  if (!allowedCodeGlob(glob) || entrypointLimitsWatch(m, glob) || m.code.scope.not_examined.length > 0) return null;
  return digest(Object.fromEntries(m.code.files.filter((f) => matchesGlob(f.path, glob)).map((f) => [f.path, f.digest])));
}
