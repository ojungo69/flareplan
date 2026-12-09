import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Guard rail: no test may reach the real ~/.flareplan, even one that forgets to set FLAREPLAN_HOME.
const home = mkdtempSync(join(tmpdir(), "flareplan-home-"));
process.env.FLAREPLAN_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
