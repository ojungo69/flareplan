import { makeAction } from "../core/actions.ts";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import { ReqId } from "../core/schema/common.ts";
import { DIRECTORY_URL, type DirectoryEntry, parseDirectory } from "../discover/directory.ts";
import { discover as discoverCandidates } from "../discover/discover.ts";
import { capabilitiesSource } from "../protocol/requirements.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

type DirectoryState = { status: "ok" } | { status: "unavailable"; reason: "fetch_failed" | "http_status" | "no_entries" };

/** Reads the Docs directory. Any failure is reported as unavailable, never as "no unclassified products". */
async function readDirectory(fetcher: Parameters<Command>[1]["fetcher"]): Promise<{ state: DirectoryState; entries: DirectoryEntry[] }> {
  let res;
  try {
    res = await fetcher(new URL(DIRECTORY_URL));
  } catch {
    return { state: { status: "unavailable", reason: "fetch_failed" }, entries: [] };
  }
  if (res.status !== 200) return { state: { status: "unavailable", reason: "http_status" }, entries: [] };
  const entries = parseDirectory(res.body);
  // A page that lists nothing means the layout changed; it does not mean Cloudflare has no products.
  return entries.length === 0 ? { state: { status: "unavailable", reason: "no_entries" }, entries } : { state: { status: "ok" }, entries };
}

/** flareplan discover REQ-…: capabilities, candidates and the facts behind each capability (spec §10). */
export const discover: Command = (argv, ctx) =>
  runCommand(ctx, "discover", argv, {}, async ({ flags, positionals }) => {
    const [id, ...extra] = positionals;
    if (id === undefined || extra.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "one requirement ID, e.g. REQ-no-double-booking", got: String(positionals.length) });
    if (!ReqId.safeParse(id).success) throw new FlareplanError("E_BAD_ID", { path: "argv", expected: "REQ-<key>", got: id.slice(0, 80) });
    const root = await stateRootFor(flags, ctx);
    const model = await loadModel(root, { now: ctx.now });
    const req = model.requirements.find((r) => r.id === id);
    if (!req) {
      const ids = model.requirements.map((r) => r.id);
      throw new FlareplanError("E_NOT_FOUND", { path: id, expected: "an existing requirement ID", allowed: ids, did_you_mean: didYouMean(id, ids) });
    }

    const { state, entries } = await readDirectory(ctx.fetcher);
    // A list start drafted is still the lexicon's guess until the agent confirms it (spec §10), though the file has it.
    const result = { ...discoverCandidates(req, model, entries), capabilities_source: await capabilitiesSource(root, req) };
    const actions: Action[] = [];
    if (state.status === "unavailable") {
      actions.push(makeAction(id, { kind: "fetch_source", actor: "agent", template: "discover.directory-unavailable", params: { reason: state.reason }, argv: ["discover", id], doneWhen: "directory.status is ok" }));
    }
    if (result.capabilities.length === 0) {
      actions.push(makeAction(id, { kind: "fill_requirement", actor: "agent", template: "discover.no-capabilities", params: { requirement: id }, argv: ["next"], doneWhen: "the requirement lists at least one capability" }));
    }
    if (result.capabilities_source === "guessed" && result.capabilities.length > 0) {
      actions.push(makeAction(id, { kind: "fill_requirement", actor: "agent", template: "discover.confirm-capabilities", params: { requirement: id, capabilities: result.capabilities.join(",") }, argv: ["next"], doneWhen: "the requirement lists the confirmed capabilities" }));
    }
    // An unverified capability with no fact behind it is a catalog gap, not a finding: ask for a seed fact.
    const unbacked = [...new Set(result.candidates.flatMap((c) => c.unverified.filter((u) => (c.facts.find((f) => f.capability === u)?.fact_ids.length ?? 0) === 0)))];
    for (const capability of unbacked) {
      actions.push(makeAction(`${id}-${capability}`, { kind: "fetch_source", actor: "agent", template: "discover.seed-fact-needed", params: { capability }, argv: ["discover", id], doneWhen: "a seed fact backs this capability" }));
    }
    // Directory names are third-party text: they stay in the data and in untrusted[], never in an Action.
    const untrusted: Untrusted[] = result.unclassified_products.map((p) => ({ source: `directory:${DIRECTORY_URL}`, provenance: "documented", text: p.name }));
    return {
      parts: {
        results: [{ requirement: id, ...result, directory: state }],
        actions,
        errors: [],
        untrusted,
        summary: `capabilities ${result.capabilities.length}, candidates ${result.candidates.length}, unclassified ${result.unclassified_products.length}, directory ${state.status}, actions ${actions.length}`,
      },
    };
  });
