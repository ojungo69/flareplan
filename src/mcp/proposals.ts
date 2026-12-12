import * as z from "zod";
import { reviewedOutput } from "../commands/review.ts";
import { digestText } from "../core/canonical.ts";
import { loadModel } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { cleanOrphanPublishLink, readFileCapped, safePath, type StateRoot } from "../core/paths.ts";
import { CodeKey, DecId, Digest, Key, ReqId, SfId } from "../core/schema/common.ts";
import { isProductId } from "../discover/product-id.ts";
import { CandidateKind, Verdict } from "../core/schema/inputs.ts";
import { MAX_PROPOSAL_BYTES, proposalFile, validateProposal } from "../protocol/proposal.ts";
import { cliPath, reviewProposal } from "../protocol/review.ts";
import { withEditLock, writeInput } from "../protocol/requirements.ts";
import { type McpOptions, localOperation } from "./context.ts";
import { shareable } from "./inputs.ts";

/** A data-only subset of ProposalInput. Test definitions, account observations and arbitrary file paths are CLI inputs. */
const evidence = z.union([z.strictObject({ fact: SfId }), z.strictObject({ code: CodeKey })]);
const claim = z.strictObject({ about: ReqId, verdict: Verdict, text: z.string().max(1000), evidence: z.array(evidence).max(128) });
const product = z.string().min(1).max(500).refine(isProductId);
const candidate = z.strictObject({
  key: Key, kind: CandidateKind, title: z.string().min(1).max(300),
  products: z.array(product).max(32), claims: z.array(claim).max(32),
});
const when = z.union([
  z.strictObject({ fact_changed: SfId }), z.strictObject({ requirement_changed: ReqId }),
  z.strictObject({ product_status: z.strictObject({ product, is: z.enum(["beta", "generally-available", "deprecated"]) }) }),
  z.strictObject({ after: z.iso.date() }), z.strictObject({ plan_is: z.enum(["free", "paid"]) }),
  z.strictObject({ manual: z.string().max(300) }),
]);
const alternative = z.strictObject({
  candidate: Key, state: z.enum(["rejected", "deferred"]), reason: z.string().max(1000), reconsider_when: z.array(when).max(32),
});
export const McpProposal = z.strictObject({
  proposal_version: z.literal(1),
  decision: z.strictObject({ key: Key, existing: DecId.nullable(), expect_revision: Digest.optional() }),
  title: z.string().min(1).max(300), requirements: z.array(ReqId).min(1).max(32),
  context: z.string().max(4000), drivers: z.array(z.string().max(500)).max(32),
  candidates: z.array(candidate).min(1).max(64), selected: Key, not_selected: z.array(alternative).max(64),
});
type McpProposal = z.infer<typeof McpProposal>;

// A newly generated scaffold contains TODOs in fields that must later be enums and keys.
const todo = z.string().startsWith("TODO:").max(300);
const draftSchema = McpProposal.extend({
  candidates: z.array(candidate.extend({ claims: z.array(claim.extend({ verdict: z.union([Verdict, todo]) })).max(32) })).max(64),
  selected: z.union([Key, todo]),
  not_selected: z.array(alternative.extend({
    candidate: z.union([Key, todo]), state: z.union([alternative.shape.state, todo]),
  })).max(64),
});

async function readDraft(root: StateRoot, key: string) {
  const rel = proposalFile(key);
  const path = await safePath(root.root, rel);
  await cleanOrphanPublishLink(path, await safePath(root.privateDir, "publish").catch(() => undefined));
  const raw = await readFileCapped(path, MAX_PROPOSAL_BYTES, { retryTransientHardLink: true }).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new FlareplanError("E_NOT_FOUND", { path: rel, expected: "a proposal scaffold created by start or proposal new" });
    throw err;
  });
  let value: unknown;
  try { value = JSON.parse(raw); } catch { /* Fail below without returning file contents. */ }
  const data = draftSchema.safeParse(value);
  if (!data.success || data.data.decision.key !== key || !shareable(data.data)) {
    throw new FlareplanError("E_VALIDATION", { path: rel, expected: "a data-only FlarePlan proposal for this key; review other proposal types with the CLI" });
  }
  return { key, path, digest: digestText(raw), proposal: data.data };
}

function checkDigest(current: Digest, expected: Digest) {
  if (current !== expected) throw new FlareplanError("E_REVISION_CONFLICT", {
    path: "expect_digest", expected: "the digest returned by flareplan_draft for the current proposal", got: "draft_changed",
  });
}

export function readProposal(options: McpOptions, key: string) {
  return localOperation(options, "draft", async (root) => {
    const { digest, proposal } = await readDraft(root, key);
    return { parts: { results: [{ key, digest, proposal }], errors: [], actions: [], summary: "Read the proposal and its content digest." } };
  });
}

export function saveProposal(options: McpOptions, key: string, expected: Digest, proposal: McpProposal) {
  return localOperation(options, "save", async (root, ctx) => {
    if (proposal.decision.key !== key) throw new FlareplanError("E_VALIDATION", { path: "/decision/key", expected: "the key of the scaffold" });
    const raw = JSON.stringify(proposal, null, 2) + "\n";
    if (Buffer.byteLength(raw) > MAX_PROPOSAL_BYTES) throw new FlareplanError("E_VALIDATION", { path: "proposal", expected: "at most one MiB" });
    const model = await loadModel(root, { now: ctx.now });
    const [first, ...rest] = validateProposal(proposal, model);
    if (first) throw new FlareplanError(first.code, first, rest);
    await withEditLock(root, async () => {
      const draft = await readDraft(root, key);
      checkDigest(draft.digest, expected);
      await writeInput(root, proposalFile(key), raw);
    });
    return { parts: { results: [{ key, digest: digestText(raw) }], errors: [], actions: [], summary: "Saved the proposal. Use flareplan_submit to review this digest." } };
  });
}

export function submitProposal(options: McpOptions, key: string, expected: Digest) {
  return localOperation(options, "review", (root, ctx) => withEditLock(root, async () => {
    const { path, proposal, digest } = await readDraft(root, key);
    checkDigest(digest, expected);
    const document = { value: proposal, path, arg: cliPath(root, path), rawDigest: digest };
    return reviewedOutput(await reviewProposal(root, document, { now: ctx.now }));
  }));
}
