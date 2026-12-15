import { resolve } from "node:path";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import type { Untrusted } from "../core/schema/actions.ts";
import type { Decision } from "../core/schema/records.ts";
import { applyJudgments, buildPacket } from "../protocol/packet.ts";
import { checkAndWriteAdr, reviewProposal } from "../protocol/review.ts";
import type { MadrLang } from "../report/madr.ts";
import { renderSummary } from "../report/markdown.ts";
import { hasCountedFail } from "../rules/index.ts";
import { type Command, type CommandOutput, type Flags, runCommand, stateRootFor, summaryOf } from "./context.ts";
import { projectEvidenceUntrusted } from "../discover/project-catalog.ts";
import { problemResult, verifyLedger } from "./doctor.ts";

const USAGE = "flareplan review <proposal.json> [--rebase] | review --packet DEC-… | review --judgments <file> | review --adr DEC-…";
const LANGS = ["en", "ja"];

function langOf(flags: Flags): MadrLang {
  const lang = flags.lang ?? "en";
  if (lang !== "en" && lang !== "ja") throw new FlareplanError("E_VALIDATION", { path: "--lang", expected: "en or ja", got: String(lang), allowed: LANGS, did_you_mean: didYouMean(String(lang), LANGS) });
  return lang;
}

// Exactly these fields: callers compare this first result across runs.
const decisionResult = ({ id, revision, inputs_digest, status, review: state }: Decision) => ({ decision: { id, revision, inputs_digest, status, review: state } });

/** flareplan review: record and check a proposal, hand out review packets, take the agent's judgments, or regenerate an ADR (spec §9.4, §13.1). */
export const review: Command = (argv, ctx) =>
  runCommand(ctx, "review", argv, { strict: "boolean", rebase: "boolean", packet: "string", judgments: "string", adr: "string", lang: "string" }, async ({ flags, positionals }) => {
    const packet = typeof flags.packet === "string";
    const judgments = typeof flags.judgments === "string";
    const adrOnly = typeof flags.adr === "string";
    const proposal = positionals.length === 1;
    if ([packet, judgments, adrOnly, proposal].filter(Boolean).length !== 1 || positionals.length > 1 || (flags.rebase === true && !proposal)) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: USAGE, got: positionals.join(" ") || "missing" });
    }
    const lang = langOf(flags);
    const root = await stateRootFor(flags, ctx);

    if (adrOnly) {
      const id = assertId(flags.adr as string, "DEC");
      const { problems, records } = await verifyLedger(root);
      const broken = problems.find((p) => p.problem === "bad_schema" || p.problem === "bad_id" || p.problem === "unreadable" || p.problem === "missing_event" || p.problem === "out_of_band_edit");
      if (broken) {
        throw new FlareplanError("E_VALIDATION", {
          path: broken.path,
          expected: "a verified ledger (run flareplan doctor)",
          got: broken.problem,
          fix: problemResult(broken.problem, broken.path).actions[0],
        });
      }
      const m = await loadModel(root, {
        now: ctx.now,
        ...(records ? { preloaded: { decisions: records.Decision, facts: records.SourceFact } } : {}),
      });
      const d = m.decisions.find((x) => x.id === id);
      if (!d) {
        const ids = m.decisions.map((x) => x.id);
        throw new FlareplanError("E_NOT_FOUND", { path: id, expected: "an existing decision ID", allowed: ids, did_you_mean: didYouMean(id, ids) });
      }
      const { adr } = await checkAndWriteAdr(root, m, d, flags.lang === undefined ? "keep" : lang, { strictRevision: true });
      return {
        parts: {
          results: [decisionResult(d), { adr }],
          actions: [],
          errors: [],
          summary: `${d.id}: wrote ${adr}`,
        },
      };
    }

    if (packet) {
      const id = assertId(flags.packet as string, "DEC");
      const m = await loadModel(root, { now: ctx.now });
      const d = m.decisions.find((x) => x.id === id);
      if (!d) {
        const ids = m.decisions.map((x) => x.id);
        throw new FlareplanError("E_NOT_FOUND", { path: id, expected: "an existing decision ID", allowed: ids, did_you_mean: didYouMean(id, ids) });
      }
      const packets = d.candidates.map((c) => buildPacket(d, c.key, m));
      // Quotes and headings are third-party text: they stay inside the packet data and are listed in untrusted[] (spec §13.2).
      const untrusted: Untrusted[] = packets.flatMap((p) =>
        p.packet.facts.flatMap((f) => !("quote" in f) ? [] : [
          ...(typeof f.quote === "string" ? [{ source: `${p.id}:${f.id}`, provenance: "documented" as const, text: f.quote }] : []),
          ...(typeof f.section === "string" && f.section !== "" ? [{ source: `${p.id}:${f.id}#section`, provenance: "documented" as const, text: f.section }] : []),
        ]),
      );
      untrusted.push(...projectEvidenceUntrusted(packets.flatMap(p => p.packet.project_evidence ?? [])));
      return {
        parts: {
          results: packets.map((p) => ({ packet: p.packet, response_schema: p.responseSchema, respond_with: ["flareplan", "review", "--judgments", "<file>"] })),
          actions: [],
          errors: [],
          untrusted,
          summary: `${d.id}: ${packets.length} packets, one per candidate`,
        },
      };
    }

    const reviewed = judgments
      ? await applyJudgments(root, resolve(ctx.cwd, flags.judgments as string), ctx.now, lang)
      : await reviewProposal(root, resolve(ctx.cwd, positionals[0]!), { now: ctx.now, rebase: flags.rebase === true, lang });
    return reviewedOutput(reviewed, flags.strict === true);
  });

export function reviewedOutput(
  reviewed: Awaited<ReturnType<typeof reviewProposal>> | Awaited<ReturnType<typeof applyJudgments>>,
  strict = false,
): CommandOutput {
  const { decision, results, actions, untrusted, adr } = reviewed;
  // The agent's inference and FlarePlan's checks stay apart (spec §9.4 step 4).
  const judged = "current" in reviewed
    ? [{ judgments: reviewed.current.map((j, index) => ({
        about: j.about, verdict: j.verdict, effective_verdict: j.accepted ? j.verdict : "insufficient",
        accepted: j.accepted, reason: j.reason, by: "agent", provenance: "inferred",
        ...(decision.judgments[index]!.accepted && !j.accepted ? { accepted_when_recorded: true } : {}),
      })) }]
    : [];
  // "not_found": nothing was compared, which is not the same as "unchanged".
  const base = "base" in reviewed ? [{ proposal_base: reviewed.base }] : [];
  return {
    parts: {
      results: [decisionResult(decision), ...judged, ...base, { adr }, ...results],
      actions,
      errors: [],
      untrusted,
      summary: summaryOf(results, actions, `${decision.id}: `),
      failed: hasCountedFail(results, strict),
    },
    render: renderSummary,
  };
}
