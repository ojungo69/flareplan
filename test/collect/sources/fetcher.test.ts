import { describe, expect, it } from "vitest";
import { ALLOWED_HOSTS, checkUrl, fetchPage, fixtureFetcher, httpFetcher, MAX_BYTES } from "../../../src/collect/sources/fetcher.ts";
import { FlareplanError } from "../../../src/core/errors.ts";
import type { Fetcher } from "../../../src/core/io.ts";

const KV = "https://developers.cloudflare.com/kv/concepts/how-kv-works/";

async function failure(p: Promise<unknown> | (() => unknown)): Promise<{ code: string; got?: string; text: string }> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    if (!(e instanceof FlareplanError)) throw e;
    return { code: e.code, got: e.info.got, text: JSON.stringify(e.infos) };
  }
  throw new Error("expected a FlareplanError");
}

describe("checkUrl", () => {
  it("allows https on the three hosts, raw GitHub only under /cloudflare/", () => {
    expect(ALLOWED_HOSTS).toEqual(["developers.cloudflare.com", "blog.cloudflare.com", "raw.githubusercontent.com", "www.cloudflare.com"]);
    expect(checkUrl(KV).href).toBe(KV);
    expect(checkUrl("https://blog.cloudflare.com/x/").hostname).toBe("blog.cloudflare.com");
    expect(checkUrl("https://raw.githubusercontent.com/cloudflare/skills/main/SKILL.md").pathname).toBe("/cloudflare/skills/main/SKILL.md");
    expect(checkUrl("https://developers.cloudflare.com:443/kv/").href).toBe("https://developers.cloudflare.com/kv/");
  });

  it("allows the official commercial portfolio and individual product pages", () => {
    expect(checkUrl("https://www.cloudflare.com/products/").href).toBe("https://www.cloudflare.com/products/");
    expect(checkUrl("https://www.cloudflare.com/products/custom-domain-protection/").pathname).toBe("/products/custom-domain-protection/");
  });

  it("follows an official department product page only from the same commercial offering", async () => {
    const start = "https://www.cloudflare.com/products/example-routing/";
    const canonical = "https://www.cloudflare.com/application-services/products/example-routing/";
    const reply = (finalUrl: string): Fetcher => async () => ({ status: 200, contentType: "text/markdown", body: "Public product description.", finalUrl });
    expect(() => checkUrl(canonical)).toThrow();
    expect((await fetchPage(reply(canonical), start)).body).toBe("Public product description.");
    await expect(fetchPage(reply("https://blog.cloudflare.com/example-product/"), start)).rejects.toMatchObject({ code: "E_FETCH_DENIED" });
    await expect(fetchPage(reply(canonical.replace("example-routing", "another-offering")), start)).rejects.toMatchObject({ code: "E_FETCH_DENIED" });
  });

  it.each(["/", "/pricing/", "/products-example/", "/products/demo/admin", "/products/demo/?account=example", "/products/demo%2fadmin/"])(
    "keeps other public website routes outside the portfolio allowance (%s)", (path) => {
      expect(() => checkUrl("https://www.cloudflare.com" + path)).toThrow();
    },
  );

  it.each([
    ["http://developers.cloudflare.com/kv/", "not_https"],
    ["https://evil.example/", "host_not_allowed"],
    ["https://developers.cloudflare.com@evil.example/", "userinfo"],
    ["https://developers.cloudflare.com.evil.example/", "host_not_allowed"],
    ["https://1.2.3.4/kv/", "ip_literal"],
    ["https://[::1]/", "ip_literal"],
    ["https://developers.cloudflare.com:8443/kv/", "non_default_port"],
    ["https://raw.githubusercontent.com/evil/repo/main/x.md", "path_not_allowed"],
    ["https://raw.githubusercontent.com/cloudflare/../evil/x.md", "path_not_allowed"],
    ["local trial (oxc-parser@0.161.0)", "not_a_url"],
  ])("denies %s (%s)", async (url, reason) => {
    expect(await failure(() => checkUrl(url))).toMatchObject({ code: "E_FETCH_DENIED", got: reason });
  });
});

describe("fetchPage", () => {
  const page = "# Page\n\nText.\n";

  it("returns the body of an allowed page", async () => {
    expect(await fetchPage(fixtureFetcher({ [KV]: page }), KV)).toEqual({ url: new URL(KV), body: page });
  });

  it("denies before fetching, so a denied URL is never requested", async () => {
    const seen: string[] = [];
    const f: Fetcher = async (u) => {
      seen.push(u.href);
      return { status: 200, contentType: "text/markdown", body: page, finalUrl: u.href };
    };
    expect(await failure(fetchPage(f, "https://evil.example/"))).toMatchObject({ code: "E_FETCH_DENIED" });
    expect(seen).toEqual([]);
  });

  it("refuses a URL with a query before fetching: the URL is stored and printed, and a query can carry a token", async () => {
    const seen: string[] = [];
    const f: Fetcher = async (u) => {
      seen.push(u.href);
      return { status: 200, contentType: "text/markdown", body: page, finalUrl: u.href };
    };
    const denied = await failure(fetchPage(f, `${KV}?token=t0ken`));
    expect(denied).toMatchObject({ code: "E_FETCH_DENIED", got: "query" });
    expect(denied.text).not.toContain("t0ken");
    expect(seen).toEqual([]);
  });

  it("drops the fragment and a bare ? or #, so one page has one URL", async () => {
    const seen: string[] = [];
    const f: Fetcher = async (u) => {
      seen.push(u.href);
      return fixtureFetcher({ [KV]: page })(u);
    };
    for (const u of [`${KV}#consistency`, `${KV}?`, `${KV}#`]) expect((await fetchPage(f, u)).url.href).toBe(KV);
    expect(seen).toEqual([KV, KV, KV]);
  });

  it("re-checks where a redirect ended", async () => {
    const f: Fetcher = async () => ({ status: 200, contentType: "text/markdown", body: page, finalUrl: "https://evil.example/kv/" });
    expect(await failure(fetchPage(f, KV))).toMatchObject({ code: "E_FETCH_DENIED", got: "host_not_allowed" });
  });

  it("refuses a body over 5 MB, counted in bytes", async () => {
    expect(MAX_BYTES).toBe(5_242_880);
    const big = "あ".repeat(Math.floor(MAX_BYTES / 3) + 1); // under 5 M characters, over 5 MB of UTF-8
    expect(await failure(fetchPage(fixtureFetcher({ [KV]: big }), KV))).toMatchObject({ code: "E_FETCH_FAILED", got: "too_large" });
  });

  it("reports a missing page, an empty page, an HTML page and a thrown error by code only", async () => {
    expect(await failure(fetchPage(fixtureFetcher({}), KV))).toMatchObject({ code: "E_FETCH_FAILED", got: "http_404" });
    expect(await failure(fetchPage(fixtureFetcher({ [KV]: " \n" }), KV))).toMatchObject({ code: "E_FETCH_FAILED", got: "empty_body" });
    const html: Fetcher = async (u) => ({ status: 200, contentType: "text/html; charset=utf-8", body: "<html>", finalUrl: u.href });
    expect(await failure(fetchPage(html, KV))).toMatchObject({ code: "E_FETCH_FAILED", got: "unsupported_content_type" });
    const thrower: Fetcher = async () => {
      throw new Error("getaddrinfo ENOTFOUND secret-internal-host");
    };
    const f = await failure(fetchPage(thrower, KV));
    expect(f).toMatchObject({ code: "E_FETCH_FAILED", got: "network" });
    expect(f.text).not.toContain("secret-internal-host");
  });
});

// A scripted stand-in for globalThis.fetch: nothing here touches the network.
function fakeFetch(routes: Record<string, () => Response>, calls: { url: string; init?: RequestInit }[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw new Error(`unexpected request ${url}`);
    return route();
  }) as typeof fetch;
}

describe("httpFetcher", () => {
  const limits = { maxBytes: 1024, timeoutMs: 1000 };

  it("asks for Markdown, handles redirects itself and follows an allowed hop", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const f = httpFetcher(limits, fakeFetch({
      [KV]: () => new Response(null, { status: 301, headers: { location: "/kv/concepts/how-kv-works/index.md" } }),
      "https://developers.cloudflare.com/kv/concepts/how-kv-works/index.md": () => new Response("# KV\n", { headers: { "content-type": "text/markdown" } }),
    }, calls));
    expect(await f(new URL(KV))).toEqual({ status: 200, contentType: "text/markdown", body: "# KV\n", finalUrl: "https://developers.cloudflare.com/kv/concepts/how-kv-works/index.md" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.init).toMatchObject({ redirect: "manual", headers: { accept: "text/markdown" } });
  });

  it("checks every real transport hop to a commercial product's canonical page", async () => {
    const start = "https://www.cloudflare.com/products/example-routing/";
    const canonical = "https://www.cloudflare.com/application-services/products/example-routing/";
    for (const target of [canonical, canonical.replace("example-routing", "other-routing"), "https://blog.cloudflare.com/example/"]) {
      const calls: { url: string; init?: RequestInit }[] = [];
      const read = httpFetcher(limits, fakeFetch({
        [start]: () => new Response(null, { status: 302, headers: { location: target } }),
        [target]: () => new Response("Official description", { headers: { "content-type": "text/markdown" } }),
      }, calls));
      if (target === canonical) {
        expect((await fetchPage(read, start)).body).toBe("Official description");
        expect(calls.map(c => c.url)).toEqual([start, target]);
      } else {
        await expect(fetchPage(read, start)).rejects.toMatchObject({ code: "E_FETCH_DENIED" });
        expect(calls.map(c => c.url)).toEqual([start]);
      }
    }
  });

  it("denies a redirect to a host off the allowlist without requesting it", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const f = httpFetcher(limits, fakeFetch({ [KV]: () => new Response(null, { status: 302, headers: { location: "https://evil.example/x" } }) }, calls));
    expect(await failure(f(new URL(KV)))).toMatchObject({ code: "E_FETCH_DENIED", got: "host_not_allowed" });
    expect(calls.map((c) => c.url)).toEqual([KV]);
  });

  it("stops reading a body past the byte cap, declared or not", async () => {
    const declared = httpFetcher(limits, fakeFetch({ [KV]: () => new Response("x", { headers: { "content-length": "2048" } }) }, []));
    expect(await failure(declared(new URL(KV)))).toMatchObject({ code: "E_FETCH_FAILED", got: "too_large" });
    const streamed = httpFetcher(limits, fakeFetch({ [KV]: () => new Response("x".repeat(2048)) }, []));
    expect(await failure(streamed(new URL(KV)))).toMatchObject({ code: "E_FETCH_FAILED", got: "too_large" });
  });

  it.each([false, true])("times out without passing on the platform's error text (caller signal: %s)", async (withSignal) => {
    const hang = (async (_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("socket hang up at 10.0.0.7"))))) as typeof fetch;
    const signal = withSignal ? new AbortController().signal : undefined;
    const f = await failure(httpFetcher({ maxBytes: 1024, timeoutMs: 20, signal }, hang)(new URL(KV)));
    expect(f).toMatchObject({ code: "E_FETCH_FAILED", got: "timeout" });
    expect(f.text).not.toContain("10.0.0.7");
    expect(signal?.aborted).not.toBe(true);
  });

  it("gives up after too many redirects", async () => {
    const f = httpFetcher(limits, fakeFetch({ [KV]: () => new Response(null, { status: 302, headers: { location: KV } }) }, []));
    expect(await failure(f(new URL(KV)))).toMatchObject({ code: "E_FETCH_FAILED", got: "too_many_redirects" });
  });

  it("starts neither a redirect nor the next page after the caller cancels", async () => {
    const stop = new AbortController();
    const calls: { url: string }[] = [];
    const read = httpFetcher({ ...limits, signal: stop.signal }, fakeFetch({
      [KV]: () => {
        stop.abort("private cancellation detail");
        return new Response(null, { status: 302, headers: { location: "/kv/next/" } });
      },
    }, calls));
    for (const url of [KV, KV + "another/"]) {
      const error = await failure(read(new URL(url)));
      expect(error.code).toBe("E_FETCH_FAILED");
      expect(error.text).not.toContain("private cancellation detail");
    }
    expect(calls.map(call => call.url)).toEqual([KV]);
  });
});
