import { expect, it, vi } from "vitest";
import { localQuery, relevance, searchProducts } from "../../src/discover/product-search.ts";
import { guessCapabilities } from "../../src/discover/lexicon.ts";
import type { IndexedProduct } from "../../src/discover/product-index.ts";

function listing(): IndexedProduct {
  const row = { source: "directory" as const, slug: "demo-test", name: "Test Entries", category: "Processing",
    description: "A portable waveform library" };
  return { ...row, kind: "documentation", url: "https://developers.cloudflare.com/demo-test/",
    aliases: ["Ｓａｍｐｌｅ inboxes"], listings: [row] };
}

it("indexes repeated public labels once across searches and reads a changed listing immediately", () => {
  const product = listing();
  const query = localQuery("waveform");
  const normalize = vi.spyOn(String.prototype, "normalize");
  try {
    expect(searchProducts([product], query)).toEqual([product]);
    const first = normalize.mock.calls.length;
    searchProducts([structuredClone(product)], query);
    expect(normalize.mock.calls.length - first).toBeLessThan(first);
  } finally {
    normalize.mockRestore();
  }
  product.listings[0]!.description = "A portable spectrogram library";
  expect(searchProducts([product], query)).toEqual([]);
  expect(searchProducts([product], localQuery("spectrogram"))).toEqual([product]);
  expect(searchProducts([product], localQuery("sample inbox"))).toEqual([product]);
});

it("preserves empty input, Japanese translation, duplicates, punctuation and stem scoring", () => {
  expect(relevance("Anything", localQuery(""))).toBe(0);
  expect(relevance("Entries in inboxes", localQuery("entry inbox"))).toBe(2);
  expect(relevance("ＳＡＭＰＬＥ inboxes", localQuery("sample inboxes"))).toBe(4);
  expect(relevance("Queues for a message queue.", localQuery("キュー"))).toBeGreaterThan(0);
  expect(relevance("test test test", localQuery("test"))).toBe(1);
});

it("does not mix changes in caller-supplied keywords with the packaged lexicon", () => {
  const custom = { feature: { en: ["entry"], ja: ["試用"] } };
  expect(guessCapabilities("Entry", custom)).toEqual([{ capability: "feature", matched: "entry" }]);
  custom.feature.en[0] = "sample";
  expect(guessCapabilities("entry", custom)).toEqual([]);
  expect(guessCapabilities("sample", custom)).toEqual([{ capability: "feature", matched: "sample" }]);
  expect(guessCapabilities("試 用", custom)).toEqual([{ capability: "feature", matched: "試用" }]);
});

it("reuses the packaged term definitions across requests, with new text each time", () => {
  const normalize = vi.spyOn(String.prototype, "normalize");
  try {
    expect(guessCapabilities("Object storage").some(x => x.capability === "object-storage")).toBe(true);
    normalize.mockClear();
    const hits = guessCapabilities("Send transactional mail");
    expect(hits.some(x => x.capability === "transactional-email")).toBe(true);
    expect(hits.some(x => x.capability === "object-storage")).toBe(false);
    expect(normalize.mock.calls.length).toBeLessThan(10);
  } finally {
    normalize.mockRestore();
  }
});
