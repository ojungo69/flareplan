import { pathToFileURL } from "node:url";
import { httpFetcher } from "../src/collect/sources/fetcher.ts";
import { readInOrder, type Fetcher } from "../src/core/io.ts";
import { localQuery } from "../src/discover/product-search.ts";
import { researchProduct } from "../src/discover/product-research.ts";
import { readProductIndex, type ProductIndex } from "../src/discover/product-index.ts";

import { indexHealth } from "../src/discover/listing-changes.ts";

/** Exercise the same bounded source reader as products compare. Record coverage without copying page content. */
export async function auditResearch(fetcher: Fetcher, index: ProductIndex, now: string) {
  const remaining = index.products.values();
  const rows: { slug: string; excerpts: number; related_excerpts: number; pages_read: number; pages_unavailable: number }[] = [];
  const query = localQuery(undefined);
  // Each of the four workers finishes one product before taking the next from the shared iterator.
  function worker() {
    return readInOrder(remaining, async product => {
      const result = await researchProduct(fetcher, product, index, query, now);
      const ok = result.pages.filter(page => page.status === "ok").length;
      rows.push({ slug: product.slug, excerpts: result.excerpts.length, related_excerpts: result.related_excerpts.length,
        pages_read: ok, pages_unavailable: result.pages.length - ok });
    });
  }
  await Promise.all(Array.from({ length: Math.min(4, index.products.length) }, worker));
  rows.sort((a, b) => a.slug < b.slug ? -1 : Number(a.slug > b.slug));
  return { checked: rows.length, with_excerpts: rows.filter(row => row.excerpts > 0).length,
    related_only: rows.filter(row => row.excerpts === 0 && row.related_excerpts > 0).map(row => row.slug),
    without_excerpts: rows.filter(row => row.excerpts === 0 && row.related_excerpts === 0).map(row => row.slug), rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const now = new Date().toISOString();
  const fetcher = httpFetcher();
  const [snapshot, live] = await Promise.all([
    readProductIndex(fetcher, { now, offline: true }),
    readProductIndex(fetcher, { now }),
  ]);
  const report = indexHealth(snapshot, live);
  const evidence = process.argv.includes("--evidence") ? await auditResearch(fetcher, live, now) : undefined;
  process.stdout.write(JSON.stringify({ ...report, evidence }, null, 2) + "\n");
  if (!report.healthy) process.exitCode = 1;
}
