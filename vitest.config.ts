import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "evals/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    // Many tests load the model, which parses code in a child process; on a busy machine 5 s is not enough.
    testTimeout: 30_000,
  },
});
