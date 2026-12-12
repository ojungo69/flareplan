export const PORTFOLIO_URL = "https://www.cloudflare.com/products/";
export const isPortfolioSlug = (value: string) => value.length <= 100 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);

/** The public landing page and one product below it are the only eligible routes on the commercial site. */
export function isPortfolioPath(path: string): boolean {
  if (path === "/products" || path === "/products/") return true;
  return path.startsWith("/products/") && isPortfolioSlug(path.slice("/products/".length).replace(/\/$/, ""));
}

/** An issuer's same-offering canonical route, reached only from its eligible public landing page. */
export function isPortfolioCanonicalRedirect(source: URL | undefined, target: URL): boolean {
  if (source?.origin !== "https://www.cloudflare.com" || target.origin !== source.origin) return false;
  const slug = source.pathname.match(/^\/products\/([^/]+)\/?$/)?.[1];
  return !!slug && isPortfolioSlug(slug) && !target.search && !target.username && !target.password
    && target.pathname.replace(/\/$/, "") === "/application-services/products/" + slug;
}
