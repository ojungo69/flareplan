import { FlareplanError } from "../core/errors.ts";
import { containsHomePath } from "../core/paths.ts";
import type { Untrusted } from "../core/schema/actions.ts";
import { type AttestOutcome, attest as attestObligation, errorText, followUp, RemoteBindingRefusal, remoteAllowedUntrusted, testLabel } from "../protocol/attest.ts";
import { refreshAdr } from "../protocol/review.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const USAGE = "flareplan attest <OBL-…> [--allow-remote <binding|OBL-…|token>[,…]]";

/** flareplan attest OBL: runs the obligation's registered test and records the run (spec §9.5). CLI only, never MCP. */
export const attest: Command = (argv, ctx) =>
  runCommand(ctx, "attest", argv, { "allow-remote": "string" }, async ({ flags, positionals }) => {
    if (positionals.length !== 1) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: USAGE, got: positionals.join(" ") || "missing" });
    const id = positionals[0]!;
    const allow = flags["allow-remote"];
    // One comma-separated value: a repeated flag keeps only its last value.
    const allowRemote = typeof allow === "string" ? allow.split(",").map((s) => s.trim()).filter((s) => s !== "") : [];
    const root = await stateRootFor(flags, ctx);
    let out: AttestOutcome;
    try {
      out = await attestObligation(root, id, { now: ctx.now, allowRemote, exec: ctx.exec });
    } catch (e) {
      // Thrown errors lose untrusted[]; the resources a remote binding would reach are listed there.
      if (!(e instanceof RemoteBindingRefusal)) throw e;
      return { parts: { results: [], actions: [], errors: [...e.infos], untrusted: e.untrusted, summary: `${id}: not run; ${e.infos.length} error item(s)` } };
    }
    const adr = await refreshAdr(root, out.decision, ctx.now);
    const o = out.obligation;
    const run = o.last_run!;
    const label = testLabel(o);
    const control =
      run.negative_control === "failed_as_expected" ? "negative control failed as expected" : `negative control ${run.negative_control}${out.control_reason ? ` (${out.control_reason})` : ""}`;
    const head = o.status === "passed" ? `passed, ${o.strength}`
      : o.status === "open"
        ? out.stale_deps ? "run passed, open (cited code changed; re-review required)"
          : out.scan_gaps ? "run passed, open (code scan incomplete)"
          : "inconclusive (the file Vitest ran could not be identified)"
      : `failed (${out.reason})`;
    const uniqueGaps = out.scan_gaps ? [...new Set(out.scan_gaps)] : [];
    const missingDeps = out.stale_deps ? [...new Set(out.stale_deps.missing)] : [];
    const changedDeps = out.stale_deps ? [...new Set(out.stale_deps.changed)] : [];
    const untrusted: Untrusted[] = [
      ...uniqueGaps.flatMap((g, i) =>
        containsHomePath(g) ? [] : [{ source: `${out.decision.id}#scan_gaps[${i}]`, provenance: "observed" as const, text: errorText(g) }],
      ),
      ...missingDeps.flatMap((p, i) =>
        containsHomePath(p) ? [] : [{ source: `${out.decision.id}#stale_deps.missing[${i}]`, provenance: "observed" as const, text: errorText(p) }],
      ),
      ...changedDeps.flatMap((p, i) =>
        containsHomePath(p) ? [] : [{ source: `${out.decision.id}#stale_deps.changed[${i}]`, provenance: "observed" as const, text: errorText(p) }],
      ),
      ...(out.code_untrusted ?? []),
      // The summary and the record show the binding names the run was allowed to reach.
      ...remoteAllowedUntrusted(o.id, run.remote_allowed),
    ];
    return {
      parts: {
        results: [{
          obligation: o,
          decision: { id: out.decision.id, revision: out.decision.revision },
          reason: out.reason,
          control_reason: out.control_reason,
          ...(missingDeps.length > 0 || changedDeps.length > 0
            ? { stale_dep_counts: { missing: missingDeps.length, changed: changedDeps.length } }
            : {}),
          ...(uniqueGaps.length > 0 ? { scan_gap_count: uniqueGaps.length } : {}),
          test_label: label,
          ran_here: true,
          adr,
        }],
        actions: followUp(out),
        errors: [],
        ...(untrusted.length > 0 ? { untrusted: [...new Map(untrusted.map((u) => [`${u.source}\0${u.text}`, u])).values()] } : {}),
        summary: `${o.id}: ${head}; ${run.tests_counted} tests counted; ${control}; test ${label}${run.remote_allowed?.length ? `; allowed by --allow-remote (reached: ${run.remote_allowed.join(",")})` : ""}`.slice(0, 300),
        failed: o.status === "failed",
      },
    };
  });
