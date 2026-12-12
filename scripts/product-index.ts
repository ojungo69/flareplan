// Generate the catalog from the checked-in factual record and the two Docs pages:
// node scripts/product-index.ts YYYY-MM-DD directory.md llms.txt [portfolio-facts.json]
// Refresh just the factual record from a captured marketing page, or use "-" for stdin:
// node scripts/product-index.ts --portfolio-facts YYYY-MM-DD portfolio.md
import { readFileSync } from "node:fs";
import * as z from "zod";
import { isShareableSourceText } from "../src/collect/sources/public-text.ts";
import { sha256Hex } from "../src/core/canonical.ts";
import { isPortfolioId } from "../src/discover/product-id.ts";
import { bySlug, readListings } from "../src/discover/product-index.ts";

const text = z.string().max(300).refine(isShareableSourceText);
const Facts = z.strictObject({
  as_of: z.iso.date(), source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  entries: z.array(z.strictObject({ slug: z.string().refine(isPortfolioId), name: text, category: text })).min(1),
});
function rows(source: "directory" | "llms" | "portfolio", body: string) {
  const data = readListings(source, body);
  if (!data.rows.length || data.skipped) throw new Error("Review the unreadable entries before recording the snapshot");
  return data.rows.sort(bySlug);
}
const args = process.argv.slice(2);
function generate() {
  if (args[0] === "--portfolio-facts" && args.length === 3) {
    const bytes = readFileSync(args[2] === "-" ? 0 : args[2]!);
    const entries = rows("portfolio", bytes.toString("utf8")).map(({ slug, name, category }) => ({ slug, name, category: category ?? "" }));
    return Facts.parse({ as_of: args[1], source_sha256: sha256Hex(bytes), entries });
  }
  if (args.length < 3 || args.length > 4) throw new Error("Expected the observation date, Directory page, llms.txt and optional portfolio facts file");
  const [date, directoryFile, llmsFile, factualFile] = args;
  const as_of = z.iso.date().parse(date);
  const directory = rows("directory", readFileSync(directoryFile!, "utf8"));
  const llms = rows("llms", readFileSync(llmsFile!, "utf8"));
  const portfolio = Facts.parse(JSON.parse(readFileSync(factualFile ?? new URL("../fixtures/docs/product-index/portfolio-facts.json", import.meta.url), "utf8")));
  return { as_of, directory, llms, portfolio };
}
process.stdout.write(JSON.stringify(generate(), null, 2) + "\n");
