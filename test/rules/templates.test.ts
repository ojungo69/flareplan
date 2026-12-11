import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { makeId } from "../../src/core/ids.ts";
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

  // attest sets the variable itself on the control run, and refuses a record that lists it in negative_control.env; an
  // agent reading "with FLAREPLAN_NEGATIVE_CONTROL=1" registered it there (found running the published package).
  it.each(KINDS)("%s: says attest sets the negative-control variable itself, so the record leaves it out", (kind) => {
    const { content } = obligationTemplate(kind, { subject: SUBJECT });
    expect(content).toContain("flareplan attest runs this test a second time with FLAREPLAN_NEGATIVE_CONTROL=1");
    expect(content).toContain("leave it out of negative_control.env");
  });

  // The skeleton imports Vitest; with only a `node --test` runner configured, an agent had to guess how to adapt it.
  it.each(KINDS)("%s: says it is written for Vitest, and how to run it with node --test", (kind) => {
    const { content } = obligationTemplate(kind, { subject: SUBJECT });
    expect(content).toContain("Written for Vitest. For a node --test runner, import describe and it from node:test");
  });

  it("does not send a propagation measurement against a numeric limit to node --test", () => {
    // attest reads the measured bound only from Vitest's JSON report, and needs it when there is a limit to check.
    const { content } = obligationTemplate("propagation-measure", { subject: SUBJECT, maxSeconds: 30 });
    expect(content).toContain("Written for Vitest, which this measurement needs");
    expect(content).toContain("Register a Vitest runner in config.json");
    expect(content).not.toContain("node --test");
  });

  // The header's registration example carries the level attest checks: a test against the real service is level 2,
  // so attest runs it only with --allow-remote, which needs the user's OK; the other kinds are local tests.
  it.each(KINDS)("%s: registers at the level its test needs", (kind) => {
    const { content } = obligationTemplate(kind, { subject: SUBJECT });
    expect(content).toContain(kind === "propagation-measure" ? '"level": 2' : '"level": 1');
    if (kind === "propagation-measure") expect(content).toContain("--allow-remote");
  });

  // The refusal's Action passes a token (decision 20); a person may still type the obligation ID.
  it("says the propagation test runs only with --allow-remote, pointing at the token from attest's refusal", () => {
    const { content } = obligationTemplate("propagation-measure", { subject: SUBJECT });
    expect(content).toContain("attest runs it only with --allow-remote (use the token from the refusal's Action), which needs the user's explicit OK");
    expect(content).not.toContain("--allow-remote OBL-");
  });

  it("puts the limit into the propagation template, null when there is none", () => {
    expect(obligationTemplate("propagation-measure", { subject: SUBJECT, maxSeconds: 30 }).content).toContain("MAX_SECONDS: number | null = 30;");
    expect(obligationTemplate("propagation-measure", { subject: SUBJECT }).content).toContain("MAX_SECONDS: number | null = null;");
  });

  it("puts a subject with $ patterns into its literal as written", () => {
    const subject = "kv.op:src/a$'b$&c.ts#f$g$$";
    const { content } = obligationTemplate("duplicate-delivery", { subject });
    expect(content).toContain(`const SUBJECT: string = ${JSON.stringify(subject)};`);
    expect(content.match(/const SUBJECT/g)).toHaveLength(1);
    expect(content).not.toContain("{{");
  });

  it("makes the duplicate-delivery template require that the effect happened", () => {
    expect(obligationTemplate("duplicate-delivery", { subject: SUBJECT }).content).toContain("expect(effectsAfterFirst).toBeGreaterThan(0);");
  });

  it("makes the batch template check which message was retried and which were acked", () => {
    const { content } = obligationTemplate("batch-partial-failure", { subject: SUBJECT });
    expect(content).toContain("expect(retried).toEqual([failed]);");
    expect(content).toContain("batch.filter((id) => id !== failed)");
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

  // A 16-bit tag collides for about 7% of 100 subjects; 32 bits make one proof matching another subject negligible.
  it("tags a subject with 8 hex digits, within the key and ID limits", () => {
    const key = obligationKey("batch-partial-failure", SUBJECT);
    expect(key).toMatch(/^batch-partial-failure-[0-9a-f]{8}$/);
    expect(makeId("OBL", key, "x").length).toBeLessThanOrEqual(80);
  });

  // The walker never keys a file whose path holds whitespace (walk.ts), and the subject grammar is the CodeKey one.
  it("accepts a code key whose path is not ASCII", () => {
    const subject = "queue.consumer:src/予約.ts#queue";
    expect(obligationTemplate("duplicate-delivery", { subject }).file).toMatch(/^flareplan-tests\/duplicate-delivery-[a-z0-9-]+\.test\.ts$/);
  });

  it("writes a subject that holds a placeholder as given", () => {
    const subject = "queue.consumer:src/{{maxSeconds}}.ts#queue";
    const { content } = obligationTemplate("propagation-measure", { subject, maxSeconds: 30 });
    expect(content).toContain(`const SUBJECT: string = ${JSON.stringify(subject)};`);
    expect(content).toContain("MAX_SECONDS: number | null = 30;");
  });
});

it.each([
  [["failed"], "failed", ["failed"], []],
  [["success"], "failed", ["failed"], ["success"]],
])("rejects a partial-failure batch without both outcomes (%j)", (batch, failed, retried, acked) => {
  const { content } = obligationTemplate("batch-partial-failure", { subject: SUBJECT });
  const inputs = [batch, failed, retried, acked];
  const filled = content.replace(/^import .*;$/m, "").replace(/notFilledIn\(\)/g, () => JSON.stringify(inputs.shift()));
  const code = stripTypeScriptTypes(filled);
  const execute = async () => {
    let outcome: Promise<void> | undefined;
    runInNewContext(code, {
      expect,
      process: { env: {} },
      describe: (_: string, fn: () => void) => fn(),
      it: (_: string, fn: () => Promise<void>) => { outcome = fn(); },
    });
    await outcome;
  };
  return expect(execute()).rejects.toThrow();
});
