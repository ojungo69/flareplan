import { sha256Hex } from "../core/canonical.ts";
import { FlareplanError } from "../core/errors.ts";

export type ObligationKind = "concurrent-claims" | "duplicate-delivery" | "batch-partial-failure" | "propagation-measure";

export const OBLIGATION_KINDS: readonly ObligationKind[] = [
  "concurrent-claims",
  "duplicate-delivery",
  "batch-partial-failure",
  "propagation-measure",
];

export interface SubjectTemplateParts {
  tag: string;
  slug: string;
}

export interface TemplateParams {
  /** The code fact key the obligation is about, e.g. "kv.read-then-write:src/booking.ts#claimSlot". */
  subject: string;
  /** Required by propagation-measure: the requirement's limit in seconds, or null when it has none. */
  maxSeconds?: number | null;
}

const SUBJECT_RE = /^[a-z0-9.-]+:[^#\s]+#[A-Za-z0-9_$<>~.-]+$/;

/** Short stable ID of a subject (32 bits), so two subjects whose slugs collide still get different files and keys. */
function tag(subject: string): string {
  return sha256Hex(subject).slice(0, 8);
}

/** Computes the 8-hex-digit tag and normalized file slug once per subject. */
export function subjectTemplateParts(subject: string): SubjectTemplateParts {
  return {
    tag: tag(subject),
    slug: subject.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 40),
  };
}

export function obligationKeyFromTag(kind: ObligationKind, subjectTag: string): string {
  return `${kind}-${subjectTag}`;
}

export function obligationFileFromParts(kind: ObligationKind, parts: SubjectTemplateParts): string {
  return `flareplan-tests/${kind}-${parts.slug}-${parts.tag}.test.ts`;
}

/** The obligation key the template suggests. An obligation whose ID starts with OBL-<key>- is recognized as this proof. */
export function obligationKey(kind: ObligationKind, subject: string): string {
  return obligationKeyFromTag(kind, tag(subject));
}

export function obligationFile(kind: ObligationKind, subject: string): string {
  return obligationFileFromParts(kind, subjectTemplateParts(subject));
}

// Every template fails until the agent fills it in: a skeleton that passed would be a fake proof (spec §9.5).
// Placeholders are JSON literals, so no value from the repository can break out of a string.
// attest finds the one passing test through Vitest's JSON report, then checks the MAX_SECONDS guard in the file: a
// propagation measurement against a numeric limit needs a Vitest runner.
const runnerNote = (kind: ObligationKind, max: number | null) =>
  kind === "propagation-measure" && max !== null
    ? [
        "// Written for Vitest, which this measurement needs: attest finds the one passing test in Vitest's JSON report, then",
        "// checks the MAX_SECONDS guard in this file. Register a Vitest runner in config.json, with vitest installed.",
      ]
    : ["// Written for Vitest. For a node --test runner, import describe and it from node:test and check with node:assert."];

const header = (kind: ObligationKind, max: number | null) => [
  "",
  "// FlarePlan obligation template. Replace every TODO and keep this file at its path. Then, in the proposal, add it to",
  '// the "obligations" of the selected candidate: {"key": {{obligationKey}}, "level": {{level}}, "statement": "<what it proves>",',
  '// "test": {"runner": "<a runner in config.json>", "file": "<this path>"}, "negative_control": {"env": {}, "expect": "fail"}};',
  "// set decision.existing and decision.expect_revision to the decision ID and revision that review printed; and run",
  "// flareplan review again. That records the obligation (OBL-…) that flareplan attest runs.",
  ...runnerNote(kind, max),
  "// Negative control: flareplan attest runs this test a second time with FLAREPLAN_NEGATIVE_CONTROL=1 (it sets the",
  "// variable itself, so leave it out of negative_control.env). Then the setup must use a deliberately wrong",
  "// implementation so that this test FAILS. A test that also passes against the wrong implementation proves nothing.",
  'const NEGATIVE_CONTROL = process.env.FLAREPLAN_NEGATIVE_CONTROL === "1"; // use it in the TODO setup',
  "const SUBJECT: string = {{subject}};",
  "const notFilledIn = (): never => {",
  '  throw new Error("flareplan template: not filled in");',
  "};",
  "",
];

const BODY: Record<ObligationKind, string[]> = {
  "concurrent-claims": [
    "const CONCURRENCY = 20;",
    "",
    'describe("obligation: " + SUBJECT, () => {',
    '  it("lets exactly one of many concurrent claims for the same slot win", async () => {',
    "    // TODO: build the real implementation (the wrong one when NEGATIVE_CONTROL is true) and start CONCURRENCY claims at once.",
    "    const results: boolean[] = await Promise.all(Array.from({ length: CONCURRENCY }, async () => notFilledIn()));",
    "    expect(results.filter(Boolean)).toHaveLength(1);",
    "  });",
    "});",
  ],
  "duplicate-delivery": [
    'describe("obligation: " + SUBJECT, () => {',
    '  it("has the same effect when the same message is delivered twice", async () => {',
    "    // TODO: call the consumer twice with a batch holding the same message (the wrong implementation when NEGATIVE_CONTROL is true).",
    "    const effectsAfterFirst: number = notFilledIn();",
    "    const effectsAfterSecond: number = notFilledIn();",
    "    // An effect that never happens would also give equal counts, so the first delivery must have had one.",
    "    expect(effectsAfterFirst).toBeGreaterThan(0);",
    "    expect(effectsAfterSecond).toBe(effectsAfterFirst);",
    "  });",
    "});",
  ],
  "batch-partial-failure": [
    'describe("obligation: " + SUBJECT, () => {',
    '  it("acks the messages that worked and retries only the one that failed", async () => {',
    "    // TODO: run the consumer on a batch where one message fails (the wrong implementation when NEGATIVE_CONTROL is true).",
    "    const batch: string[] = notFilledIn(); // the ID of every message in the batch",
    "    const failed: string = notFilledIn(); // the ID of the message that fails",
    "    const retried: string[] = notFilledIn(); // the IDs the consumer retried",
    "    const acked: string[] = notFilledIn(); // the IDs the consumer acked",
    "    expect(batch).toContain(failed);",
    "    const succeeded = batch.filter((id) => id !== failed);",
    "    expect(succeeded.length).toBeGreaterThan(0);",
    "    expect(retried).toEqual([failed]);",
    "    expect([...acked].sort()).toEqual(succeeded.sort());",
    "  });",
    "});",
  ],
  "propagation-measure": [
    "const MAX_SECONDS: number | null = {{maxSeconds}};",
    "",
    'describe("obligation: " + SUBJECT, () => {',
    '  it("measures how long a flag change takes to be seen from another location", async () => {',
    "    // TODO: write the flag, then poll from a second location until the new value shows. Run it against the real service, not a mock.",
    "    // It reaches the real service, so it is level 2: attest runs it only with --allow-remote (use the token from the refusal's Action), which needs the user's explicit OK.",
    "    const seconds: number = notFilledIn();",
    "    if (MAX_SECONDS !== null && !(typeof seconds === 'number' && seconds >= 0 && seconds <= MAX_SECONDS)) throw new Error('propagation exceeded the limit or the measurement was invalid');",
    "  });",
    "});",
  ],
};

/** A test-file skeleton for a proof obligation (spec §9.3). It never passes as written. */
export function obligationTemplate(kind: ObligationKind, params: TemplateParams): { file: string; content: string } {
  if (!SUBJECT_RE.test(params.subject)) throw new FlareplanError("E_VALIDATION", { expected: "a code fact key", got: "invalid subject" });
  const max = params.maxSeconds;
  if (max !== undefined && max !== null && !Number.isFinite(max)) throw new FlareplanError("E_VALIDATION", { expected: "a finite number of seconds or null", got: "invalid maxSeconds" });
  const imports = kind === "propagation-measure" ? 'import { describe, it } from "vitest";' : 'import { describe, expect, it } from "vitest";';
  // A test against the real service is level 2, so attest runs it only with the user's OK; the other kinds are local.
  const level = kind === "propagation-measure" ? 2 : 1;
  const parts = subjectTemplateParts(params.subject);
  const values = { subject: params.subject, maxSeconds: max ?? null, obligationKey: obligationKeyFromTag(kind, parts.tag), level };
  const content = [imports, ...header(kind, max ?? null), ...BODY[kind], ""]
    .join("\n")
    // One pass with a replacer function: a string replacement would read `$'` or `$&` in the subject as a pattern, and a second pass would rewrite a placeholder spelled inside the subject.
    .replace(/\{\{(subject|maxSeconds|obligationKey|level)\}\}/g, (_, k: keyof typeof values) => JSON.stringify(values[k]));
  return { file: obligationFileFromParts(kind, parts), content };
}
