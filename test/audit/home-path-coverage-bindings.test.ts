// Audit, decision 21: a binding whose name holds a home path is not read. Not read is not absent: the run must stay
// open for every binding kind, and the same binding with a plain name must leave it complete. Harness and rows in
// ./home-path-coverage.ts; the other keys are in ./home-path-coverage-fields.test.ts.
import { describe, it, vi } from "vitest";
import { BINDING_KEYS } from "../../src/collect/config/normalize.ts";
import { bindingConfig, expectUnread, H } from "./home-path-coverage.ts";

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

describe("a binding name that holds a home path", () => {
  it.each(BINDING_KEYS)("%s", async (key) => {
    await expectUnread({ key, what: `a ${key} binding name`, home: { config: bindingConfig(key, `${H}/B`) }, plain: { config: bindingConfig(key, "B") } });
  });
});
