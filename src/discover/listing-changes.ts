import type { DirectoryEntry } from "./directory.ts";
import type { ProductIndex } from "./product-index.ts";

/** Report observable listing changes. A bad response or large layout change cannot establish disappearance. */
export function indexHealth(snapshot: ProductIndex, live: ProductIndex) {
  const sources = live.sources.map(source => {
    const inSnapshot = snapshot.products.filter(p => p.listings.some(l => l.source === source.source)).length;
    const observed = live.products.filter(p => p.listings.some(l => l.source === source.source)).length;
    const needs_review = source.status !== "ok" || source.origin !== "live" || observed < Math.ceil(inSnapshot * 0.75);
    return { ...source, packaged_entries: inSnapshot, needs_review };
  });
  const healthy = ["directory", "llms", "portfolio"].every(name => sources.some(s => s.source === name && !s.needs_review));
  const before = new Set(snapshot.products.map(p => p.slug));
  const current = new Set(live.products.map(p => p.slug));
  return {
    healthy, sources,
    new_listings: live.sources.some(s => s.origin === "live") ? [...current].filter(slug => !before.has(slug)) : null,
    no_longer_listed: healthy ? [...before].filter(slug => !current.has(slug)) : null,
  };
}

export type DirectoryState = { status: "ok" | "partial" | "offline" } | { status: "unavailable"; reason: "fetch_failed" | "http_status" | "no_entries" };

/** Preserve the CLI's Directory view using only the validated live rows from that source. */
export function directoryView(index: ProductIndex): { state: DirectoryState; entries: DirectoryEntry[] } {
  const source = index.sources.find(s => s.source === "directory")!;
  if (source.status === "offline") return { state: { status: "offline" }, entries: [] };
  if (source.status === "unavailable") {
    const reasons: Record<string, "http_status" | "no_entries"> = { http_status: "http_status", unrecognized_layout: "no_entries" };
    return { state: { status: "unavailable", reason: reasons[source.reason ?? ""] ?? "fetch_failed" }, entries: [] };
  }
  const entries = index.products.flatMap(product => {
    const listed = product.listings.find(row => row.source === "directory");
    return listed ? [{ slug: product.slug, url: product.url, name: listed.name }] : [];
  });
  return { state: { status: source.status }, entries };
}
