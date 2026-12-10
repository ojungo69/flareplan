import { afterAll, describe, expect, it } from "vitest";
import { BOOKING_KV, sandbox } from "../cli/helpers.ts";

const sb = await sandbox(BOOKING_KV);
afterAll(() => sb.cleanup());

describe("audit: report --json must not say done/complete while its own check results hold unknowns", () => {
  it("control: check on the same repository has unknown results and is not done", async () => {
    const c = await sb.run(["check", "--json"]);
    const results = c.env!.results as { status: string }[];
    expect(results.some((r) => r.status === "unknown")).toBe(true);
    expect(c.env!.done).toBe(false);
    expect(c.exit).not.toBe(0);
  });

  it("report embeds the same unknown results but says state complete, done true, with no unknown count in the summary", async () => {
    const r = await sb.run(["report", "--json", "--format", "json"]);
    const doc = (r.env!.results[0] as { report: { content: { results: { status: string }[] } } }).report.content;
    expect(doc.results.some((x) => x.status === "unknown")).toBe(true);
    expect(r.env!.done).toBe(false);
  });
});
