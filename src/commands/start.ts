import { join } from "node:path";
import { FlareplanError } from "../core/errors.ts";
import { cliPath } from "../protocol/review.ts";
import { start as startProtocol } from "../protocol/start.ts";
import { productSearchParts } from "./products.ts";
import { projectEvidenceUntrusted } from "../discover/project-catalog.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

/** flareplan start "<free text>" (spec §5 step 1, §13.1). */
export const start: Command = (argv, ctx) =>
  runCommand(ctx, "start", argv, {}, async ({ flags, positionals }) => {
    if (positionals.length !== 1) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: 'flareplan start "<the requirement in your words>"', got: `${positionals.length} arguments` });
    }
    const root = await stateRootFor(flags, ctx);
    const r = await startProtocol(root, positionals[0]!, ctx.now);
    const d = r.discover;
    const listed = await productSearchParts(ctx.fetcher, { query: positionals[0]!.trim().slice(0, 300), limit: 5, now: ctx.now, offline: true });
    // Paths the agent passes back to review or proposal validate as they are.
    const [file, scaffold] = [r.requirementFile, r.scaffold].map((rel) => cliPath(root, join(root.root, rel)));
    return {
      parts: {
        // The Directory is not read by start; discover REQ reads it.
        results: [{ requirement: r.requirement, file, created: r.created, scaffold, ...d, listed_products: listed.results[0], directory: { status: "not_checked" } }],
        actions: r.questions,
        untrusted: [...projectEvidenceUntrusted(d.project_evidence ?? []), ...(listed.untrusted ?? [])],
        errors: [],
        summary: `${r.requirement} ${r.created ? "drafted" : "reused"}: capabilities ${d.capabilities.length} (${d.capabilities_source ?? "declared"}), candidates ${d.candidates.length}, questions ${r.questions.length}`,
      },
    };
  });
