import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as z from "zod";
import { isFileNotExamined } from "../collect/code/walk.ts";
import { makeAction } from "../core/actions.ts";
import { type Digest, digest, digestText } from "../core/canonical.ts";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId, assertKey } from "../core/ids.ts";
import { cleanOrphanPublishLink, createFileExclusive, readFileCapped, readOrNull, rootModes, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import type { ErrorInfo } from "../core/schema/actions.ts";
import { Digest as DigestSchema, IsoDateTime, ReqId, SfId } from "../core/schema/common.ts";
import { ProposalInput } from "../core/schema/inputs.ts";
import type { DiscoverResult, Model } from "../core/schema/model.ts";
import { parseInput } from "../core/schema/parse.ts";
import type { Requirement, SourceFact } from "../core/schema/records.ts";
import { discover } from "../discover/discover.ts";
import { checkControlEnv, hasGlob } from "./attest.ts";
import { allowedCodeGlob, normalizeCodeGlob } from "./code-watch.ts";
import { withEditLock } from "./requirements.ts";

export const MAX_PROPOSAL_BYTES = 1024 * 1024;
export const proposalFile = (key: string) => `inputs/proposals/${key}.json`;
const baseFile = (key: string) => `proposals/${key}.base.json`;
const pendingBase = (path: string) => `${path}.pending`;

/** Whether a path exists without reading its contents (avoids enforcing a smaller size cap on occupancy checks). */
export async function fileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

const TODO = (hint: string) => `TODO: ${hint}`;
const uniq = <T>(xs: T[]) => [...new Set(xs)];

/** A fact "changes" when its quote or its context changes (spec §7.1), not when its review state does. */
export const factDigests = (f: SourceFact) => ({ quote: f.quote_digest, context: f.context_digest });
export const factDigest = (f: SourceFact): Digest => digest(factDigests(f));
/** The file part of `<kind>:<path>#<symbol>`. */
export const codeFile = (key: string) => key.slice(key.indexOf(":") + 1, key.lastIndexOf("#"));

/**
 * What a scaffold was based on (spec §6.7), kept in privateDir and never in the input file the agent edits:
 * the quote and context digests of each pre-filled fact and the file digest behind each pre-filled code key.
 */
export const ProposalBase = z.strictObject({
  version: z.literal(1),
  requirement: ReqId,
  created_at: IsoDateTime,
  facts: z.record(SfId, z.strictObject({ quote: DigestSchema, context: DigestSchema })),
  code: z.record(z.string(), DigestSchema),
});
export type ProposalBase = z.infer<typeof ProposalBase>;

function unpublishedBase(key: string): FlareplanError {
  return new FlareplanError("E_REVISION_CONFLICT", {
    path: proposalFile(key), expected: "a published proposal base", got: "base_publication_incomplete",
    fix: makeAction(`proposal:${key}:base-incomplete`, {
      kind: "resolve_conflict", actor: "agent", template: "proposal_base_incomplete",
      argv: ["review", "<proposal.json>", "--rebase"], doneWhen: "the completed proposal is reviewed against the current evidence and has a published base",
    }),
  });
}

export async function readBase(root: StateRoot, key: string): Promise<ProposalBase | null> {
  const path = await safePath(root.privateDir, baseFile(key));
  // An interrupted publication may have left an older base at this key.
  const pending = await lstat(pendingBase(path)).then(() => true, (e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return false;
    throw e;
  });
  if (pending) throw unpublishedBase(key);
  let text: string;
  try {
    text = await readFileCapped(path, 1024 * 1024);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return null;
    throw e;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const r = ProposalBase.safeParse(value);
  // An unreadable base cannot show what changed, so it is never read as "nothing changed".
  if (!r.success) throw new FlareplanError("E_VALIDATION", { path: `state/${baseFile(key)}`, expected: "the base recorded by flareplan proposal new (review --rebase replaces it)", got: "bad_schema" });
  return r.data;
}

export async function assertProposalDigestLocked(root: StateRoot, key: string, expectedProposalDigest: Digest): Promise<void> {
  const propPath = await safePath(root.root, proposalFile(key));
  const raw = await readOrNull(propPath, MAX_PROPOSAL_BYTES, { retryTransientHardLink: true });
  if (raw === null || digestText(raw) !== expectedProposalDigest) {
    throw new FlareplanError("E_REVISION_CONFLICT", {
      path: proposalFile(key),
      expected: "the proposal file unchanged while rebasing its base",
      got: raw === null ? "removed" : "changed",
      fix: makeAction(`proposal:${key}:rebase-race`, {
        kind: "resolve_conflict", actor: "agent", template: "proposal_changed_during_rebase",
        argv: ["review", "<proposal.json>", "--rebase"], doneWhen: "the current proposal is reviewed and its base is written",
      }),
    });
  }
}

export async function writeBaseLocked(root: StateRoot, key: string, base: ProposalBase): Promise<void> {
  const path = await safePath(root.privateDir, baseFile(key));
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `${JSON.stringify(base, null, 2)}\n`, 0o600);
  await rm(pendingBase(path), { force: true });
}

export async function writeBase(root: StateRoot, key: string, base: ProposalBase, expectedProposalDigest?: Digest): Promise<void> {
  await withEditLock(root, async () => {
    if (expectedProposalDigest !== undefined) await assertProposalDigestLocked(root, key, expectedProposalDigest);
    await writeBaseLocked(root, key, base);
  });
}

/** Whether the code scan skipped this file, a directory above it, a walk cap, or (when `includeInFile`) an in-file gap. */
export const notExamined = (m: Model, file: string, includeInFile = false) => isFileNotExamined(m.code, file, { includeInFile });

/**
 * The current digests of these facts and code keys; what no longer exists is left out. A file the scan skipped keeps
 * its digest from `keep`, so a later change to it is still seen, unless `absent` confirms the file was deleted on disk.
 */
export function currentBase(
  ids: { facts: Iterable<string>; code: Iterable<string> },
  m: Model,
  keep?: ProposalBase | null,
  absent?: ReadonlySet<string>,
): Pick<ProposalBase, "facts" | "code"> {
  const files = new Map(m.code.files.map((f) => [f.path, f.digest]));
  const codeKeys = new Set(m.code.facts.map((f) => f.key));
  const facts: ProposalBase["facts"] = {};
  const code: ProposalBase["code"] = {};
  for (const id of ids.facts) {
    const f = m.facts.get(id);
    if (f) facts[id] = factDigests(f);
  }
  for (const key of ids.code) {
    const d = files.get(codeFile(key));
    const kept = keep?.code[key];
    if (d && codeKeys.has(key)) code[key] = d;
    else if (kept && !absent?.has(codeFile(key)) && notExamined(m, codeFile(key), true)) code[key] = kept;
  }
  return { facts, code };
}

function scaffoldOf(req: Requirement, found: DiscoverResult, m: Model, key: string) {
  const codeKeys = new Set(m.code.facts.map((f) => f.key));
  const linked = (req.input.links?.code ?? []).filter((k) => codeKeys.has(k));
  return {
    proposal_version: 1,
    decision: { key, existing: null },
    title: TODO("a short title for this decision"),
    requirements: [req.id],
    context: TODO("the problem and the current design, in a few sentences"),
    drivers: [TODO("what matters most when choosing")],
    candidates: found.candidates.map((c) => ({
      key: c.key,
      kind: c.kind,
      title: TODO("one line that names this option"),
      products: c.products,
      claims: [
        {
          about: req.id,
          verdict: TODO("supports | contradicts | insufficient"),
          text: TODO("why, citing the evidence below; remove evidence that does not apply"),
          evidence: [
            ...uniq([
              ...c.facts.flatMap((f) => f.fact_ids),
              ...(found.product_availability ?? []).filter((p) => c.products.includes(p.product)).flatMap((p) => p.facts.map((f) => f.id)),
            ])
              .filter((id) => m.facts.has(id))
              .map((fact) => ({ fact })),
            // The linked code is today's design, which only the status quo keeps as is.
            ...(c.kind === "status-quo" ? linked.map((code) => ({ code })) : []),
          ],
        },
      ],
    })),
    selected: TODO("the key of the candidate you choose"),
    not_selected: [{ candidate: TODO("the key of a candidate you do not choose"), state: TODO("rejected | deferred"), reason: TODO("why not"), reconsider_when: [] }],
  };
}

/** Writes inputs/proposals/<key>.json with TODO markers and its base; refuses to replace an existing proposal. */
export async function writeScaffold(root: StateRoot, m: Model, req: Requirement, found: DiscoverResult, key: string, now: string): Promise<string> {
  return withEditLock(root, () => writeScaffoldLocked(root, m, req, found, key, now));
}

/** The caller holds the input edit lock from the key check through publication. */
export async function writeScaffoldLocked(root: StateRoot, m: Model, req: Requirement, found: DiscoverResult, key: string, now: string): Promise<string> {
  assertKey(key);
  const rel = proposalFile(key);
  const taken = () => new FlareplanError("E_VALIDATION", { path: rel, expected: "a proposal key that is not taken (edit the existing file instead)", got: key });
  const path = await safePath(root.root, rel);
  const journalDir = await safePath(root.privateDir, "publish");
  await cleanOrphanPublishLink(path, journalDir);
  if (await fileExists(path)) throw taken();
  const scaffold = scaffoldOf(req, found, m, key);
  const cited = scaffold.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence));
  const base = currentBase({ facts: cited.flatMap((ev) => ("fact" in ev ? [ev.fact] : [])), code: cited.flatMap((ev) => ("code" in ev ? [ev.code] : [])) }, m);
  const modes = rootModes(root);
  await mkdir(dirname(path), { recursive: true, ...modes.dir });
  // Prepare the base before publishing the scaffold. The previous base is untouched until exclusive creation wins.
  const basePath = await safePath(root.privateDir, baseFile(key));
  const pending = pendingBase(basePath);
  await mkdir(dirname(basePath), { recursive: true, mode: 0o700 });
  await writeFileAtomic(pending, `${JSON.stringify({ version: 1, requirement: req.id, created_at: now, ...base }, null, 2)}\n`, 0o600);
  let published = false;
  try {
    published = await createFileExclusive(path, `${JSON.stringify(scaffold, null, 2)}\n`, modes.file, journalDir);
    if (!published) throw taken();
  } finally {
    if (!published) await rm(pending, { force: true });
  }
  // A failed rename leaves the pending marker so a retry through review --rebase cannot use the previous base.
  await rename(pending, basePath).catch(() => { throw unpublishedBase(key); });
  return rel;
}

/** flareplan proposal new REQ --key <key> (spec §13.1). */
export async function newProposal(root: StateRoot, req: string, key: string, now: string): Promise<string> {
  assertId(req, "REQ");
  assertKey(key);
  const m = await loadModel(root, { now });
  const r = m.requirements.find((x) => x.id === req);
  if (!r) {
    const ids = m.requirements.map((x) => x.id);
    throw new FlareplanError("E_NOT_FOUND", { path: req, expected: "an existing requirement ID", allowed: ids, did_you_mean: didYouMean(req, ids) });
  }
  return writeScaffold(root, m, r, discover(r, m), key, now);
}

function todoMarkers(v: unknown, path = ""): ErrorInfo[] {
  // Only the scaffold's own marker: text such as "TODO list storage" is the agent's.
  if (typeof v === "string") return v.startsWith(TODO("")) ? [{ code: "E_VALIDATION", path, expected: "your text in place of the TODO marker", got: "TODO" }] : [];
  if (v === null || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) => todoMarkers(x, `${path}/${k.replaceAll("~", "~0").replaceAll("/", "~1")}`));
}

/**
 * Every problem in a proposal, in order: TODO markers left from the scaffold (alone, since the rest is not written
 * yet), then the schema (derived fields are E_DERIVED_FIELD), then references to the model. Unknown fact IDs are
 * E_UNKNOWN_FACT (spec §13.4); other unresolved references are left to the evidence.integrity rule.
 */
export function validateProposal(p: unknown, m: Model): ErrorInfo[] {
  const todos = todoMarkers(p);
  if (todos.length > 0) return todos;
  let input: ProposalInput;
  try {
    input = parseInput(ProposalInput, p, "proposal");
  } catch (e) {
    if (e instanceof FlareplanError) return [...e.infos];
    throw e;
  }
  const problems: ErrorInfo[] = [];
  const reqs = m.requirements.map((r) => r.id);
  for (const [i, id] of input.requirements.entries()) {
    if (!reqs.includes(id)) problems.push({ code: "E_VALIDATION", path: `/requirements/${i}`, expected: "an existing requirement ID", got: id, allowed: reqs, did_you_mean: didYouMean(id, reqs) });
  }
  const { existing, expect_revision } = input.decision;
  if (existing && !expect_revision) {
    problems.push({ code: "E_VALIDATION", path: "/decision/expect_revision", expected: "the revision of the decision this update is based on", got: "missing" });
  }
  const factIds = [...m.facts.keys()];
  const fact = (id: string, path: string) => {
    if (!m.facts.has(id)) problems.push({ code: "E_UNKNOWN_FACT", path, expected: "a fact flareplan knows (add new evidence with flareplan sources add)", got: id, did_you_mean: didYouMean(id, factIds) });
  };
  const keys = input.candidates.map((c) => c.key);
  for (const [i, c] of input.candidates.entries()) {
    if (keys.indexOf(c.key) !== i) problems.push({ code: "E_VALIDATION", path: `/candidates/${i}/key`, expected: "a key no other candidate uses", got: c.key });
    // An obligation's ID comes from its key and candidate, so a second one with the same key could never be attested.
    const obligationKeys = (c.obligations ?? []).map((o) => o.key);
    for (const [j, k] of obligationKeys.entries()) {
      if (obligationKeys.indexOf(k) !== j) problems.push({ code: "E_VALIDATION", path: `/candidates/${i}/obligations/${j}/key`, expected: "a key no other obligation of this candidate uses", got: k });
    }
    for (const [j, o] of (c.obligations ?? []).entries()) {
      if (hasGlob(o.test.file)) {
        problems.push({ code: "E_VALIDATION", path: `/candidates/${i}/obligations/${j}/test/file`, expected: "a test file path without glob characters: node --test reads it as a glob and runs other files", got: o.test.file });
      }
      if (o.negative_control) {
        try {
          checkControlEnv(o.negative_control.env, `/candidates/${i}/obligations/${j}/negative_control/env`);
        } catch (e) {
          if (e instanceof FlareplanError) problems.push(...e.infos);
          else throw e;
        }
      }
    }
    for (const [j, cl] of c.claims.entries()) {
      if (!input.requirements.includes(cl.about)) {
        problems.push({ code: "E_VALIDATION", path: `/candidates/${i}/claims/${j}/about`, expected: "one of the proposal's requirements", got: cl.about, allowed: input.requirements });
      }
      for (const [k, ev] of cl.evidence.entries()) if ("fact" in ev) fact(ev.fact, `/candidates/${i}/claims/${j}/evidence/${k}/fact`);
    }
  }
  const others = keys.filter((k) => k !== input.selected);
  const disposed = input.not_selected.map((n) => n.candidate);
  for (const [i, n] of input.not_selected.entries()) {
    if (!others.includes(n.candidate)) problems.push({ code: "E_VALIDATION", path: `/not_selected/${i}/candidate`, expected: "the key of a candidate that is not selected", got: n.candidate, allowed: others });
    else if (disposed.indexOf(n.candidate) !== i) problems.push({ code: "E_VALIDATION", path: `/not_selected/${i}/candidate`, expected: "one entry per candidate: merge their reasons and reconsider-when lists", got: n.candidate });
    for (const [j, pr] of n.reconsider_when.entries()) {
      const at = `/not_selected/${i}/reconsider_when/${j}`;
      if ("fact_changed" in pr) fact(pr.fact_changed, `${at}/fact_changed`);
      // Matching such a glob can take time without bound (braces expand; extglobs and many `*` backtrack), and review,
      // explain, check and changes all match it against every scanned file.
      if ("code_changed" in pr) {
        const norm = normalizeCodeGlob(pr.code_changed);
        if (norm === null || !allowedCodeGlob(norm)) {
          problems.push({
            code: "E_VALIDATION",
            path: `${at}/code_changed`,
            expected: "a repo-relative glob with no leading /, no .. escape, at most three * outside whole ** segments, and no braces or extglobs: split it into several code_changed",
            got: pr.code_changed,
          });
        }
      }
      // A predicate about a requirement that does not exist could never fire.
      if ("requirement_changed" in pr && !reqs.includes(pr.requirement_changed)) {
        problems.push({ code: "E_VALIDATION", path: `${at}/requirement_changed`, expected: "an existing requirement ID", got: pr.requirement_changed, did_you_mean: didYouMean(pr.requirement_changed, reqs) });
      }
    }
  }
  return problems;
}
