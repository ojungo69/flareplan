import { catalogFile } from "./catalog-file.ts";
import { mkdir, readdir, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname } from "node:path";
import * as z from "zod";
import { snapshotStaleness } from "../collect/account/inventory.ts";
import { loadLatestAccountSnapshot } from "../collect/account/store.ts";
import { buildCodeSnapshot } from "../collect/code/snapshot.ts";
import { loadInheritanceTable } from "../collect/config/inheritance.ts";
import { loadProjectConfig } from "../collect/config/load.ts";
import { isProjectCapability, loadCatalog } from "../discover/catalog.ts";
import { applyProductLinks, readProductLinks } from "../discover/project-catalog.ts";
import type { ModelPart, Rule } from "../rules/types.ts";
import { NOT_INITIALIZED } from "./actions.ts";
import { type Digest, digest, digestText, merkle } from "./canonical.ts";
import { didYouMean, FlareplanError } from "./errors.ts";
import { makeId } from "./ids.ts";
import { openLedger } from "./ledger.ts";
import { cleanOrphanPublishLink, isSecretsFile, readFileCapped, safePath, type StateRoot, writeFileAtomic } from "./paths.ts";
import { loadRegistry } from "./registry.ts";
import type { ErrorInfo } from "./schema/actions.ts";
import type { AccountSnapshot } from "./schema/account.ts";
import type { ProjectConfig } from "./schema/config.ts";
import { ProjectSettings, RequirementInput } from "./schema/inputs.ts";
import type { Catalog, Model } from "./schema/model.ts";
import { parseInput, type PositionOf, readYaml } from "./schema/parse.ts";
import { CheckResult, type Decision, type Requirement, SourceFact } from "./schema/records.ts";

const MAX_INPUT_BYTES = 256 * 1024;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;

const PARTS: Record<ModelPart, (m: Model) => Digest> = {
  settings: (m) => digest(m.settings),
  config: (m) => digest(m.config),
  code: (m) => m.code.digest,
  // The snapshot's age enters only via its staleness classification, so crossing expiry/clock boundaries invalidates reuse.
  account: (m) => (m.account ? digest({ snapshot: m.account.digest, stale: snapshotStaleness(m.account, m.now) }) : digest(null)),
  requirements: (m) => merkle(m.requirements.map((r) => [r.id, r.digest] as const)),
  decisions: (m) => merkle(m.decisions.map((d) => [d.id, d.revision] as const)),
  obligation_tests: (m) => digest(m.obligationTests ? merkle([...m.obligationTests]) : null),
  facts: (m) => merkle([...m.facts.values()].map((f) => [f.id, f.revision] as const)),
  catalog: (m) => digest(m.catalog),
  inheritance: (m) => digest(m.inheritance),
};

function ruleInputsDigestWith(rule: Rule, partDigest: (p: ModelPart) => Digest): Digest {
  return merkle([["rule", digest({ id: rule.id, version: rule.version })], ...rule.reads.map((p) => [`part:${p}`, partDigest(p)] as const)]);
}

/**
 * Hashes only what the rule reads, plus its ID and version. `now` is never an input itself (only the account
 * snapshot's 7-day stale flag), so the clock alone cannot block reuse.
 */
export function ruleInputsDigest(rule: Rule, m: Model): Digest {
  return ruleInputsDigestWith(rule, (p) => PARTS[p](m));
}

export interface CheckCache {
  get(rule: string, d: Digest): Promise<CheckResult[] | null>;
  put(rule: string, d: Digest, r: CheckResult[]): Promise<void>;
}

/** Results are reused only when a rule's inputs digest is unchanged, and are then marked reused. */
export async function runChecks(m: Model, rules: readonly Rule[], cache: CheckCache): Promise<CheckResult[]> {
  const partDigests = new Map<ModelPart, Digest>();
  const partDigest = (p: ModelPart): Digest => {
    let d = partDigests.get(p);
    if (!d) {
      d = PARTS[p](m);
      partDigests.set(p, d);
    }
    return d;
  };
  const perRule = await Promise.all(
    rules.map(async (rule) => {
      const d = ruleInputsDigestWith(rule, partDigest);
      const cached = await cache.get(rule.id, d);
      if (cached) return cached.map((r) => ({ ...r, inputs_digest: d, reused: true }));
      const fresh = rule.evaluate(m).map((r) => ({ ...r, inputs_digest: d, reused: false }));
      await cache.put(rule.id, d, fresh);
      return fresh;
    }),
  );
  return perRule.flat();
}

const RULE_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
// Each edit makes a new digest; only the latest few of a rule can be hit again, so older files are removed on put.
const KEEP_PER_RULE = 20;

async function pruneCache(dir: string, keep: string): Promise<void> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".json") && n !== keep);
  if (names.length < KEEP_PER_RULE) return;
  const aged = await Promise.all(names.map(async (n) => ({ n, t: (await stat(`${dir}/${n}`).catch(() => null))?.mtimeMs ?? 0 })));
  aged.sort((a, b) => b.t - a.t);
  await Promise.all(aged.slice(KEEP_PER_RULE - 1).map(({ n }) => unlink(`${dir}/${n}`).catch(() => {})));
}

/** privateDir/checks/<rule>/<digest-hex>.json: outside the repo, so a planted cache file cannot skip a check (spec §6.1). */
export function fileCheckCache(root: StateRoot): CheckCache {
  const rel = (rule: string, d: Digest) => {
    if (!RULE_ID.test(rule)) throw new FlareplanError("E_VALIDATION", { expected: "a rule id", got: rule });
    return `checks/${rule}/${d.slice("sha256:".length)}.json`;
  };
  return {
    async get(rule, d) {
      let text: string;
      try {
        text = await readFileCapped(await safePath(root.privateDir, rel(rule, d)), MAX_CACHE_BYTES);
      } catch {
        return null;
      }
      try {
        const r = z.array(CheckResult).safeParse(JSON.parse(text));
        return r.success ? r.data : null;
      } catch {
        return null; // A torn or edited cache file is a miss, never a result.
      }
    },
    async put(rule, d, results) {
      const path = await safePath(root.privateDir, rel(rule, d));
      const dir = dirname(path);
      const created = await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(path, JSON.stringify(results), 0o600, { sync: false });
      if (created === undefined) await pruneCache(dir, basename(path)).catch(() => {}); // a failed prune only leaves old files
    },
  };
}

// The packaged seed facts, read once: they ship with the tool and do not change while it runs.
let seedCache: SourceFact[] | undefined;

function seedFacts(): SourceFact[] {
  seedCache ??= z.array(SourceFact).parse(catalogFile("facts.seed.json"));
  return seedCache;
}

function errno(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

async function readInput(root: StateRoot, rel: string): Promise<{ value: unknown; positions: PositionOf }> {
  const path = await safePath(root.root, rel);
  if (rel === "flareplan.yaml" && !root.readOnly) await cleanOrphanPublishLink(path, await safePath(root.privateDir, "publish").catch(() => undefined));
  const opts = rel === "flareplan.yaml" ? { retryTransientHardLink: true } : undefined;
  return readYaml(await readFileCapped(path, MAX_INPUT_BYTES, opts), rel);
}

export async function loadSettings(root: StateRoot): Promise<ProjectSettings> {
  let read: Awaited<ReturnType<typeof readInput>>;
  try {
    read = await readInput(root, "flareplan.yaml");
  } catch (e) {
    // No settings yet: the state root was never initialized. Say so, with the command that initializes it.
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") {
      throw new FlareplanError("E_NOT_FOUND", { path: "flareplan.yaml", expected: "an initialized state root", got: "missing", fix: NOT_INITIALIZED });
    }
    throw e;
  }
  return parseInput(ProjectSettings, read.value, "flareplan.yaml", read.positions);
}

/** inputs/requirements/<key>.yaml. The file name must equal the key, so two files cannot claim one ID. */
export async function loadRequirements(root: StateRoot, catalog: Catalog, onlyId?: string): Promise<Requirement[]> {
  const dir = "inputs/requirements";
  let names: string[];
  try {
    const files = await readdir(await safePath(root.root, dir));
    names = files.filter(n => n.endsWith(".yaml") && (!onlyId || "REQ-" + n.slice(0, -".yaml".length) === onlyId)).sort();
  } catch (e) {
    if (errno(e) === "ENOENT") return [];
    throw e;
  }
  const known = catalog.capabilities.map((c) => c.id);
  const out: Requirement[] = [];
  for (const name of names) {
    const file = `${dir}/${name}`;
    const { value, positions } = await readInput(root, file);
    const input = parseInput(RequirementInput, value, file, positions);
    const at = (path: (string | number)[]) => {
      const pos = positions(path);
      return `/${path.join("/")}${pos ? ` (${file}:${pos.line}:${pos.col})` : ""}`;
    };
    const problems: ErrorInfo[] = [];
    if (`${input.key}.yaml` !== name) problems.push({ code: "E_VALIDATION", path: at(["key"]), expected: name.slice(0, -".yaml".length), got: input.key });
    for (const [i, c] of input.capabilities.entries()) {
      if (!known.includes(c) && !isProjectCapability(c)) {
        problems.push({ code: "E_VALIDATION", path: at(["capabilities", i]), expected: "a catalog capability ID or a project-prefixed capability ID", got: c, allowed: known, did_you_mean: didYouMean(c, known) });
      }
    }
    const [first, ...rest] = problems;
    if (first) throw new FlareplanError(first.code, first, rest);
    out.push({ id: makeId("REQ", input.key), digest: digest(input), input, file });
  }
  return out;
}

export async function loadModel(root: StateRoot, opts: { now: string; account?: AccountSnapshot | null }): Promise<Model> {
  const settings = await loadSettings(root);
  const ledger = await openLedger(root);
  const [code, requirements, decisions, ledgerFacts, productLinks] = await Promise.all([
    buildCodeSnapshot(root.repo, settings, opts.now),
    loadRequirements(root, loadCatalog()),
    ledger.list("Decision"),
    ledger.list("SourceFact"),
    readProductLinks(root),
  ]);
  const facts = new Map(seedFacts().map((f) => [f.id, f]));
  // A ledger copy of a seed fact (synced or re-reviewed) supersedes the packaged one.
  for (const f of ledgerFacts) facts.set(f.id, f);
  const catalog = applyProductLinks(productLinks, facts);
  // An explicit account (tests, callers that just took one) wins; otherwise the last saved snapshot, if any.
  const account = opts.account !== undefined ? opts.account : await loadLatestAccountSnapshot(root);
  const obligationTests = await readObligationTests(root, decisions);
  return { settings, config: code.config, code, account, requirements, decisions, obligationTests, facts, catalog, inheritance: loadInheritanceTable(), now: opts.now };
}

/** Collects hashed account IDs from the registry, latest snapshot, and project config for bare-ID reason redaction. */
export async function knownAccountHashes(root: StateRoot, cfg?: ProjectConfig | null): Promise<Set<string>> {
  const hashes = new Set<string>();
  const reg = await loadRegistry().catch(() => null);
  for (const a of reg?.accounts ?? []) hashes.add(a.hash);
  const snap = await loadLatestAccountSnapshot(root).catch(() => null);
  if (snap?.account.hash) hashes.add(snap.account.hash);
  let config = cfg;
  if (config === undefined) {
    const settings = await loadSettings(root).catch(() => null);
    if (settings) config = (await loadProjectConfig(root.repo, settings).catch(() => null))?.config ?? null;
  }
  for (const env of config?.environments ?? []) {
    if (env.account_id_hash) hashes.add(env.account_id_hash);
  }
  return hashes;
}

/**
 * The current digest of every registered test a person did not waive, of every candidate and decision: the rules
 * judge only selected candidates of live decisions, but the report and change impacts judge every recorded pass.
 */
export async function readObligationTests(root: StateRoot, decisions: Decision[]): Promise<Map<string, Digest>> {
  const paths = new Set(decisions.flatMap((d) => d.obligations.filter((o) => o.status !== "waived").map((o) => o.test.file)));
  const files = new Map<string, Digest>();
  for (const rel of paths) {
    if (isSecretsFile(rel)) continue;
    try {
      const file = await safePath(root.repo, rel);
      if (!isSecretsFile(await realpath(file))) files.set(rel, digestText(await readFileCapped(file, 1024 * 1024)));
    } catch (e) {
      // An unreadable or unsafe test has no current digest and cannot support a proof.
      if (!(e instanceof FlareplanError) && errno(e) === undefined) throw e;
    }
  }
  return files;
}
