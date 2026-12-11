import { afterEach, expect, it, vi } from "vitest";

// C11 of the decision 21 review: os.homedir() throws when HOME is unset and the user has no passwd entry (a container
// run with an arbitrary --user), as the parser child may be. Loading the checks, or running one, must not throw then.
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => {
    throw new Error("uv_os_homedir returned ENOENT (no such file or directory)");
  },
}));

const { containsHomePath, currentHome, holdsHomePath, setHome } = await import("../../src/core/home-path.ts");

afterEach(() => setHome(null));

it("a process without a home directory still finds the standard homes, and never throws", () => {
  expect(currentHome()).toBe("");
  expect(containsHomePath("/Users/x/a")).toBe(true);
  expect(holdsHomePath("KV")).toBe(false);
  expect(holdsHomePath("../Users/x/a", ".")).toBe(true);
});

it("the home its parent sends is used without asking the system", () => {
  setHome("/srv/profiles/alice");
  expect(currentHome()).toBe("/srv/profiles/alice");
  expect(containsHomePath("/srv/profiles/alice/KV")).toBe(true);
});
