import { addSuppression, migrateSuppressions } from "../changes/suppress.ts";
import { makeAction } from "../core/actions.ts";
import { knownAccountHashes, loadModel } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { showsHomePath } from "../core/paths.ts";
import { cleanStoredReason, redactField } from "../core/redact.ts";
import { UNSAFE_CHARS } from "../core/schema/common.ts";
import { requireTty } from "../protocol/human.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);
const HIDDEN = new RegExp(`[${UNSAFE_CHARS}]`, "gu");

/** Both writing and reauthorizing suppressions require a terminal (spec §12, §13.1). */
export const suppress: Command = (argv, ctx) =>
  runCommand(ctx, "suppress", argv, { decision: "string", fact: "string", reason: "string", until: "string", "until-fact-changes": "boolean", "confirm-digest": "string" }, async ({ flags, positionals, known }) => {
    const [verb] = positionals;
    if (positionals.length !== 1 || (verb !== "add" && verb !== "migrate")) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "suppress add or suppress migrate", allowed: ["add", "migrate"] });
    }
    requireTty(`suppress ${verb}`);
    const confirm = str(flags["confirm-digest"]);
    if (verb === "add" && confirm !== undefined) throw new FlareplanError("E_VALIDATION", { path: "--confirm-digest", expected: "suppress migrate" });
    if (verb === "migrate" && ["decision", "fact", "reason", "until", "until-fact-changes"].some((flag) => flags[flag] !== undefined)) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "suppress migrate [--confirm-digest <digest>]" });
    }
    const root = await stateRootFor(flags, ctx);
    if (verb === "migrate") {
      const { digest, entries, sealed } = await migrateSuppressions(root, ctx.now, confirm);
      const results = [{ sealed, digest, entries: entries.length }];
      if (sealed) return { parts: { results, actions: [], errors: [], summary: `locally confirmed suppressions: ${entries.length}` } };
      const scope = ["repo", "state-dir"].flatMap((flag) => {
        const value = flags[flag];
        if (typeof value !== "string") return [];
        return [showsHomePath(value, ".") ? `--${flag}=<the original --${flag} value>` : `--${flag}=${value}`];
      });
      const actions = [makeAction("suppressions.confirm", {
        kind: "resolve_conflict", actor: "user", blocking: ["suppressions.json"], template: "suppress.confirm_migration",
        argv: ["suppress", "migrate", "--confirm-digest", digest, ...scope],
        doneWhen: "the user has reviewed these entries and confirmed this digest at a terminal",
      })];
      const reasonOpts = { accountIds: known.accountIds, accountHashes: await knownAccountHashes(root) };
      const untrusted = entries.flatMap((entry, i) => {
        const cleaned = cleanStoredReason(redactField(entry.reason, known), reasonOpts);
        // Keep harmless whitespace and visible escapes in the preview of the exact file being confirmed.
        const reason = cleaned === entry.reason.replace(HIDDEN, "").replace(/\s+/g, " ").trim() ? entry.reason : cleaned;
        const preview = JSON.stringify({ ...entry, reason }, (_, value: unknown) => typeof value === "string" ? redactField(value, known) : value);
        const visible = preview.replace(HIDDEN, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
        return (visible.match(/.{1,140}/gu) ?? []).map((text, j) => ({ source: `suppressions.json entry ${i + 1} part ${j + 1}`, provenance: "observed" as const, text }));
      });
      return { parts: { results, actions, errors: [], untrusted, summary: `review ${entries.length} suppression entries before confirming their digest` } };
    }
    const model = await loadModel(root, { now: ctx.now, account: null });
    const s = await addSuppression(
      root,
      { decision: str(flags.decision), fact: str(flags.fact), reason: str(flags.reason), until: str(flags.until), untilFactChanges: flags["until-fact-changes"] === true },
      model,
      ctx.now,
      { accountIds: known.accountIds, accountHashes: await knownAccountHashes(root, model.config) },
    );
    return { parts: { results: [s], actions: [], errors: [], summary: `suppressed until ${s.expires_at}` } };
  });
