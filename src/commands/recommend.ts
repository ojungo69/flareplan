import * as z from "zod";
import { makeAction } from "../core/actions.ts";
import { FlareplanError } from "../core/errors.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import { ReqId } from "../core/schema/common.ts";
import { adviceEvidence, adviceReferences } from "../discover/advice-evidence.ts";
import { loadCatalog } from "../discover/catalog.ts";
import { compareDesigns, requiresSeparateLookup } from "../discover/design-comparison.ts";
import { designs } from "../discover/choices.ts";
import { listingsOf, splitGoal } from "../discover/goal.ts";
import { investigations, launchResearch } from "../discover/investigations.ts";
import { indexHealth } from "../discover/listing-changes.ts";
import { type IndexedProduct, type ProductIndex, readProductIndex } from "../discover/product-index.ts";
import { researchProduct } from "../discover/product-research.ts";
import { searchProducts } from "../discover/product-search.ts";
import { productIds, profileFields, projectProfile } from "../discover/project-profile.ts";
import { compareRoles } from "../discover/role-comparisons.ts";
import { dependencies, distinctAdditions, matchingAdditions, researchFocus, roleEvidence, roleSearches } from "../discover/role-search.ts";
import { recentOptions } from "../discover/recent-options.ts";
import { type Command, type CommandContext, type Flags, runCommand, stateRootFor } from "./context.ts";
import { citePages, comparisonFetcher, sourceActions } from "./products.ts";
import { recommendationText } from "../report/recommendation.ts";

// Routing is how an application reaches the public web search, not a job of its own. The goal reader treats it so too.
const jobIds = loadCatalog().capabilities.map(c => c.id).filter(id => id !== "web-search-routing");
export const Recommendation = z.strictObject({
  query: z.string().trim().min(1).max(2000).optional().describe("Local goal and constraints, required unless a recorded requirement is supplied."),
  ...profileFields,
  roles: z.array(z.string().trim().min(1).max(120).refine(s => !s.includes(","))).min(1).max(4)
    .refine(a => new Set(a.map(s => s.normalize("NFKC").toLowerCase())).size === a.length).optional()
    .describe("One to four required jobs, as you read them in the request. Name a job by its capability ID when one fits: " + jobIds.join(", ")
      + ". Describe any other job in a short product-neutral phrase, preferably in English. Omit optional jobs."),
  excluded_products: productIds.describe("Listing IDs of products the request rules out, such as r2. No design will use them. The tool recognizes few refusals in the wording."),
  project: z.boolean().optional().describe("Read static project inputs in the server's pinned repository. Requires --advice-repo or --repo."),
  requirement: ReqId.optional().describe("Use a recorded requirement in the pinned project. Requires --advice-repo or --repo."),
  archive: z.boolean().optional().describe("Also search a bounded archive of Blog and Changelog entries. Requires network access."),
});
const flagsSpec = { query: "string", roles: "string", project: "boolean", requirement: "string", offline: "boolean", archive: "boolean",
  "ga-only": "boolean", "workers-plan": "string", "zone-plan": "string", current: "string", exclude: "string" } as const;
const invalid = (path: string, expected: string) => new FlareplanError("E_VALIDATION", { path, expected });
const unique = (items: string[]) => [...new Set(items)];

const optionNames = new Map([["current_products", "current"], ["excluded_products", "exclude"]]);

function argumentsForAdvice(flags: Flags) {
  const ids = (flag: unknown) => typeof flag === "string" ? flag.split(",").map(s => s.trim()) : undefined;
  const args = Recommendation.safeParse({
    query: flags.query, roles: typeof flags.roles === "string" ? flags.roles.split(",") : undefined, ga_only: flags["ga-only"], workers_plan: flags["workers-plan"], zone_plan: flags["zone-plan"],
    current_products: ids(flags.current), excluded_products: ids(flags.exclude),
    archive: flags.archive, project: flags.project, requirement: flags.requirement,
  });
  if (!args.success) {
    const key = String(args.error.issues[0]!.path[0]);
    throw invalid("--" + (optionNames.get(key) ?? key.replaceAll("_", "-")), "a valid value as shown by flareplan help recommend");
  }
  const input = args.data;
  if (input.archive && flags.offline) throw invalid("--archive", "online research without --offline");
  if (!input.requirement && !input.query) throw invalid("--query", "a goal of 1 to 2000 characters or --requirement REQ-…");
  return input;
}

async function readRequest(flags: Flags, ctx: CommandContext) {
  const input = argumentsForAdvice(flags);
  const project = input.project || input.requirement ? await projectProfile(await stateRootFor(flags, ctx, true), ctx.now, input.requirement) : null;
  const plans = resolvePlans(input, project);
  const registered = project?.requirement;
  const query = [registered?.statement || registered?.title, input.query].filter(Boolean).join(" ").trim();
  if (!query) throw invalid("--query", "a non-empty goal to accompany the recorded requirement");
  const declared = unique([...(input.current_products ?? []), ...(project?.saved?.current_products ?? [])]);
  const current = unique([...declared, ...(project?.summary.detected ?? [])]);
  const profile = { ...plans.details, current_products: current, declared_products: declared, project: project?.summary ?? null };
  return { query, phrases: input.roles ?? [], plans: plans.input, profile, registered, current, excluded: input.excluded_products ?? [], ga: input.ga_only || project?.saved?.ga_only, archive: !!input.archive, offline: !!flags.offline };
}

function resolvePlans(input: z.infer<typeof Recommendation>, project: Awaited<ReturnType<typeof projectProfile>> | null) {
  if (input.workers_plan && project?.workers_plan && input.workers_plan !== project.workers_plan) {
    throw invalid("--workers-plan", "the registered Workers plan in inputs/profile.yaml or inputs/usage.yaml. Correct an outdated plan before repeating this comparison");
  }
  if (input.zone_plan && project?.saved?.zone_plan && input.zone_plan !== project.saved.zone_plan) {
    throw invalid("--zone-plan", "the zone plan in inputs/profile.yaml. Correct an outdated plan before repeating the comparison");
  }
  const plans = { workers_plan: input.workers_plan ?? project?.workers_plan, zone_plan: input.zone_plan ?? project?.saved?.zone_plan };
  const source = input.workers_plan ? "argument" : "unspecified";
  const registeredPlan = project?.summary.usage ? "usage" : "profile";
  const zone = input.zone_plan ? "argument" : "unspecified";
  const details = {
    workers_plan: plans.workers_plan ?? null, zone_plan: plans.zone_plan ?? null, account_checked: false,
    workers_plan_source: project?.workers_plan ? registeredPlan : source, zone_plan_source: project?.saved?.zone_plan ? "profile" : zone,
  };
  return { input: plans, details };
}

type Request = Awaited<ReturnType<typeof readRequest>>;

function selectCandidates(request: Request, index: ProductIndex, health: ReturnType<typeof indexHealth>) {
  const { current, query, registered } = request;
  const ruledOut = new Set(request.excluded.flatMap(listingsOf));
  const { terms, roles: duties } = splitGoal(query, request.phrases, request.ga, current, [...ruledOut]);
  const capabilities = new Set([...terms.capabilities, ...registered?.capabilities ?? []]);
  const separateLookup = requiresSeparateLookup(capabilities, [terms.phrase, ...duties.map(role => role.phrase)]);
  if (separateLookup) for (const part of [terms, ...duties]) for (const list of [part.omit, part.refused]) list.add("kv");
  const changed = new Set(health.new_listings);
  const searches = roleSearches(duties, index, current, changed, health.healthy);
  const options = designs(terms, current, registered);
  const context = registered && { ...registered, capabilities: [] };
  for (const duty of duties) {
    // A self-contained implementation cue need not appear in the background request.
    const job = { ...duty, writes: duty.writes.size ? duty.writes : terms.writes, phrase: terms.named ? terms.phrase : duty.phrase };
    const extra = designs(job, current, context).find(o => o.id !== "single-service" && !options.some(c => c.id === o.id));
    if (extra) options.push(extra);
  }
  const roles = new Map(options.flatMap(o => o.products.map(slug => [slug, o.id] as const)));
  const allowed = (id: string) => !ruledOut.has(id) && (!terms.omit.has(id) || current.includes(id));
  // Once the agent names its jobs, their own searches decide what matches, what is new and what is already in use.
  const ranked = terms.phrase && !terms.named ? searchProducts(index.products, terms).filter(p => allowed(p.slug)) : [];
  const top = ranked.filter(p => !options.length || terms.hints.has(p.url) || (terms.workloads.get(p.url)?.score ?? 0) >= 5
    || terms.mentions.includes(" " + p.slug + " ")).slice(0, 5).map(p => p.slug);
  // Compare additions against the entire inventory before limiting the result for the agent.
  const matched = terms.named ? { fresh: searches.flatMap(s => s.new_listings ?? []), inUse: searches.flatMap(s => s.current) }
    : { fresh: ranked.map(p => p.slug).filter(id => changed.has(id)), inUse: ranked.map(p => p.slug).filter(id => current.includes(id)) };
  const fresh = unique(matched.fresh).slice(0, 3);
  const inUse = unique(matched.inUse).slice(0, 3);
  const allowedCapabilities = capabilities.difference(terms.blocked);
  const required = dependencies(allowedCapabilities);
  const comparison = [...terms.comparison].filter(cap => !capabilities.has(cap));
  const unconfirmed = terms.named ? [...terms.suggested].filter(cap => !capabilities.has(cap) && !required.some(r => r.capability === cap)) : [];
  const rolesToCheck = new Set([...allowedCapabilities, ...comparison, ...required.map(r => r.capability)]).difference(terms.blocked);
  const alternatives = loadCatalog().products.filter(p => p.capabilities.some(c => comparison.includes(c.capability))).map(p => p.id).filter(allowed);
  const matching = loadCatalog().products.filter(p => p.capabilities.some(c => allowedCapabilities.has(c.capability))
    || (current.includes(p.id) && p.gaps?.some(c => capabilities.has(c.capability)))).map(p => p.id).filter(allowed);
  const leads = searches.flatMap(s => s.candidates.slice(0, 1));
  const mustShow = unique([...leads, ...roles.keys(), ...required.map(r => r.product).filter(allowed), ...alternatives,
    ...fresh, ...searches.flatMap(s => s.candidates), ...searches.flatMap(s => distinctAdditions(s.new_listings, current))]);
  const shortlist = unique([...mustShow, ...matching.filter(id => current.includes(id)), ...top, ...matching, ...inUse])
    .slice(0, Math.max(14, mustShow.length));
  return { options, roles, terms, shortlist, fresh, capabilities, comparison, unconfirmed, rolesToCheck, searches, separateLookup };
}

function resolveFormAssignments(inQuery: boolean, searches: ReturnType<typeof roleSearches>, actions: Action[]) {
  const roles = searches.filter(s => s.terms.formConflict).map(s => s.index);
  if (!inQuery && !roles.length) return {};
  actions.push(makeAction("recommend-form-handler", {
    kind: "ask_user", actor: "user", template: "recommend.confirm-form-handler",
    argv: ["help", "recommend"],
    options: ["Identify the recipient of each form. Keep the existing backend for overlapping assignments until the intended handler is confirmed."],
    doneWhen: "the recipient of each form has been confirmed and the revised request distinguishes the existing handler from any new handler",
  }));
  return { form_handler_conflict: { in_query: inQuery, role_indexes: roles } };
}

type Products = Awaited<ReturnType<typeof adviceEvidence>>["products"];

/** Which products to read up on, and for which job: at most four with jobs to go by and two without, plus recent launches. */
function readingList(selected: { slug: string; listing?: IndexedProduct }[], products: Products, searches: ReturnType<typeof roleSearches>,
  terms: ReturnType<typeof selectCandidates>["terms"], launches: ReturnType<typeof launchResearch>["focus"]) {
  const focus = researchFocus(searches, products, terms.omit, launches);
  const listed = new Set(selected.filter(p => p.listing).map(p => p.slug));
  const ordinary = new Set(searches.length ? [...focus.keys()].filter(id => listed.has(id) && !launches.has(id)).slice(0, 4)
    : selected.filter((p, i) => p.listing && !products[i]!.claims.length).slice(0, 2).map(p => p.slug));
  return selected.flatMap(({ listing, slug }, i) => {
    if (!listing || (!ordinary.has(slug) && !launches.has(slug))) return [];
    return [{ listing, i, focus: focus.get(slug) ?? launches.get(slug) ?? terms }];
  });
}

/** Keywords miss needs that a reader sees at once. The agent has the request, so let it name the jobs left to a guess. */
function askForJobs(actions: Action[], request: Request, searches: ReturnType<typeof roleSearches>) {
  const guessed = searches.length ? searches.some(s => !s.terms.capabilities.size && !s.terms.declinedFeature) : !request.registered?.capabilities.length;
  if (guessed) actions.push(makeAction("recommend-name-jobs", {
    kind: "fill_requirement", actor: "agent", template: "recommend.name-jobs",
    argv: ["recommend", "<same arguments>", "--roles", "<capability IDs>"], options: jobIds,
    doneWhen: "each required job is named by one of these capability IDs, or the decision records that none of them describes it",
  }));
}

function followUp(actions: Action[], request: Request, products: Products, missing: string[], blocked: ReadonlySet<string>) {
  if (request.registered?.capabilities.some(c => blocked.has(c))) actions.push(makeAction("recommend-declared-scope", {
    kind: "ask_user", actor: "user", template: "recommend.confirm-declared-scope",
    argv: ["help", "req"],
    options: ["Confirm which operations the requirement allows. Update its wording or the declared capabilities and compare again."],
    doneWhen: "the saved capabilities agree with the confirmed scope or the decision records why the disputed operation remains unresolved",
  }));
  const project = request.profile.project;
  if (project?.capabilities_source === "guessed") actions.push(makeAction("recommend-capabilities", {
    kind: "fill_requirement", actor: "agent", template: "recommend.confirm-capabilities",
    argv: ["req", "answer", "<requirement ID>", "Q-capabilities", "--value", "<confirmed IDs>"],
    doneWhen: "the recorded capabilities have been checked against the requirement and explicitly confirmed or corrected",
  }));
  if (project?.partial) actions.push(makeAction("recommend-scan", {
    kind: "link_code", actor: "agent", template: "recommend.incomplete-project",
    argv: ["inspect"], doneWhen: "the relevant bindings and writers have been verified across target environments or the decision records the remaining uncertainty",
  }));
  if (request.offline || missing.length) actions.push(makeAction("recommend-evidence", {
    kind: "fetch_source", actor: "agent", template: "recommend.refresh-sources", blocking: missing,
    argv: ["recommend", "--query", "<same goal and constraints>"],
    doneWhen: "the same profile has been compared with current official listings, updates and citations, or a decision defers reliance on unchecked evidence",
  }));
  const needed = products.filter(row => row.access.state === "plan_needed");
  if (needed.length) actions.push(makeAction("recommend-plans", {
    kind: "ask_user", actor: "user", template: "recommend.plan-needed",
    argv: ["help", "recommend"], options: ["Provide the Workers or zone plan needed for the selected products, or keep eligibility unresolved."],
    doneWhen: "the required plan has been supplied or the option is explicitly conditional on that plan",
  }));
  actions.push(makeAction("recommend-review", {
    kind: "review_decision", actor: "either", template: "recommend.verify-fit",
    argv: ["products", "compare", "<candidate IDs>", "--query", "<short workload terms>", "--verify"],
    options: ["Compare the existing design with a different implementation and relevant recent releases. Check role gaps and verify every proposed integration, plan, release stage, quota and account entitlement before adoption."],
    doneWhen: "the recommendation cites primary evidence for the required conditions and states what to defer, reject or verify for each remaining alternative",
  }));
}

export const recommend: Command = (argv, ctx) => runCommand(ctx, "recommend", argv, flagsSpec, async ({ flags, positionals }) => {
  if (positionals.length) throw invalid("argv", "named recommend options only");
  const request = await readRequest(flags, ctx);
  const { now } = ctx;
  const fetcher = comparisonFetcher(ctx.fetcher);
  const { plans, offline, archive } = request;
  const snapshot = await readProductIndex(fetcher, { offline: true, now });
  const index = offline ? snapshot : await readProductIndex(fetcher, { now });
  const recognized = new Set([...snapshot.products, ...index.products].map(p => p.slug));
  const current = request.current.filter(id => recognized.has(id));
  const excluded = request.excluded.filter(id => recognized.has(id));
  const profile = {
    ...request.profile, current_products: current, declared_products: request.profile.declared_products.filter(id => recognized.has(id)),
    excluded_products: excluded, unrecognized_products: request.current.length - current.length + request.excluded.length - excluded.length,
  };
  const health = indexHealth(snapshot, index);
  const { options, roles, terms, shortlist, fresh, capabilities, comparison, unconfirmed, rolesToCheck, searches, separateLookup } = selectCandidates({ ...request, current }, index, health);
  const subject = terms.named ? "" : terms.phrase;
  const topics = unique(options.flatMap(option => {
    if (option.id === "managed-tables") return ["basin-pipelines", "basin-catalog"];
    if (option.id === "analytical-storage" || option.id === "custom-index") return option.products.slice(0, 1);
    return option.products;
  })).slice(0, 8);
  if (!topics.length) topics.push(...index.products.filter(p => terms.hints.has(p.url) && !terms.omit.has(p.slug)).slice(0, 8).map(p => p.slug));
  const news = offline ? null : await recentOptions(fetcher, index.products, subject, {
    archive, current, shortlist, topics, roles: searches.map(row => row.terms.phrase), omit: terms.omit,
  });
  const actions = [...sourceActions(index), ...news?.actions ?? []];
  const untrusted: Untrusted[] = [...news?.untrusted ?? []];
  const leads = news?.leads ?? [];
  const live = new Set(index.sources.filter(s => s.origin === "live").map(s => s.source));
  const listed = new Set(index.products.filter(p => p.listings.some(l => live.has(l.source))).map(p => p.slug));
  const launch = launchResearch(terms, searches, leads, fresh, listed, current);
  const extra = unique([...launch.focus.keys(), ...leads.flatMap(lead => lead.product_ids)])
    .filter(id => !shortlist.includes(id) && !terms.omit.has(id)).slice(0, 2);
  const selected = [...shortlist, ...extra].map(slug => ({ slug, listing: index.products.find(p => p.slug === slug), role: roles.get(slug) }));
  const { products, facts, unresolved } = await adviceEvidence(selected, rolesToCheck, plans, { fetcher, now, offline, blocked: terms.blocked }, untrusted);
  const targets = readingList(selected, products, searches, terms, launch.focus);
  const pages = offline ? [] : await Promise.all(targets.map(async ({ listing, i, focus }) => ({
    slug: listing.slug, i, reading: await researchProduct(fetcher, listing, index, focus, now),
  })));
  const research = pages.map(({ slug, i, reading }) => ({ slug, ...citePages(reading, i, untrusted) }));
  const role_searches = roleEvidence(searches, products, research.map(r => r.slug), terms.omit);
  const compared = compareDesigns(options, products, current, capabilities, {
    suppliedVectors: terms.suppliedVectors,
    groups: role_searches.filter(s => !searches[s.index]!.terms.declinedModel && searches[s.index]!.terms.phrase).map(s => s.supported_by),
    ga: terms.ga, omit: terms.omit, partial: profile.project?.partial, unconfirmed: profile.project?.unconfirmed,
  });
  const quotes = new Map(untrusted.map(u => [u.source, u.text]));
  const alternatives = compareRoles(compared, role_searches, {
    leads, healthy: health.healthy, readings: research, required: capabilities,
    quotes, searches,
  });
  const checks = investigations(launch.trails, alternatives, products, research, quotes);
  if (checks.length) actions.push(makeAction("recommend-launch", {
    kind: "review_decision", actor: "agent", template: "recommend.check-launch",
    argv: ["products", "search", "--query", "<one job or product>", "--archive"],
    options: ["Verify the provider and release date, compare each job with the current design, and check terms, limits and integration in the product documentation."],
    doneWhen: "the proposed change has current evidence for the requested job and constraints or a recorded reason to defer or decline it",
  }));
  // A role-based design might be the only one that combines these products.
  const examples = new Set(alternatives.options.flatMap(o => o.example_fact_ids ?? []));
  for (const fact of facts) examples.delete(fact.id);
  if (examples.size) {
    const extra = await adviceReferences(examples, { fetcher, now, offline }, untrusted, facts.length);
    facts.push(...extra.facts);
    unresolved.push(...extra.unresolved);
  }
  if (profile.unrecognized_products) actions.push(makeAction("recommend-confirm-products", {
    kind: "review_decision", actor: "agent", template: "recommend.confirm-product-ids",
    argv: ["products", "list"],
    doneWhen: "unrecognized IDs have been reconciled with the inventory or the decision records the unresolved products",
  }));
  if (!alternatives.options.length || separateLookup || role_searches.some(row => !row.supported_by.length && searches[row.index]!.terms.phrase)) actions.push(makeAction("recommend-unmapped", {
    kind: "fetch_source", actor: "agent", template: "recommend.unmapped-workload",
    argv: ["products", "search", "--query", "<one missing capability>", "--updates"],
    doneWhen: "each requested role has primary evidence for at least one option or a documented reason to continue outside the current index",
  }));
  askForJobs(actions, request, searches);
  const formAssignments = resolveFormAssignments(terms.formConflict, searches, actions);
  followUp(actions, request, products, unresolved, terms.blocked);
  const result = {
    profile, excluded_signals: terms.excluded, ga_requested: terms.ga, basis: offline ? "snapshot" : "online", checked_at: offline ? null : now,
    declared_capabilities: request.registered?.capabilities ?? [], inferred_capabilities: [...terms.capabilities],
    ...(comparison.length ? { comparison_only_capabilities: comparison } : {}),
    ...(unconfirmed.length ? { unconfirmed_capabilities: unconfirmed } : {}),
    ...formAssignments,
    inventory_size: index.products.length, indexes: health.sources,
    ...alternatives, role_searches,
    emerging: { new_listings: matchingAdditions(fresh, health.healthy && (!terms.named || searches.some(s => s.terms.phrase))), sources: news?.sources ?? [], leads, investigations: checks, history_complete: false },
    products, facts, research, fit: "not_assessed",
  };
  return { parts: {
    results: [result], actions, untrusted, errors: [],
    summary: (offline ? "Packaged snapshot. " : "Public research. ") + alternatives.options.length + " conditional designs, " + products.length +
      " products to compare, " + leads.length + " announcement leads. Verify eligibility and project fit before adoption.",
  }, render: env => recommendationText(env, alternatives, {
    leads: unique(checks.flatMap(c => c.product ? [c.product] : [])), unrecognized: profile.unrecognized_products,
    partial: profile.project?.partial, ja: flags.lang === "ja",
    sources: result.emerging.sources, indexes: health.sources.filter(s => s.needs_review).map(s => s.source),
    missing: unresolved.length, unconfirmed,
  }) };
});
