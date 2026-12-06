import { makeAction } from "../core/actions.ts";
import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { ALL_RULES } from "../rules/index.ts";
import { FlareplanError } from "../core/errors.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import { computeImpacts, notifyingImpacts } from "../changes/impact.ts";
import { DIRECTORY_URL, type DirectoryEntry, parseDirectory } from "../discover/directory.ts";
import { unclassifiedProducts } from "../discover/discover.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";
import { VERDICTS } from "./change.ts";

type DirectoryState = { status: "ok" } | { status: "unavailable"; reason: "fetch_failed" | "http_status" | "no_entries" };

/** Reads the Docs directory. A failure is "unavailable", never "no new products". */
async function readDirectory(fetcher: Parameters<Command>[1]["fetcher"]): Promise<{ state: DirectoryState; entries: DirectoryEntry[] }> {
  let res;
  try {
    res = await fetcher(new URL(DIRECTORY_URL));
  } catch {
    return { state: { status: "unavailable", reason: "fetch_failed" }, entries: [] };
  }
  if (res.status !== 200) return { state: { status: "unavailable", reason: "http_status" }, entries: [] };
  const entries = parseDirectory(res.body);
  return entries.length === 0 ? { state: { status: "unavailable", reason: "no_entries" }, entries } : { state: { status: "ok" }, entries };
}

/**
 * flareplan changes (spec §12): records the impact of changed facts, requirements, code and catalog status on
 * decisions, and lists Directory products the catalog does not know. No semantic judgement; it runs unattended.
 */
export const changes: Command = (argv, ctx) =>
  runCommand(ctx, "changes", argv, {}, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ").slice(0, 80) });
    const root = await stateRootFor(flags, ctx);
    const model = await loadModel(root, { now: ctx.now });
    const created = await computeImpacts(root, model, ctx.now, await runChecks(model, ALL_RULES, fileCheckCache(root)));
    const { open, suppressionsInvalid } = await notifyingImpacts(root, model, ctx.now);
    const { state, entries } = await readDirectory(ctx.fetcher);
    const fresh = unclassifiedProducts(entries, model.catalog);

    const actions: Action[] = open.map((i) =>
      makeAction(i.id, {
        kind: "triage_change",
        actor: "agent",
        blocking: [i.id, i.decision],
        template: "changes.triage",
        params: { impact: i.id, decision: i.decision },
        argv: ["change", "triage", i.id, "--verdict", `<${VERDICTS.join("|")}>`],
        options: [...VERDICTS],
        doneWhen: "the impact is triaged",
      }),
    );
    if (suppressionsInvalid) {
      actions.push(makeAction("suppressions", { kind: "resolve_conflict", actor: "user", template: "changes.suppressions-invalid", argv: ["changes"], doneWhen: "suppressions.json is valid again, or removed" }));
    }
    if (state.status === "unavailable") {
      actions.push(makeAction("directory", { kind: "fetch_source", actor: "agent", template: "changes.directory-unavailable", params: { reason: state.reason }, argv: ["changes"], doneWhen: "directory.status is ok" }));
    }
    // Directory names are third-party text: they stay in the data and in untrusted[], never in an Action.
    const untrusted: Untrusted[] = fresh.map((p) => ({ source: `directory:${DIRECTORY_URL}`, provenance: "documented", text: p.name }));
    return {
      parts: {
        results: [...open, { directory: { ...state, basis: "catalog" }, unclassified_products: fresh.map((p) => p.slug) }],
        actions,
        errors: [],
        untrusted,
        summary: `new impacts ${created.length}, open ${open.length}, directory ${state.status}, unclassified ${fresh.length}, actions ${actions.length}. Note: the Directory diff is against the catalog, not a stored snapshot; suppressions.json is sealed by a digest in the private state dir; a hand-edited file is refused.`,
      },
    };
  });
