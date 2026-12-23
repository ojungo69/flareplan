import { isPortfolioCanonicalRedirect, isPortfolioPath } from "./portfolio-url.ts";
import { isIP } from "node:net";
import { FlareplanError } from "../../core/errors.ts";
import type { Fetcher } from "../../core/io.ts";
import { isShareableSourceUrl } from "./public-text.ts";

// Docs fetching (spec §8.3): only these hosts, https on the default port, no userinfo or IP literals; raw GitHub only
// under /cloudflare/. Every gate runs on every URL, including each redirect hop and where an injected fetcher ended.
export const ALLOWED_HOSTS: readonly string[] = ["developers.cloudflare.com", "blog.cloudflare.com", "raw.githubusercontent.com", "www.cloudflare.com"];
export const MAX_BYTES = 5 * 1024 * 1024;
export const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
// Markdown, text and RSS only.
const CONTENT_TYPES = ["text/markdown", "text/x-markdown", "text/plain", "application/rss+xml", "application/atom+xml", "application/xml", "text/xml"];

// `got` is always a reason code: third-party error text and URLs from redirects are never echoed (spec §13.2).
const denied = (got: string) =>
  new FlareplanError("E_FETCH_DENIED", {
    path: "url",
    expected: "an https URL without a query on an allowed host (raw.githubusercontent.com only under /cloudflare/, www.cloudflare.com only its public product pages)",
    allowed: [...ALLOWED_HOSTS],
    got,
  });
const failed = (got: string) => new FlareplanError("E_FETCH_FAILED", { path: "url", got });

function checkPortfolioScope(url: URL, requested?: URL): void {
  if (requested?.hostname === "www.cloudflare.com" && url.hostname !== requested.hostname) throw denied("product_redirect_host");
  if (url.hostname !== "www.cloudflare.com") return;
  if (!isPortfolioPath(url.pathname) && !isPortfolioCanonicalRedirect(requested, url)) throw denied("path_not_allowed");
  if (url.search) throw denied("query");
}

export function checkUrl(raw: string, base?: URL, requested?: URL): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw denied("not_a_url");
  }
  if (url.protocol !== "https:") throw denied("not_https");
  if (url.username !== "" || url.password !== "") throw denied("userinfo");
  if (url.port !== "") throw denied("non_default_port");
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0) throw denied("ip_literal");
  checkPortfolioScope(url, requested ?? base);
  if (!ALLOWED_HOSTS.includes(url.hostname)) throw denied("host_not_allowed");
  if (url.hostname === "raw.githubusercontent.com" && !url.pathname.startsWith("/cloudflare/")) throw denied("path_not_allowed");
  return url;
}

/** The checked way to read a page through any Fetcher: the injected fetchers in tests get the same gates as httpFetcher. */
export async function fetchPage(f: Fetcher, raw: string): Promise<{ url: URL; body: string }> {
  const url = checkUrl(raw);
  // This URL is stored in the ledger and printed, and a query can carry a token. Redirect hops may still have one.
  if (url.search !== "") throw denied("query");
  // A fragment never reaches the server: one page, one URL (and one fact ID). A bare "?" goes too.
  url.search = "";
  url.hash = "";
  let res: Awaited<ReturnType<Fetcher>>;
  try {
    res = await f(url);
  } catch (e) {
    if (e instanceof FlareplanError) throw e;
    throw failed("network");
  }
  checkUrl(res.finalUrl, undefined, url);
  if (res.status !== 200) throw failed(`http_${res.status}`);
  // An empty page is a failed read, not a page from which every quote vanished.
  if (res.body.trim() === "") throw failed("empty_body");
  if (Buffer.byteLength(res.body, "utf8") > MAX_BYTES) throw failed("too_large");
  if (!CONTENT_TYPES.includes(res.contentType.split(";")[0]!.trim().toLowerCase())) throw failed("unsupported_content_type");
  return { url, body: res.body };
}

/** A source address can also appear in a fact, an Action or an untrusted reference. */
export function fetchSourcePage(fetcher: Fetcher, raw: string) {
  return fetchPage(async url => {
    if (!isShareableSourceUrl(url.href)) throw denied("private_source_url");
    const response = await fetcher(url);
    if (!isShareableSourceUrl(response.finalUrl)) throw denied("private_source_url");
    return response;
  }, raw);
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (Number(res.headers.get("content-length")) > maxBytes) {
    await res.body?.cancel();
    throw failed("too_large");
  }
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader?.read();
    if (!chunk || chunk.done) break;
    size += chunk.value.byteLength;
    if (size > maxBytes) {
      await reader!.cancel();
      throw failed("too_large");
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The real fetcher, for cli.ts. Redirects are followed by hand so each hop is re-checked; `Accept: text/markdown`
 * asks developers.cloudflare.com for Markdown (SF-md-accept-header). Tests pass a scripted fetchImpl, never the network.
 */
export function httpFetcher(
  { maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS, signal: cancel }: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  fetchImpl: typeof fetch = fetch,
): Fetcher {
  return async (start) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
    let url = checkUrl(start.href);
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        signal.throwIfAborted();
        const res = await fetchImpl(url, { redirect: "manual", headers: { accept: "text/markdown" }, signal });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel();
          const location = res.headers.get("location");
          if (location === null) throw failed("redirect_without_location");
          url = checkUrl(location, url, start);
          continue;
        }
        const body = await readCapped(res, maxBytes);
        return { status: res.status, contentType: res.headers.get("content-type") ?? "", body, finalUrl: url.href };
      }
      throw failed("too_many_redirects");
    } catch (e) {
      if (e instanceof FlareplanError) throw e;
      throw failed(timeout.aborted ? "timeout" : "network");
    }
  };
}

/** Serves recorded pages by exact URL; anything else is a 404. */
export function fixtureFetcher(pages: Record<string, string>): Fetcher {
  return async (url) =>
    Object.hasOwn(pages, url.href)
      ? { status: 200, contentType: "text/markdown; charset=utf-8", body: pages[url.href]!, finalUrl: url.href }
      : { status: 404, contentType: "text/plain", body: "", finalUrl: url.href };
}
