import { DISPLAY_LIMIT, readPublicationWindows, SCAN_LIMIT } from "../collect/sources/publications.ts";
import { makeAction } from "../core/actions.ts";
import { FlareplanError } from "../core/errors.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { CommandContext, Flags } from "./context.ts";

export const publicationFlags = { updates: "boolean", grep: "string" } as const;

export function publicationQuery(flags: Flags): string | undefined {
  if (typeof flags.grep !== "string") return flags.updates ? "" : undefined;
  const term = flags.grep.trim();
  if (term.length === 0 || term.length > 100) throw new FlareplanError("E_VALIDATION", { path: "argv.--grep", expected: "a search term of 1 to 100 characters", got: "invalid_length" });
  return term;
}

/** Publications are research leads. Only references and counts enter results, and only source enums enter Actions. */
export async function publicationResults(ctx: Pick<CommandContext, "now" | "fetcher">, term: string | undefined, retry: string[], prefix = "updates") {
  const actions: Action[] = [];
  const untrusted: Untrusted[] = [];
  if (term === undefined) return { fields: {}, actions, untrusted, summary: "" };
  const windows = await readPublicationWindows(ctx.fetcher, term);
  const sources = windows.map(({ items, ...window }) => {
    if (window.status !== "ok") actions.push(makeAction(retry.join("/") + "/updates/" + window.source, {
      kind: "fetch_source", actor: "agent", template: "updates.source-unread", params: { source: window.source, reason: window.reason! },
      argv: [...retry, "--updates"], doneWhen: "the named source can be read within the fetch limits after access is restored or the reader is updated for the current official publication window",
    }));
    const references = items.map((item, i) => {
      const ref = `${prefix}.${window.source}[${i}]`;
      for (const field of ["title", "url", "excerpt", "date"] as const) {
        const text = item[field];
        if (text) untrusted.push({ source: ref + "." + field, provenance: "documented", text });
      }
      return { id: item.id, ref };
    });
    return { ...window, items: references };
  });
  return {
    fields: { updates: { scope: "recent_publications", checked_at: ctx.now, scan_limit: SCAN_LIMIT, display_limit: DISPLAY_LIMIT, sources } },
    actions, untrusted,
    summary: " Recent publications from " + sources.map((s) => s.source + " (" + s.status + ", " + s.items.length + " shown)").join(", ") + ".",
  };
}
