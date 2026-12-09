import { cp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BOOKING_KV, sandbox } from "./cli/helpers.ts";

const read = (name: string) => readFile(new URL(`../${name}`, import.meta.url), "utf8");

/** The first JSON block after `marker` in a README. */
function exampleAfter(text: string, marker: string): unknown {
  const at = text.indexOf(marker);
  expect(at, marker).toBeGreaterThan(-1);
  const block = /```json\n([\s\S]*?)\n```/.exec(text.slice(at));
  expect(block, `a json block after ${marker}`).not.toBeNull();
  return JSON.parse(block![1]!);
}

describe("the envelope shown in the READMEs", () => {
  it("is the real output of the quick start's first block on the booking example, shortened as the text says", async () => {
    const s = await sandbox(null);
    try {
      // A project without FlarePlan yet: the booking example's code and config only.
      await cp(join(BOOKING_KV, "src"), join(s.repo, "src"), { recursive: true });
      await cp(join(BOOKING_KV, "wrangler.jsonc"), join(s.repo, "wrangler.jsonc"));
      const req = "REQ-two-customers-never-both-get";
      // Each step's exit code as the quick start gets it: 4 while start's questions and Actions remain.
      for (const [argv, exit] of [
        [["init"], 0],
        [["start", "Two customers must never both get the same booking slot"], 4],
        [["req", "answer", req, "Q-priority", "--value", "must"], 4],
        [["req", "answer", req, "Q-capabilities", "--value", "single-winner,atomic-conditional-write"], 4],
        [["req", "link", req, "--code", "kv.read-then-write:src/booking.ts#claimSlot"], 4],
      ] as const) {
        expect((await s.run([...argv, "--json"])).exit, argv.join(" ")).toBe(exit);
      }
      const { out } = await s.run(["check", "--json"]);
      const env = JSON.parse(out) as { results: { rule: string }[]; actions: { kind: string }[] };
      expect(env.results).toHaveLength(6);
      expect(env.actions).toHaveLength(4);
      const shown = {
        ...env,
        results: env.results.filter((r) => r.rule === "kv.atomic-requirement"),
        actions: env.actions.filter((a) => a.kind === "run_obligation"),
      };
      expect(exampleAfter(await read("README.md"), "Here is `check --json` on the booking example")).toEqual(shown);
      expect(exampleAfter(await read("README.ja.md"), "次は、予約の例")).toEqual(shown);
    } finally {
      await s.cleanup();
    }
  });
});
