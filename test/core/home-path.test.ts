import { afterEach, describe, expect, it, vi } from "vitest";
import { containsHomePath, holdsHomePath, resolveConfigPath, setHome, showsHomePath } from "../../src/core/home-path.ts";

// The process's own home is a fixed one here, so no test depends on the machine it runs on (review of PR #19, CR6).
const OWN_HOME = "/srv/profiles/fixture-own";
vi.mock("node:os", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:os")>()), homedir: () => OWN_HOME }));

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

  it("is shown rooted as output shows it; one a report shows with a space for the hidden character is not read", () => {
    expect(showsHomePath(".\u200B/Users/a/../../src/x.ts", ".")).toBe(true);
    // The Markdown and HTML reports turn a hidden character into a space: ". /Users/a/..." spells a home path there.
    expect(holdsHomePath(".\u200B/Users/a/../../src/x.ts", ".")).toBe(true);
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
    expect(containsHomePath(`${OWN_HOME}/KV`)).toBe(true);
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

describe("review of PR #19", () => {
  afterEach(() => setHome(null));

  it("a closing delimiter ends a home, as an opening one starts it (C3)", () => {
    setHome("/srv/profiles/alice");
    for (const v of ["owner='/srv/profiles/alice'", "KV /srv/profiles/alice (old)", "x'/root'"]) expect(holdsHomePath(v), v).toBe(true);
    for (const v of ["(/srv/profiles/alice)", 'path="/root"', "/root x"]) expect(containsHomePath(v), v).toBe(true);
    for (const v of ["/root{,/x}/*.sql", "/srv/profiles/alice{/a,/b}/*.sql"]) expect(holdsHomePath(v, "."), v).toBe(true);
    for (const v of ["/rooted", "/srv/profiles/alice-backup"]) expect(containsHomePath(v), v).toBe(false);
  });

  it("a hidden character a report shows as a space is a boundary too (C4)", () => {
    expect(holdsHomePath("prefix\u200B/Users/alice/key")).toBe(true);
  });

  it("a backslash is read both as a separator and as part of a name (C5)", () => {
    expect(holdsHomePath("x\\y/../../Users/alice/m", ".")).toBe(true);
    for (const v of ["users/src/index.ts", "./Users/a/../../src/x.ts", "src\\index.ts", "Users/alice/migrations", "x\\y/../../shared/m"]) {
      expect(holdsHomePath(v, "."), v).toBe(false);
    }
  });

  it("separators in a run count as one, in the home and in the text (C13), in one pass (S8786)", () => {
    setHome("/srv//profiles/alice/");
    expect(containsHomePath("/srv//profiles/alice/KV")).toBe(true);
    expect(containsHomePath("/srv/profiles//alice/KV")).toBe(true);
    for (const v of ["file:///Users/x/a", "file://C:/Users/x", "C:\\Users\\x", "C:\\\\Users\\x"]) expect(containsHomePath(v), v).toBe(true);
    for (const v of ["/".repeat(100_000), `${"/".repeat(100_000)}Users`, `C:${"\\".repeat(100_000)}`]) {
      const start = performance.now();
      expect(containsHomePath(v)).toBe(false);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });

  it("only a path that starts with a dot segment is rooted for display (C14)", () => {
    for (const v of ["home/index.ts", "home/migrations", "Users/a/x.ts", "root/x.sql"]) expect(showsHomePath(v, "."), v).toBe(false);
    for (const v of ["./Users/a/../../src/x.ts", "../Users/a/x.ts", ".\u200B/Users/a/../../src/x.ts"]) expect(showsHomePath(v, "."), v).toBe(true);
    // From a sub-directory, ../Users/a/x.ts is the repository's Users/a/x.ts, read and still never shown.
    expect(holdsHomePath("../Users/a/x.ts", "deploy")).toBe(false);
    expect(showsHomePath("../Users/a/x.ts", "deploy")).toBe(true);
  });
});

describe("delta review of PR #19", () => {
  afterEach(() => setHome(null));

  it("a custom home after a run of separators is still found, in values and in keys (C1)", () => {
    setHome("/srv/profiles/alice");
    for (const v of ["http://host//srv/profiles/alice", "prefix//srv/profiles/alice/file", "/tmp//srv/profiles/alice", "prefix\\/srv/profiles/alice/x"]) {
      expect(containsHomePath(v), v).toBe(true);
      expect(holdsHomePath(v), v).toBe(true);
    }
    expect(containsHomePath("..//srv/profiles/alice/x")).toBe(true);
    expect(containsHomePath("prefix/srv/profiles/alice/x")).toBe(false);
  });

  it("a home path split by a control character JSON output may delete is found (C2)", () => {
    expect(holdsHomePath("/Us\ners/alice/file sk-abcdefghij\nklmnopqrst")).toBe(true);
  });
});

describe("CodeRabbit on PR #19, second pass", () => {
  it("a path with a run of separators among its leading dot segments is not shown when it spells a home path, and is still read", () => {
    expect(showsHomePath("..//../Users/x/migrations", "deploy/nested")).toBe(true);
    expect(holdsHomePath("..//../Users/x/migrations", "deploy/nested")).toBe(false);
  });
});

// JSON output's last redaction pass may drop every control character before it prints a value (core/output.ts): a path
// split by a tab or a newline must not show as a home path that way.
describe("the display check, as JSON's last redaction pass prints a value", () => {
  it("also checks the form with every control character dropped", () => {
    expect(showsHomePath(".\t./Users/a/sk-abcdefghij\tklmnopqrst", ".")).toBe(true);
    expect(showsHomePath("src/..\t/../Users/a/sk-abcdefghij\tklmnopqrst", ".")).toBe(true);
    expect(showsHomePath("home/index.ts", ".")).toBe(false);
  });
});

describe("resolveConfigPath", () => {
  const withPlatform = (platform: NodeJS.Platform, fn: () => void): void => {
    const desc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
      fn();
    } finally {
      if (desc) Object.defineProperty(process, "platform", desc);
    }
  };

  it("preserves literal backslashes in relative config paths on POSIX", () => {
    withPlatform("linux", () => {
      expect(resolveConfigPath(".", "src\\index.ts")).toBe("src\\index.ts");
      expect(resolveConfigPath("apps/web", "src\\index.ts")).toBe("apps/web/src\\index.ts");
    });
  });

  it("normalizes Windows backslashes in relative config paths on win32", () => {
    withPlatform("win32", () => {
      expect(resolveConfigPath(".", "src\\index.ts")).toBe("src/index.ts");
      expect(resolveConfigPath("apps/web", "src\\index.ts")).toBe("apps/web/src/index.ts");
      expect(resolveConfigPath(".", "..\\..\\outside.json")).toBe("../../outside.json");
      expect(resolveConfigPath(".", "a\\..\\..\\outside.json")).toBe("../outside.json");
      expect(resolveConfigPath(".", "a/..\\../outside.json")).toBe("../outside.json");
    });
  });
});

