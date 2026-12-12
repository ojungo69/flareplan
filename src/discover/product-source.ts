import { FlareplanError } from "../core/errors.ts";
import type { Fetcher } from "../core/io.ts";
import { isPortfolioId } from "./product-id.ts";
import { isProductIndexUrl, productPageFilter, readProductIndex } from "./product-index.ts";

const invalid = (expected: string, got: string) => new FlareplanError("E_VALIDATION", { path: "catalog", expected, got });

type Scope = "documentation" | "commercial";

async function ownership(fetcher: Fetcher, now: string, scope: Scope) {
  const index = await readProductIndex(fetcher, { now, scope });
  if (index.sources.some(s => s.status !== "ok" || s.origin !== "live")) {
    throw invalid("retry when the official indexes for this product can be read", "live_index_incomplete");
  }
  // A previously listed child still sets a boundary if a source's new layout no longer exposes it.
  const known = scope === "documentation" ? (await readProductIndex(fetcher, { now, scope, offline: true })).products : [];
  return { listed: new Set(index.products.map(p => p.slug)), boundaries: [...index.products, ...known] };
}

/** One set of live ownership reads per pass. Sync can use the same check on an already fetched page. */
export function productSourceChecks(fetcher: Fetcher, now: string) {
  const scopes = new Map<Scope, ReturnType<typeof ownership>>();
  return async (productIds: ReadonlySet<string>) => {
    const [slug] = productIds;
    if (productIds.size !== 1 || !slug) throw invalid("a page owned by one listed product", "ambiguous_product");
    const scope = isPortfolioId(slug) ? "commercial" : "documentation";
    let index = scopes.get(scope);
    if (!index) {
      index = ownership(fetcher, now, scope);
      scopes.set(scope, index);
    }
    const { listed, boundaries } = await index;
    const ownsPage = productPageFilter({ slug }, boundaries);
    return (target: string) => {
      if (!listed.has(slug) || isProductIndexUrl(target) || !ownsPage(target)) {
        throw invalid("a substantive public page belonging to the selected official product", "different_product_or_index");
      }
    };
  };
}

/** Check the original page and its redirect destination whenever approved product evidence is verified. */
export function productSourceFetcher(fetcher: Fetcher, now: string, owners: ReadonlyMap<string, ReadonlySet<string>>): Fetcher {
  const checks = productSourceChecks(fetcher, now);
  return async url => {
    const productIds = owners.get(url.href);
    if (!productIds?.size) return fetcher(url);
    const check = await checks(productIds);
    check(url.href);
    const response = await fetcher(url);
    check(response.finalUrl);
    return response;
  };
}
