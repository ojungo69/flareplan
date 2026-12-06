import { describe, expect, it } from "vitest";
import { type ObligationKind, obligationFile, obligationKey, obligationTemplate } from "../../src/rules/templates.ts";

const KINDS: ObligationKind[] = ["concurrent-claims", "duplicate-delivery", "batch-partial-failure", "propagation-measure"];
const SUBJECT = "kv.read-then-write:src/booking.ts#claimSlot";

describe("obligationTemplate", () => {
  it.each(KINDS)("%s: fills every placeholder and can never pass as written", (kind) => {
    const { file, content } = obligationTemplate(kind, { subject: SUBJECT, maxSeconds: 30 });
    expect(file).toBe(obligationFile(kind, SUBJECT));
    expect(file).toMatch(/^flareplan-tests\/[a-z0-9-]+\.test\.ts$/);
    expect(content).not.toContain("{{");
    expect(content).toContain(JSON.stringify(SUBJECT));
    // The skeleton throws until the agent replaces the TODO setup, so a fresh template is a failing test, not a fake pass.
    expect(content).toContain("notFilledIn()");
    expect(content).toContain("TODO");
    expect(content).toContain("FLAREPLAN_NEGATIVE_CONTROL");
  });

  it("puts the limit into the propagation template, null when there is none", () => {
    expect(obligationTemplate("propagation-measure", { subject: SUBJECT, maxSeconds: 30 }).content).toContain("MAX_SECONDS: number | null = 30;");
    expect(obligationTemplate("propagation-measure", { subject: SUBJECT }).content).toContain("MAX_SECONDS: number | null = null;");
  });

  it("refuses a subject that is not a code fact key, so no text can leave its string literal", () => {
    expect(() => obligationTemplate("concurrent-claims", { subject: 'x:a#b"; process.exit(1); //' })).toThrow();
    expect(() => obligationTemplate("concurrent-claims", { subject: "not a key" })).toThrow();
    expect(() => obligationTemplate("propagation-measure", { subject: SUBJECT, maxSeconds: Number.NaN })).toThrow();
  });

  it("gives different subjects different files and keys, even when their slugs collide", () => {
    const a = "queue.consumer:src/a-b.ts#q";
    const b = "queue.consumer:src/a_b.ts#q";
    expect(obligationFile("duplicate-delivery", a)).not.toBe(obligationFile("duplicate-delivery", b));
    expect(obligationKey("duplicate-delivery", a)).not.toBe(obligationKey("duplicate-delivery", b));
    expect(obligationKey("duplicate-delivery", a)).toMatch(/^[a-z0-9]+(-[a-z0-9]+){0,6}$/);
  });
});
