import { FlareplanError } from "../../core/errors.ts";
import type { CodeFact } from "../../core/schema/code.ts";

// Owner: plan Task 8. These signatures are the P2 contract; Task 7 calls runConfigParser to read
// cloudflare.config.ts. Until Task 8 lands, both throw and callers record the file as not examined.

export interface ParsedFile {
  path: string;
  ok: boolean;
  reason?: "parser_crash" | "too_deep" | "timeout";
  imports: string[];
  facts: CodeFact[];
  envMembers?: string[];
}

/** Parses sources in a child process with a minimal env (plan Task 8). */
export async function runParser(
  _files: { path: string; text: string; lang: "ts" | "js" | "tsx" | "dts" }[],
  _opts: { timeoutMs: number },
): Promise<ParsedFile[]> {
  throw new FlareplanError("E_INTERNAL", { expected: "the oxc parser child (plan Task 8)" });
}

export interface ParsedConfig {
  ok: boolean;
  reason?: "parser_crash" | "too_deep" | "timeout" | "no_default_export";
  /** The static value of `export default <object>` or `export default f(<object>)`; non-literal parts are left out. */
  value: unknown;
  /** Object paths (dot/bracket form, e.g. `kv_namespaces[0].id`) whose value is not a literal: spread, identifier, call, template with substitutions. */
  dynamic: { path: string; line: number | null }[];
  /** 1-based line of each literal value, keyed by the same path form. */
  lines: Record<string, number>;
}

/** Reads cloudflare.config.ts without running it: the parser child extracts only literal values (spec §8.1). */
export async function runConfigParser(_file: { path: string; text: string }, _opts: { timeoutMs: number }): Promise<ParsedConfig> {
  throw new FlareplanError("E_INTERNAL", { expected: "the oxc parser child (plan Task 8)" });
}
