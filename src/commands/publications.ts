import { DISPLAY_LIMIT, type PublicationOptions, readPublicationWindows, SCAN_LIMIT } from "../collect/sources/publications.ts";
import { makeAction } from "../core/actions.ts";
import { FlareplanError } from "../core/errors.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import { type CommandContext, type Flags, unsignedFlag } from "./context.ts";

export const publicationFlags = { updates: "boolean", archive: "boolean", "archive-page": "string", "publication-offset": "string" } as const;

export function publicationOptions(flags: Flags): PublicationOptions {
  const archive = flags.archive === true;
  const archivePage = unsignedFlag(flags, "archive-page");
  const publicationOffset = unsignedFlag(flags, "publication-offset");
  if (archivePage !== undefined && (!archive || archivePage < 1)) throw new FlareplanError("E_VALIDATION", { path: "--archive-page", expected: "a positive page number with --archive" });
  if (publicationOffset !== undefined && !archive && !flags.updates && flags.grep === undefined) throw new FlareplanError("E_VALIDATION", { path: "--publication-offset", expected: "an offset for a requested publication search" });
  return { archive, archivePage, publicationOffset };
}

export function publicationQuery(flags: Flags): string | undefined {
  if (typeof flags.grep !== "string") return flags.updates || flags.archive ? "" : undefined;
  const term = flags.grep.trim();
  if (term.length === 0 || term.length > 100) throw new FlareplanError("E_VALIDATION", { path: "argv.--grep", expected: "a search term of 1 to 100 characters", got: "invalid_length" });
  return term;
}

/** Publications are research leads. Only references and counts enter results, and only source enums enter Actions. */
export async function publicationResults(ctx: Pick<CommandContext, "now" | "fetcher">, term: string | undefined, retry: string[],
  options: PublicationOptions & { prefix?: string } = {}, visit?: Parameters<typeof readPublicationWindows>[3]) {
  const actions: Action[] = [];
  const untrusted: Untrusted[] = [];
  if (term === undefined) return { fields: {}, actions, untrusted, summary: "" };
  const windows = await readPublicationWindows(ctx.fetcher, term, options, visit);
  const prefix = options.prefix ?? "updates";
  const retryFlags = [options.archive ? "--archive" : "--updates"];
  if (options.archivePage !== undefined) retryFlags.push("--archive-page", String(options.archivePage));
  if (options.publicationOffset !== undefined) retryFlags.push("--publication-offset", String(options.publicationOffset));
  if (term && !retry.includes("--query")) retryFlags.push("--grep", "<same local search term>");
  const sources = windows.map(({ items, ...window }) => {
    if (window.status !== "ok") actions.push(makeAction(retry.join("/") + "/updates/" + window.source, {
      kind: "fetch_source", actor: "agent", template: "updates.source-unread", params: { source: window.source, reason: window.reason! },
      argv: [...retry, ...retryFlags], doneWhen: "the original local search reports the named source as ok after access is restored or the reader is updated for the official publication window",
    }));
    const references = items.map((item, i) => {
      const ref = `${prefix}.${window.source}[${i}]`;
      for (const field of ["title", "url", "excerpt", "date"] as const) {
        const text = item[field];
        if (text) untrusted.push({ source: ref + "." + field, provenance: "documented", text });
      }
      return { id: item.id, stable_id: item.stable_id, ref, matched_in: item.matched_in };
    });
    return { ...window, fetched_at: window.pages_read ? ctx.now : null, items: references };
  });
  return {
    fields: { updates: { scope: "recent_publications", mode: options.archive ? "archive" : "recent", checked_at: ctx.now, scan_limit: SCAN_LIMIT,
      primary_scan_limit: SCAN_LIMIT, display_limit: DISPLAY_LIMIT, offset: options.publicationOffset ?? 0, sources } },
    actions, untrusted,
    summary: " Official publication windows from " + sources.map((s) => s.source + " (" + s.status + ", " + s.items.length + " shown)").join(", ") + ".",
  };
}
