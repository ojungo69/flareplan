import { FlareplanError } from "../../core/errors.ts";
import type { Fetcher } from "../../core/io.ts";
import { fetchPage } from "./fetcher.ts";

export type Surface = "primary" | "changelog_page" | "blog_sitemap_index" | "blog_sitemap_shard" | "blog_article";
export type ReadReason = "fetch_failed" | "access_denied" | "size_limit" | "unreadable_format" | "unreadable_entries" | "repeated_page" | "duplicate_id" | "archive_limit" | "incomplete_page" | "unexpected_redirect";
export type ReadStatus = "ok" | "partial" | "unavailable";
export interface ReadCounts {
  pages_requested: number;
  pages_read: number;
  issues: { surface: Surface; reason: ReadReason; count: number }[];
}

export function issue(counts: ReadCounts, surface: Surface, reason: ReadReason, count = 1): void {
  const existing = counts.issues.find(i => i.surface === surface && i.reason === reason);
  if (existing) existing.count += count;
  else counts.issues.push({ surface, reason, count });
}

function fetchReason(error: unknown): ReadReason {
  if (error instanceof FlareplanError) {
    if (error.info.got === "different_publication") return "unexpected_redirect";
    if (error.info.got === "too_large") return "size_limit";
    if (error.info.got === "http_403" || error.info.got === "http_401") return "access_denied";
  }
  return "fetch_failed";
}

/** Track failures at the surface where they occurred. Outside text never becomes an error or Action. */
export async function readPage<T>(fetcher: Fetcher, counts: ReadCounts, surface: Surface, url: string, parse: (body: string) => T): Promise<T | null> {
  counts.pages_requested++;
  let body: string;
  try {
    body = (await fetchPage(async requested => {
      const response = await fetcher(requested);
      if (response.finalUrl.replace(/\/$/, "") !== requested.href.replace(/\/$/, "")) {
        throw new FlareplanError("E_FETCH_FAILED", { path: "url", got: "different_publication" });
      }
      return response;
    }, url)).body;
  } catch (error) {
    issue(counts, surface, fetchReason(error));
    return null;
  }
  try {
    const parsed = parse(body);
    counts.pages_read++;
    return parsed;
  } catch {
    issue(counts, surface, "unreadable_format");
    return null;
  }
}
