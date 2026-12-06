import { describe, expect, it } from "vitest";
import { canonicalize, digest, digestText, merkle, sha256Hex } from "../../src/core/canonical.ts";

describe("canonicalize", () => {
  it("sorts object keys and keeps array order", () => {
    expect(canonicalize({ b: 1, a: [true, null, "x"] })).toBe('{"a":[true,null,"x"],"b":1}');
  });

  it("sorts nested keys at every depth", () => {
    expect(canonicalize({ z: { b: 1, a: 2 }, a: { d: [{ y: 1, x: 2 }] } })).toBe('{"a":{"d":[{"x":2,"y":1}]},"z":{"a":2,"b":1}}');
  });

  it("sorts keys by UTF-16 code units, not code points", () => {
    // U+1F600 is the surrogate pair D83D DE00, which sorts before U+FF61 in UTF-16.
    expect(canonicalize({ "｡": 1, "😀": 2, a: 3 })).toBe('{"a":3,"😀":2,"｡":1}');
  });

  it("canonicalize preserves non-ASCII", () => {
    const text = canonicalize({ t: "二重予約" });
    expect(text).toBe('{"t":"二重予約"}');
    expect(JSON.parse(text)).toEqual({ t: "二重予約" });
    // Reference value from `printf '%s' '{"t":"二重予約"}' | shasum -a 256`, so it is stable across runs.
    expect(digest({ t: "二重予約" })).toBe("sha256:b1c9451940c8eee9ecb36dfa807defd9ac94f24d1abd62af75abe7f277e88291");
  });

  it("serializes numbers the ECMAScript way", () => {
    expect(canonicalize([1e21, -0, 0.1, 100])).toBe("[1e+21,0,0.1,100]");
  });

  it("drops undefined object members like JSON does", () => {
    expect(canonicalize({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it.each([
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["a function", () => 1],
    ["a symbol", Symbol("s")],
    ["a bigint", 1n],
    ["undefined", undefined],
    ["an undefined array element", [1, undefined]],
    ["a Map", new Map([["a", 1]])],
    ["a Date", new Date(0)],
  ])("throws on %s", (_name, value) => {
    expect(() => canonicalize(value)).toThrow();
  });

  it("throws on cycles but accepts shared references", () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(() => canonicalize(a)).toThrow();
    const shared = { x: 1 };
    expect(canonicalize({ p: shared, q: shared })).toBe('{"p":{"x":1},"q":{"x":1}}');
  });
});

describe("hashes", () => {
  it("sha256Hex matches the standard test vector", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(sha256Hex("abc"));
  });

  it("digestText hashes the UTF-8 bytes as-is", () => {
    expect(digestText("abc")).toBe("sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("digest hashes the canonical form", () => {
    expect(digest({ b: 1, a: 2 })).toBe(digest({ a: 2, b: 1 }));
    expect(digest({ a: 2, b: 1 })).toBe(`sha256:${sha256Hex('{"a":2,"b":1}')}`);
  });
});

describe("merkle", () => {
  const d1 = digest("one");
  const d2 = digest("two");

  it("is independent of entry order", () => {
    expect(merkle([["b", d1], ["a", d2]])).toBe(merkle([["a", d2], ["b", d1]]));
  });

  it("changes when a leaf changes", () => {
    expect(merkle([["a", d1]])).not.toBe(merkle([["a", d2]]));
  });

  it("throws on duplicate keys", () => {
    expect(() => merkle([["a", d1], ["a", d2]])).toThrow();
  });
});
