import { isPortfolioSlug, PORTFOLIO_URL } from "../collect/sources/portfolio-url.ts";
import { FlareplanError } from "../core/errors.ts";
import { isProductSlug } from "./directory.ts";

const PREFIX = "product:";
export const isPortfolioId = (id: string): boolean => id.startsWith(PREFIX) && isPortfolioSlug(id.slice(PREFIX.length));
export const isProductId = (id: string): boolean => isPortfolioId(id) || isProductSlug(id);

/** Commercial offerings keep their own identity even when a landing page links to a broader docs family. */
export function productHomeUrl(id: string): string {
  if (isPortfolioId(id)) return PORTFOLIO_URL + id.slice(PREFIX.length) + "/";
  if (isProductSlug(id)) return "https://developers.cloudflare.com/" + id + "/";
  throw new FlareplanError("E_VALIDATION", { path: "product", expected: "a product identifier in an official index" });
}
