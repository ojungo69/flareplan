import { describe, expect, it } from "vitest";
import { makeId } from "../../src/core/ids.ts";
import type { CodeFact } from "../../src/core/schema/code.ts";
import type { Digest } from "../../src/core/schema/common.ts";
import type { Model } from "../../src/core/schema/model.ts";
import type { Decision, Obligation } from "../../src/core/schema/records.ts";
import { d1CheckThenAct } from "../../src/rules/d1-check-then-act.ts";
import {
  depsDigest,
  goneNotSelectedCode,
  obligationCurrent,
  staleCodeDeps,
  withProof as applyProof,
} from "../../src/rules/heuristic-support.ts";
import { kvAtomicRequirement } from "../../src/rules/kv-atomic-requirement.ts";
import { kvFlagPropagation } from "../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../src/rules/queues-batch-redelivery.ts";
import { queuesIdempotency } from "../../src/rules/queues-idempotency.ts";
import {
  OBLIGATION_KINDS,
  type ObligationKind,
  obligationFile,
  obligationFileFromParts,
  obligationKey,
  obligationKeyFromTag,
  subjectTemplateParts,
} from "../../src/rules/templates.ts";
import type { Rule } from "../../src/rules/types.ts";
import { heuristicModel, withProof } from "./heuristic-model.ts";

const sha = (n: number): Digest => `sha256:${n.toString(16).padStart(64, "0")}`;

describe("shared subject template parts", () => {
  it("produces identical keys and files across all obligation kinds", () => {
    const subjects = [
      "kv.read-then-write:src/booking.ts#claimSlot",
      "queue.consumer:src/a-b.ts#q",
      "queue.consumer:src/a_b.ts#q",
      "d1.check-then-act:src/very/deep/path/with/many/segments/handler.ts#reserve",
    ];
    for (const subject of subjects) {
      const parts = subjectTemplateParts(subject);
      for (const kind of OBLIGATION_KINDS) {
        expect(obligationKeyFromTag(kind, parts.tag)).toBe(obligationKey(kind, subject));
        expect(obligationFileFromParts(kind, parts)).toBe(obligationFile(kind, subject));
      }
    }
  });
});

describe("indexed proof matching across all five proof-backed heuristic rules", () => {
  const cases: { name: string; fixture: string; rule: Rule; kind: ObligationKind; maxSeconds?: number; expectedStatus: "pass" | "fail" | "unknown" }[] = [
    { name: "d1.check-then-act", fixture: "d1-race-linked", rule: d1CheckThenAct, kind: "concurrent-claims", expectedStatus: "pass" },
    { name: "queues.idempotency", fixture: "notify-queue", rule: queuesIdempotency, kind: "duplicate-delivery", expectedStatus: "pass" },
    { name: "queues.batch-redelivery", fixture: "notify-queue", rule: queuesBatchRedelivery, kind: "batch-partial-failure", expectedStatus: "pass" },
    { name: "kv.flag-propagation", fixture: "flag-short", rule: kvFlagPropagation, kind: "propagation-measure", maxSeconds: 30, expectedStatus: "fail" },
    { name: "kv.atomic-requirement", fixture: "kv-booking-unlinked", rule: kvAtomicRequirement, kind: "concurrent-claims", expectedStatus: "unknown" },
  ];

  it.each(cases)("$name recognizes proof when matched by prefix, file, or both", ({ fixture, rule, kind, maxSeconds, expectedStatus }) => {
    const raw = heuristicModel(fixture);
    const initial = rule.evaluate(raw);
    expect(initial.length).toBeGreaterThan(0);
    const subject = initial[0]!.subject;
    const subjectFile = subject.slice(subject.indexOf(":") + 1, subject.lastIndexOf("#"));
    const base: Model = raw.code.files.some((f) => f.path === subjectFile)
      ? raw
      : { ...raw, code: { ...raw.code, files: [...raw.code.files, { path: subjectFile, digest: sha(500) }] } };

    // Match by both prefix and file (dual-key match)
    const bothModel = withProof(base, { kind, subject, maxSeconds });
    const bothRes = rule.evaluate(bothModel).find((r) => r.subject === subject)!;
    expect(bothRes.status).toBe(expectedStatus);
    expect(bothRes.actions.some((a) => a.why.template === "obligation_missing")).toBe(false);
    expect(obligationCurrent(bothModel, bothModel.decisions[0]!, bothModel.decisions[0]!.obligations[0]!)).toEqual({ current: true });

    // Match by prefix only (custom test file)
    const prefixOnlyDecision: Decision = {
      ...bothModel.decisions[0]!,
      obligations: [
        {
          ...bothModel.decisions[0]!.obligations[0]!,
          test: { ...bothModel.decisions[0]!.obligations[0]!.test, file: "tests/custom-proof.test.ts" },
        },
      ],
    };
    const prefixOnlyCode = {
      ...bothModel.code,
      files: [...bothModel.code.files, { path: "tests/custom-proof.test.ts", digest: prefixOnlyDecision.obligations[0]!.test.file_digest }],
    };
    const prefixOnlyModel: Model = { ...bothModel, code: prefixOnlyCode, decisions: [prefixOnlyDecision] };
    const prefixDigest = depsDigest(prefixOnlyModel, prefixOnlyDecision)!;
    prefixOnlyDecision.obligations[0]!.last_run = { ...prefixOnlyDecision.obligations[0]!.last_run!, code_digest: prefixDigest };
    const prefixRes = rule.evaluate(prefixOnlyModel).find((r) => r.subject === subject)!;
    expect(prefixRes.status).toBe(expectedStatus);
    expect(prefixRes.actions.some((a) => a.why.template === "obligation_missing")).toBe(false);
    expect(obligationCurrent(prefixOnlyModel, prefixOnlyDecision, prefixOnlyDecision.obligations[0]!)).toEqual({ current: true });

    // Match by file only (custom obligation ID)
    const fileOnlyDecision: Decision = {
      ...bothModel.decisions[0]!,
      obligations: [
        {
          ...bothModel.decisions[0]!.obligations[0]!,
          id: makeId("OBL", "custom-key", "x"),
        },
      ],
    };
    const fileOnlyModel: Model = { ...bothModel, decisions: [fileOnlyDecision] };
    const fileRes = rule.evaluate(fileOnlyModel).find((r) => r.subject === subject)!;
    expect(fileRes.status).toBe(expectedStatus);
    expect(fileRes.actions.some((a) => a.why.template === "obligation_missing")).toBe(false);
    expect(obligationCurrent(fileOnlyModel, fileOnlyDecision, fileOnlyDecision.obligations[0]!)).toEqual({ current: true });
  });
});

describe("ordering, deduplication, and tie-breaking", () => {
  it("preserves (decisionIndex, obligationIndex) order when multiple obligations match via different keys", () => {
    const base = heuristicModel("notify-queue");
    const subject = base.code.facts[0]!.key;
    const m = withProof(base, { kind: "duplicate-delivery", subject });
    const d0 = m.decisions[0]!;
    const ob0 = d0.obligations[0]!;

    // First obligation matches by file only; second matches by prefix only; third matches by both.
    const obFirst: Obligation = { ...ob0, id: makeId("OBL", "first-by-file", "1") };
    const obSecond: Obligation = {
      ...ob0,
      id: makeId("OBL", obligationKey("duplicate-delivery", subject), "2"),
      test: { ...ob0.test, file: "tests/second-by-prefix.test.ts" },
    };
    const obThird: Obligation = { ...ob0, id: makeId("OBL", obligationKey("duplicate-delivery", subject), "3") };

    const code = {
      ...m.code,
      files: [...m.code.files, { path: "tests/second-by-prefix.test.ts", digest: obSecond.test.file_digest }],
    };
    const dA: Decision = { ...d0, id: "DEC-a-0001", obligations: [obFirst, obSecond] };
    const dB: Decision = { ...d0, id: "DEC-b-0002", obligations: [obThird] };
    const model: Model = { ...m, code, decisions: [dA, dB] };
    const dig = depsDigest(model, dA)!;
    for (const o of [obFirst, obSecond, obThird]) {
      o.last_run = { ...o.last_run!, code_digest: dig };
    }

    const res = applyProof(queuesIdempotency, model, {
      kind: "duplicate-delivery",
      subject,
      status: "unknown",
      severity: "high",
      message: "test",
      evidence: [],
      scope: { examined: [], not_examined: [] },
    });
    expect(res.status).toBe("pass");
    // obFirst (decision 0, obligation 0) must win tie-breaking even though it only matched by file.
    expect(res.evidence).toContainEqual(expect.objectContaining({ type: "test", obligation: obFirst.id }));

    // A later failing obligation in decision 1 still outranks earlier passes via ORDER.
    const obFailed: Obligation = {
      ...obThird,
      status: "failed",
      last_run: { ...obThird.last_run!, exit_code: 1 },
    };
    const dBFailed: Decision = { ...dB, obligations: [obFailed] };
    const modelFailed: Model = { ...model, decisions: [dA, dBFailed] };
    const resFailed = applyProof(queuesIdempotency, modelFailed, {
      kind: "duplicate-delivery",
      subject,
      status: "unknown",
      severity: "high",
      message: "test",
      evidence: [],
      scope: { examined: [], not_examined: [] },
    });
    expect(resFailed.status).toBe("fail");
    expect(resFailed.evidence).toContainEqual(expect.objectContaining({ type: "test", obligation: obFailed.id }));
  });

  it("preserves propagation-measure tie-breaking for reviewed_by_human and coversLimit", () => {
    const raw = heuristicModel("flag-short");
    const subject = raw.code.facts[0]!.key;
    const base: Model = { ...raw, code: { ...raw.code, files: [...raw.code.files, { path: "src/flags.ts", digest: sha(501) }] } };
    const m = withProof(base, { kind: "propagation-measure", subject, maxSeconds: 5, reviewedByHuman: false });
    const d0 = m.decisions[0]!;
    const obUnreviewed = d0.obligations[0]!;
    const obReviewed: Obligation = {
      ...obUnreviewed,
      id: makeId("OBL", obligationKey("propagation-measure", subject), "rev"),
      reviewed_by_human: true,
    };
    const d1: Decision = { ...d0, id: "DEC-rev-0002", obligations: [obReviewed] };
    const model: Model = { ...m, decisions: [d0, d1] };

    const res = applyProof(kvFlagPropagation, model, {
      kind: "propagation-measure",
      subject,
      maxSeconds: 5,
      status: "unknown",
      severity: "high",
      message: "test",
      evidence: [],
      scope: { examined: [], not_examined: [] },
    });
    expect(res.status).toBe("pass");
    expect(res.evidence).toContainEqual(expect.objectContaining({ type: "test", obligation: obReviewed.id }));
  });

  it("preserves code.facts order in provenSubjects when prefix and file match different facts", () => {
    const base = heuristicModel("notify-queue");
    const f0: CodeFact = base.code.facts[0]!;
    const f1: CodeFact = {
      ...f0,
      key: "queue.consumer:src/second.ts#queue2",
    } as CodeFact;
    const m = withProof(base, { kind: "duplicate-delivery", subject: f0.key, recorded: null });
    const d0 = m.decisions[0]!;
    // id matches f1 (index 1), test.file matches f0 (index 0); neither is cited in d0.deps.code.
    const obCross: Obligation = {
      ...d0.obligations[0]!,
      id: makeId("OBL", obligationKey("duplicate-delivery", f1.key), "cross"),
      test: { ...d0.obligations[0]!.test, file: obligationFile("duplicate-delivery", f0.key) },
    };
    const code = {
      ...m.code,
      facts: [f0, f1],
      files: [...m.code.files, { path: "src/second.ts", digest: sha(99) }],
    };
    const d: Decision = { ...d0, obligations: [obCross], deps: { ...d0.deps, code: {} } };
    const model: Model = { ...m, code, decisions: [d] };

    const fresh = obligationCurrent(model, d, obCross);
    expect(fresh).toEqual({ current: false, reason: "uncited", subject: f0.key });
  });

  it("returns current when obligation matches neither template prefix nor template file", () => {
    const base = heuristicModel("notify-queue");
    const subject = base.code.facts[0]!.key;
    const m = withProof(base, { kind: "duplicate-delivery", subject, recorded: null });
    const d0 = m.decisions[0]!;
    const obCustom: Obligation = {
      ...d0.obligations[0]!,
      id: makeId("OBL", "custom-non-template", "1"),
      test: { ...d0.obligations[0]!.test, file: "tests/non-template.test.ts" },
    };
    const code = {
      ...m.code,
      files: [...m.code.files, { path: "tests/non-template.test.ts", digest: obCustom.test.file_digest }],
    };
    const d: Decision = { ...d0, obligations: [obCustom], deps: { ...d0.deps, code: {} } };
    const model: Model = { ...m, code, decisions: [d] };
    obCustom.last_run = { ...obCustom.last_run!, code_digest: depsDigest(model, d)! };

    expect(obligationCurrent(model, d, obCustom)).toEqual({ current: true });
  });
});

describe("dependency cache safety, defensive copies, and overrides", () => {
  it("returns defensive copies from goneNotSelectedCode and staleCodeDeps", () => {
    const base = heuristicModel("notify-queue");
    const subject = base.code.facts[0]!.key;
    const m = withProof(base, { kind: "duplicate-delivery", subject });
    const d0 = m.decisions[0]!;
    const goneKey = "queue.consumer:src/removed-alt.ts#oldFn";
    const changedKey = "queue.consumer:src/changed.ts#fn";
    const missingKey = "queue.consumer:src/missing.ts#fn";

    const d: Decision = {
      ...d0,
      candidates: [
        { key: "c1", kind: "status-quo", title: "selected", products: [], claims: [] },
        {
          key: "c2",
          kind: "new-service",
          title: "not selected",
          products: [],
          claims: [
            {
              about: "REQ-x",
              verdict: "supports",
              text: "old",
              evidence: [{ code: goneKey }],
              by: "agent",
              provenance: "inferred",
            },
          ],
        },
      ],
      deps: {
        ...d0.deps,
        code: {
          ...d0.deps.code,
          [goneKey]: sha(77),
          [changedKey]: sha(88),
          [missingKey]: sha(89),
        },
      },
    };
    const code = {
      ...m.code,
      files: [...m.code.files, { path: "src/changed.ts", digest: sha(90) }],
    };
    const model: Model = { ...m, code, decisions: [d] };

    const gone1 = goneNotSelectedCode(model, d);
    expect([...gone1]).toEqual([goneKey]);
    gone1.add("tampered:src/x.ts#y");
    expect([...goneNotSelectedCode(model, d)]).toEqual([goneKey]);

    const stale1 = staleCodeDeps(model, d);
    expect(stale1).toEqual({ missing: ["src/missing.ts"], changed: ["src/changed.ts"], unexamined: [] });
    stale1.missing.push("tampered.ts");
    stale1.changed.length = 0;
    stale1.unexamined.push("tampered2.ts");
    expect(staleCodeDeps(model, d)).toEqual({ missing: ["src/missing.ts"], changed: ["src/changed.ts"], unexamined: [] });

    // Explicit `gone` override bypasses cached staleDeps without corrupting the cache.
    const overridden = staleCodeDeps(model, d, new Set([goneKey, missingKey]));
    expect(overridden).toEqual({ missing: [], changed: ["src/changed.ts"], unexamined: [] });
    expect(staleCodeDeps(model, d)).toEqual({ missing: ["src/missing.ts"], changed: ["src/changed.ts"], unexamined: [] });
  });

  it("handles models without code snapshots safely", () => {
    const base = heuristicModel("notify-queue");
    const subject = base.code.facts[0]!.key;
    const m = withProof(base, { kind: "duplicate-delivery", subject });
    const d = m.decisions[0]!;
    const o = d.obligations[0]!;
    const stubModel = { ...m, code: undefined } as unknown as Model;

    expect(goneNotSelectedCode(stubModel, d)).toEqual(new Set());
    expect(staleCodeDeps(stubModel, d)).toEqual({ missing: [], changed: [], unexamined: [] });
    expect(obligationCurrent(stubModel, d, o)).toEqual({ current: true });
  });
});
