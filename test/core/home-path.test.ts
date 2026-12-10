import { afterEach, describe, expect, it } from "vitest";
import { containsHomePath, holdsHomePath, setHome, showsHomePath } from "../../src/core/home-path.ts";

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

describe("a path with a hidden character in a leading dot segment (C6 of the review)", () => {
  it("is checked as output shows it, too", () => {
    for (const p of [".\u200B./Users/alice/*.sql", "..\u200B/Users/alice/x.ts", ".\u2060./home/alice/x", ".\u00AD./Users/alice/x"]) expect(holdsHomePath(p, "."), p).toBe(true);
  });

  it("is shown rooted as output shows it, while a path inside the repository is still read", () => {
    expect(showsHomePath(".\u200B/Users/a/../../src/x.ts", ".")).toBe(true);
    expect(holdsHomePath(".\u200B/Users/a/../../src/x.ts", ".")).toBe(false);
  });
});

describe("the home directory the checks use", () => {
  afterEach(() => setHome(null));

  it("is the one set, in place of this process's own: the parser child gets its parent's (C11)", () => {
    setHome("/srv/profiles/alice");
    expect(containsHomePath("/srv/profiles/alice/KV")).toBe(true);
    expect(holdsHomePath("prefix./srv/profiles/alice/TOKEN")).toBe(true);
    setHome(null);
    expect(containsHomePath("/srv/profiles/alice/KV")).toBe(false);
  });

  it("a home that holds a dot or a hash is still found after a dot or a hash of a key (C16)", () => {
    for (const home of ["/var/home/first.last", "/mnt/team#user"]) {
      setHome(home);
      for (const key of [`qa#${home}/worker`, `staging.${home}/x`]) expect(holdsHomePath(key), key).toBe(true);
      expect(holdsHomePath("staging.eu")).toBe(false);
    }
  });
});

describe("review round 3", () => {
  afterEach(() => setHome(null));

  it("a long key or name is checked in one pass (C2)", () => {
    for (const name of [".".repeat(100_000), "a.".repeat(50_000)]) {
      const start = performance.now();
      expect(holdsHomePath(name)).toBe(false);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });

  it("a home whose own text holds a hidden character is still found when a path climbs to it (C6)", () => {
    setHome("/srv/team\u200Buser");
    expect(holdsHomePath("../srv/team\u200Buser/migrations", ".")).toBe(true);
    expect(showsHomePath("../srv/team\u200Buser/migrations", ".")).toBe(true);
  });
});
