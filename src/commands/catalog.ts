import { listFacts, refreshFact } from "../collect/sources/facts.ts";
import { fetchSourcePage } from "../collect/sources/fetcher.ts";
import { makeAction } from "../core/actions.ts";
import { FlareplanError } from "../core/errors.ts";
import { assertId, assertKey } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import { isProductId } from "../discover/product-id.ts";
import { productSourceFetcher } from "../discover/product-source.ts";
import { applyProductLinks, linkProductFact, projectEvidenceActions, projectEvidenceDigest, projectEvidenceUntrusted, readProductLinks, unlinkProductFact, type ProductReference } from "../discover/project-catalog.ts";
import { requireTty } from "../protocol/human.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const usage = "catalog links | catalog link|unlink <product-slug> --capability <id> --fact <SF-id>";
const invalid = (expected: string, got: string) => new FlareplanError("E_VALIDATION", { path: "catalog", expected, got });

function reference(product: string | undefined, capability: unknown, fact: unknown): ProductReference {
  if (!product || !isProductId(product) || typeof capability !== "string" || typeof fact !== "string") throw invalid(usage, "invalid_reference");
  return { product, capability: assertKey(capability), fact: assertId(fact, "SF") };
}

/** A project reviewer explicitly ties verified source material to a capability. MCP cannot grant this approval. */
export const catalog: Command = (argv, ctx) =>
  runCommand(ctx, "catalog", argv, { capability: "string", fact: "string" }, async ({ flags, positionals: [sub, slug, ...extra] }) => {
    if (extra.length || !["links", "link", "unlink"].includes(sub ?? "")) throw invalid(usage, "unknown_subcommand");
    if (sub === "links") {
      if (slug !== undefined || flags.capability !== undefined || flags.fact !== undefined) throw invalid(usage, "unexpected_argument");
      const root = await stateRootFor(flags, ctx);
      const facts = await listFacts(await openLedger(root));
      const rows = applyProductLinks(await readProductLinks(root), new Map(facts.map(f => [f.id, f]))).project_evidence ?? [];
      return { parts: { results: rows, actions: projectEvidenceActions("catalog-links", rows), untrusted: projectEvidenceUntrusted(rows), errors: [], summary: `project evidence links: ${rows.length}` } };
    }
    const ref = reference(slug, flags.capability, flags.fact);
    requireTty(sub === "link" ? "catalog link" : "catalog unlink");
    const root = await stateRootFor(flags, ctx);
    if (sub === "unlink") {
      await unlinkProductFact(root, ref);
      return { parts: { results: [{ ...ref, linked: false }], actions: [], errors: [], summary: "project evidence link removed" } };
    }
    const ledger = await openLedger(root);
    const fact = await ledger.read("SourceFact", ref.fact);
    if (!fact) throw new FlareplanError("E_UNKNOWN_FACT", { path: "--fact", expected: "a source registered through sources add", got: ref.fact });
    const fetcher = productSourceFetcher(ctx.fetcher, ctx.now, new Map([[fact.url, new Set([ref.product])]]));
    const { body } = await fetchSourcePage(fetcher, fact.url);
    const checked = refreshFact(fact, body, ctx.now);
    if (checked.freshness !== "current" || checked.needs_review || projectEvidenceDigest(checked) !== projectEvidenceDigest(fact)) {
      throw invalid("sync the source and review its current quote and context before linking", "source_changed");
    }
    const latest = await ledger.read("SourceFact", ref.fact);
    if (!latest || latest.revision !== fact.revision || projectEvidenceDigest(latest) !== projectEvidenceDigest(fact)) {
      throw new FlareplanError("E_REVISION_CONFLICT", { path: "--fact", got: "fact_changed_during_review",
        fix: makeAction(ref.fact, { kind: "resolve_conflict", actor: "user", blocking: [ref.fact],
          template: "catalog.fact-revision-changed", argv: ["facts", "show", ref.fact],
          options: ["Review the current fact, then repeat catalog link if it still supports the capability."],
          doneWhen: "the association is reviewed against the current source or withdrawn",
        }),
      });
    }
    await linkProductFact(root, ref, latest, ctx.now);
    return { parts: { results: [{ ...ref, linked: true }], actions: [], errors: [], summary: "project evidence link recorded" } };
  });
