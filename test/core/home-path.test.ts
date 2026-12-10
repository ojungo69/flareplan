import { describe, expect, it } from "vitest";
import { containsHomePath, holdsHomePath, showsHomePath } from "../../src/core/home-path.ts";

// Decision 21 (docs/superpowers/specs/2026-12-11-home-path-decisions.md): the one check every entry point uses.

describe("containsHomePath", () => {
  it("checks the text as output shows it, without the hidden characters output drops", () => {
    expect(containsHomePath("/U\u200Bsers/alice/ns")).toBe(true);
    expect(containsHomePath("/home/\u2060alice")).toBe(true);
    expect(containsHomePath("/Use rs/alice")).toBe(false);
  });
});

describe("holdsHomePath", () => {
  it("checks a key or a value as it is", () => {
    expect(holdsHomePath("/Users/x/a")).toBe(true);
    // A key is joined into labels with "." and "#", where a home path after one is easy to miss.
    for (const key of ["staging./Users/alice/work", "a#/Users/alice", "x.\u200B/home/alice"]) expect(holdsHomePath(key), key).toBe(true);
    for (const key of ["v1.2/home/x", "staging.eu", "KV_ONE"]) expect(holdsHomePath(key), key).toBe(false);
  });

  it("checks a path field resolved, and rooted once it climbs out of the repository", () => {
    for (const p of ["/a/../Users/x", "../Users/x/a", "..\\Users\\x\\a", "x/../../Users/a/b", "../Users/x/../.."]) expect(holdsHomePath(p, "."), p).toBe(true);
    expect(holdsHomePath("../../../Users/a/x", "apps/web")).toBe(true);
  });

  it("never roots a path that stays inside the repository", () => {
    for (const p of ["home/index.ts", "users/src/index.ts", "root/x.ts", "./Users/a/../../src/x.ts", ""]) expect(holdsHomePath(p, "."), p).toBe(false);
    // apps/../users is the repository's own users/ directory.
    expect(holdsHomePath("../users/index.ts", "apps")).toBe(false);
  });
});

describe("showsHomePath", () => {
  it("also roots a path inside the repository: it is read, but its text is never shown", () => {
    expect(showsHomePath("./Users/a/../../src/x.ts", ".")).toBe(true);
    expect(showsHomePath("src/index.ts", ".")).toBe(false);
  });
});
