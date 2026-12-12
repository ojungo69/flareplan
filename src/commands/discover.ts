import { makeAction, reviewSourceAction } from "../core/actions.ts";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { shownText } from "../core/output.ts";
import { containsHomePath } from "../core/paths.ts";
import { DISPLAY_LIMIT, type PublicationOptions } from "../collect/sources/publications.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { CapabilityClaim, DiscoverResult, Model, Product } from "../core/schema/model.ts";
import { ReqId } from "../core/schema/common.ts";
import { DIRECTORY_URL, type DirectoryEntry } from "../discover/directory.ts";
import { discover as discoverCandidates } from "../discover/discover.ts";
import { capabilitiesSource } from "../protocol/requirements.ts";
import { projectEvidenceActions, projectEvidenceUntrusted } from "../discover/project-catalog.ts";
import { currentEvidence, isProjectCapability } from "../discover/catalog.ts";
import { directoryView, type DirectoryState } from "../discover/listing-changes.ts";
import { readProductIndex } from "../discover/product-index.ts";
import { indexedProductSearchParts } from "./products.ts";
import { type Command, type CommandContext, runCommand, stateRootFor } from "./context.ts";
import { publicationFlags, publicationOptions, publicationQuery, publicationResults } from "./publications.ts";

/** A literal search can suggest a product to investigate. It confers no capability on that product. */
function matchedProducts(term: string | undefined, state: DirectoryState, products: { name: string; slug: string }[], entries: DirectoryEntry[], untrusted: Untrusted[]) {
  if (!term) return {};
  const query = term.toLowerCase();
  const urls = new Map(entries.map((e) => [e.slug, e.url]));
  const matches = products.flatMap((p, i) => p.name.toLowerCase().includes(query) || p.slug.includes(query) ? [i] : []);
  const items = matches.slice(0, DISPLAY_LIMIT).map((directory_index, i) => {
    const url = urls.get(products[directory_index]!.slug)!;
    if (containsHomePath(url) || shownText(url) !== url) return { directory_index, docs_ref: null };
    const docs_ref = `directory.matches[${i}].url`;
    untrusted.push({ source: docs_ref, provenance: "documented", text: url });
    return { directory_index, docs_ref };
  });
  return { directory_matches: { total: state.status === "ok" ? matches.length : null, items } };
}

async function discoverySources(ctx: CommandContext, id: string, terms: string | undefined, publicationTerm: string | undefined, offline: boolean, options: PublicationOptions) {
  if (offline && publicationTerm !== undefined) throw new FlareplanError("E_VALIDATION", { path: "--offline", expected: "use --updates, --grep or --archive online to read official publications" });
  const [index, publications] = await Promise.all([readProductIndex(ctx.fetcher, { offline, now: ctx.now }), publicationResults(ctx, publicationTerm, ["discover", id], options)]);
  const listed = indexedProductSearchParts(index, { query: terms, limit: DISPLAY_LIMIT, now: ctx.now });
  return { ...directoryView(index), listed, publications };
}

/** A claim can have a separate release-stage citation. An unknown stage makes no release claim. */
function claimStep(product: Product, claim: CapabilityClaim, model: Model, cited: Set<string>) {
  const required = product.status.value === "unknown" ? [claim] : [claim, product.status];
  const ids = required.flatMap(r => r.fact_ids);
  for (const id of ids) cited.add(id);
  if (required.every(r => currentEvidence(r, model.facts))) {
    return claim.preview_stage || product.status.value === "beta" || product.status.value === "private-beta" ? "preview" : "decide";
  }
  // A sync cannot restore a retired, excluded, conflicting or absent reference.
  const facts = ids.map(id => model.facts.get(id));
  if (required.some(r => r.fact_ids.length === 0) || facts.some(f => !f || f.retired || f.set_aside || f.freshness === "conflict")) return "decide";
  return facts.some(f => f?.freshness !== "current") ? "refresh" : "review";
}

function compareOption(id: string, capability: string): Action {
  return makeAction(`${id}-${capability}`, {
    kind: "review_decision", actor: "agent", template: "discover.compare-unverified-option", params: { requirement: id, capability },
    argv: ["review", "<proposal.json>"],
    options: ["In the proposal, cite evidence for the unverified option or record why the decision defers or rejects it."],
    doneWhen: "a reviewed decision for the requirement records the evidence for the unverified option or the reason it was deferred or rejected",
  });
}

/** A disabled claim can leave its product out of every candidate. The review still needs its blocking facts. */
function unresolvedAction(id: string, capability: string, model: Model, cited: Set<string>): Action | null {
  const steps = model.catalog.products.flatMap(p => p.capabilities
    .filter(c => c.capability === capability)
    .map(c => claimStep(p, c, model, cited)));
  if (steps.includes("preview")) {
    return makeAction(`${id}-preview-${capability}`, {
      kind: "review_decision", actor: "agent", template: "discover.preview-availability", params: { requirement: id, capability },
      argv: ["review", "<proposal.json>"],
      options: ["Check preview availability and limits for the target account. Cite the evidence in the proposal or record why the option is deferred or rejected."],
      doneWhen: "the reviewed decision records current availability and limits for the target account or explains why the option was deferred or rejected",
    });
  }
  if (steps.includes("refresh")) {
    return makeAction(`${id}-refresh-${capability}`, {
      kind: "fetch_source", actor: "agent", template: "discover.refresh-evidence", params: { requirement: id, capability },
      argv: ["sources", "sync"],
      options: ["Refresh the cited facts and review any changes, or record why the proposal defers or rejects this option."],
      doneWhen: "current reviewed evidence backs the capability or the reviewed decision records why the option was deferred or rejected",
    });
  }
  if (steps.includes("review")) return null;
  if (steps.length > 0) return compareOption(id, capability);
  const project = isProjectCapability(capability);
  return makeAction(`${id}-${capability}`, {
    kind: "fetch_source", actor: "either", template: project ? "discover.project-evidence-needed" : "discover.seed-fact-needed", params: { capability },
    argv: ["products", "compare", "<product-slug>", "--query", "<capability keywords>"],
    options: ["Record a relevant product-page quotation with sources add so a reviewer can link it using catalog link, or record why the option remains unverified in the proposal."],
    doneWhen: "a reviewed fact backs the capability for this option, or the reviewed decision records why it remains unverified",
  });
}

function evidenceActions(id: string, result: DiscoverResult, model: Model): Action[] {
  const cited = new Set(result.candidates.flatMap(c => c.facts.flatMap(f => f.fact_ids)));
  const satisfied = new Set(result.candidates.flatMap(c => c.satisfies));
  const unverified = new Set(result.candidates.flatMap(c => c.unverified));
  const actions: Action[] = [];
  for (const capability of unverified) {
    const action = satisfied.has(capability) ? compareOption(id, capability) : unresolvedAction(id, capability, model, cited);
    if (action) actions.push(action);
  }
  const reviews = [...cited].flatMap(factId => {
    const f = model.facts.get(factId);
    return f?.freshness === "current" && f.needs_review && !f.retired && !f.set_aside ? [reviewSourceAction(factId, [id])] : [];
  });
  return [...reviews, ...actions];
}

/** flareplan discover REQ-…: capabilities, candidates and the facts behind each capability (spec §10). */
export const discover: Command = (argv, ctx) =>
  runCommand(ctx, "discover", argv, { ...publicationFlags, grep: "string", offline: "boolean", query: "string" }, async ({ flags, positionals }) => {
    const [id, ...extra] = positionals;
    if (id === undefined || extra.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "one requirement ID, e.g. REQ-no-double-booking", got: String(positionals.length) });
    if (!ReqId.safeParse(id).success) throw new FlareplanError("E_BAD_ID", { path: "argv", expected: "REQ-<key>", got: id.slice(0, 80) });
    const query = publicationQuery(flags);
    const options = publicationOptions(flags);
    const root = await stateRootFor(flags, ctx);
    const model = await loadModel(root, { now: ctx.now });
    const req = model.requirements.find((r) => r.id === id);
    if (!req) {
      const ids = model.requirements.map((r) => r.id);
      throw new FlareplanError("E_NOT_FOUND", { path: id, expected: "an existing requirement ID", allowed: ids, did_you_mean: didYouMean(id, ids) });
    }

    const inferred = query || [req.input.title, req.input.statement].join(" ").trim() || req.input.capabilities.join(" ");
    const terms = typeof flags.query === "string" ? flags.query : inferred.slice(0, 300) || undefined;
    const { state, entries, listed, publications } = await discoverySources(ctx, id, terms, query, flags.offline === true, options);
    // A list start drafted is still the lexicon's guess until the agent confirms it (spec §10), though the file has it.
    const result = { ...discoverCandidates(req, model, entries), capabilities_source: await capabilitiesSource(root, req) };
    const actions: Action[] = [...publications.actions];
    // A Directory retry below also rechecks the global index when both are unavailable.
    if (state.status !== "unavailable") actions.push(...(listed.actions ?? []));
    actions.push(...projectEvidenceActions(id, result.project_evidence ?? []));
    if (state.status === "unavailable") {
      actions.push(makeAction(id, { kind: "fetch_source", actor: "agent", template: "discover.directory-unavailable", params: { reason: state.reason }, argv: ["discover", id], doneWhen: "directory.status is ok" }));
    }
    if (result.capabilities.length === 0) {
      actions.push(makeAction(id, { kind: "fill_requirement", actor: "agent", template: "discover.no-capabilities", params: { requirement: id }, argv: ["next"], doneWhen: "the requirement lists at least one capability" }));
    }
    if (result.capabilities_source === "guessed" && result.capabilities.length > 0) {
      actions.push(makeAction(id, { kind: "fill_requirement", actor: "agent", template: "discover.confirm-capabilities", params: { requirement: id, capabilities: result.capabilities.join(",") }, argv: ["next"], doneWhen: "the requirement lists the confirmed capabilities" }));
    }
    actions.push(...evidenceActions(id, result, model));
    // Directory names are third-party text: they stay in the data and in untrusted[], never in an Action.
    const untrusted: Untrusted[] = result.unclassified_products.map((p) => ({ source: `directory:${DIRECTORY_URL}`, provenance: "documented", text: p.name }));
    const matches = matchedProducts(query, state, result.unclassified_products, entries, untrusted);
    const selection_scope = { catalog_products: model.catalog.products.length, directory_entries: state.status === "ok" ? entries.length : null };
    return {
      parts: {
        results: [{ requirement: id, ...result, directory: state, selection_scope, listed_products: listed.results[0], ...matches, ...publications.fields }],
        actions,
        errors: [],
        untrusted: [...untrusted, ...projectEvidenceUntrusted(result.project_evidence ?? []), ...(listed.untrusted ?? []), ...publications.untrusted],
        summary: `capabilities ${result.capabilities.length}, candidates ${result.candidates.length}, unclassified ${result.unclassified_products.length}, directory ${state.status}, actions ${actions.length}${publications.summary}`,
      },
    };
  });
