import { lstatSync } from "node:fs";
import { cp, link, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { createFileExclusive, readFileCapped } from "../../src/core/paths.ts";
import type { CheckResult, SourceFact } from "../../src/core/schema/records.ts";
import { d1CheckThenAct } from "../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../src/rules/do-class-declaration.ts";
import { codeScanGaps, obligationCurrent } from "../../src/rules/heuristic-support.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { fakeRunner, NOW, run, type Sandbox, sandbox, seedDecision, withTty, writeUserConfig } from "./helpers-15b.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, link: vi.fn(real.link) };
});

vi.setConfig({ testTimeout: 30_000 });

const SUBJECT = "d1.check-then-act:src/booking.ts#claimSlot";
const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";

const BOOKING_CODE = [
  "export async function claimSlot(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
  '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
  "  if (row && row.booked_by !== null) return false;",
  '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
  "  return true;",
  "}",
  "",
].join("\n");

async function prepareD1WithOpaqueDo(s: Sandbox, indexCode: string) {
  const wranglerPath = join(s.repo, "wrangler.jsonc");
  const baseCfg = {
    name: "booking-d1-with-do",
    main: "src/index.ts",
    compatibility_date: "2026-11-01",
    d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
    durable_objects: { bindings: [{ name: "ROOM", class_name: "RoomDO" }] },
    exports: { RoomDO: { type: "durable-object", state: "created", storage: "sqlite" } },
  };
  await writeFile(wranglerPath, JSON.stringify(baseCfg));
  await writeFile(join(s.repo, "src/index.ts"), indexCode);
  await writeFile(join(s.repo, "src/booking.ts"), BOOKING_CODE);
  const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
  await writeFile(req, (await readFile(req, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", SUBJECT));
  await writeUserConfig(s);
  const file = obligationFile("concurrent-claims", SUBJECT);
  await mkdir(join(s.repo, dirname(file)), { recursive: true });
  await writeFile(join(s.repo, file), 'import { it } from "vitest";\nit("one winner", () => {});\n');
  await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
  await writeFile(
    join(s.repo, PROPOSAL),
    JSON.stringify({
      proposal_version: 1,
      decision: { key: "booking-write-path", existing: null },
      title: "Booking write path",
      requirements: ["REQ-no-double-booking"],
      context: "Slots are claimed with a D1 SELECT, then an UPDATE.",
      drivers: ["no double booking"],
      candidates: [
        {
          key: "status-quo",
          kind: "status-quo",
          title: "Keep the SELECT then UPDATE, proven by a concurrency test",
          products: ["d1"],
          claims: [{ about: "REQ-no-double-booking", verdict: "supports", text: "The concurrency test shows one winner.", evidence: [{ code: SUBJECT }] }],
          obligations: [
            {
              key: obligationKey("concurrent-claims", SUBJECT),
              level: 1,
              statement: "20 concurrent claims for one slot: exactly one wins",
              test: { runner: "vitest", file },
              negative_control: { env: { BOOKING_IMPL: "unconditional" }, expect: "fail" },
            },
          ],
        },
      ],
      selected: "status-quo",
      not_selected: [],
    }),
  );
}

describe("Codex round-35 protocol and security findings", () => {
  let s: Sandbox;
  let dir: string;

  beforeEach(async () => {
    s = await sandbox("booking-d1");
    dir = await mkdtemp(join(tmpdir(), "fp-cr35-"));
  });

  afterEach(async () => {
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementation(real.link);
    await s.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  describe("R35-1 keeps in-file DO export diagnostics out of unrelated codeScanGaps while DO remains unknown", () => {
    it("allows unrelated attest proof to pass and stay current when DO export uses an in-file factory", async () => {
      await prepareD1WithOpaqueDo(
        s,
        [
          'import { claimSlot } from "./booking";',
          "function makeRoomDO() { return class {}; }",
          "export const RoomDO = makeRoomDO();",
          "export default {",
          "  async fetch(_req: Request, env: { DB: D1Database }) {",
          '    return new Response(String(await claimSlot(env, "s1", "u1")));',
          "  },",
          "};",
        ].join("\n"),
      );

      const reviewed = await run(s, ["review", PROPOSAL]);
      const oblId = (await openLedger(await s.root()).then((l) => l.list("Decision")))[0]!.obligations[0]!.id;
      expect(reviewed.exit).toBe(4);

      const attested = await run(s, ["attest", oblId], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
      expect(attested.exit).toBe(0);

      const root = await s.root();
      const model = await loadModel(root, { now: NOW });
      expect(model.code.scope.not_examined).toContainEqual({
        item: "src/index.ts: durable_objects.bindings[0] (opaque export)",
        reason: "other",
      });
      expect(codeScanGaps(model.code)).toEqual([]);

      const dec = model.decisions[0]!;
      expect(dec.obligations[0]!.status).toBe("passed");
      expect(dec.obligations[0]!.strength).toBe("strong");
      expect(dec.obligations[0]!.last_run?.code_digest).toMatch(/^sha256:/);
      expect(obligationCurrent(model, dec, dec.obligations[0]!)).toEqual({ current: true });

      const d1Results = d1CheckThenAct.evaluate(model);
      expect(d1Results.find((r) => r.subject === SUBJECT)).toMatchObject({
        status: "pass",
        provenance: "tested",
        freshness: "current",
      });

      // DO check itself still reports unknown.
      const doResults = doClassDeclaration.evaluate(model);
      expect(doResults.find((r) => r.subject === "durable_objects.bindings[0]")).toMatchObject({
        status: "unknown",
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
      });
    });

    it("negative control: still treats unresolved re-exports to missing files as codeScanGaps blocking attest", async () => {
      await prepareD1WithOpaqueDo(
        s,
        [
          'import { claimSlot } from "./booking";',
          'export { RoomDO } from "./missing-do.ts";',
          "export default {",
          "  async fetch(_req: Request, env: { DB: D1Database }) {",
          '    return new Response(String(await claimSlot(env, "s1", "u1")));',
          "  },",
          "};",
        ].join("\n"),
      );

      await run(s, ["review", PROPOSAL]);
      const root = await s.root();
      const dec = (await openLedger(root)).list("Decision").then((ds) => ds[0]!);
      const oblId = (await dec).obligations[0]!.id;

      const attested = await run(s, ["attest", oblId], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
      expect(attested.exit).toBe(4);

      const model = await loadModel(root, { now: NOW });
      expect(codeScanGaps(model.code)).toContain("src/index.ts");
      const dAfter = model.decisions[0]!;
      expect(dAfter.obligations[0]!.status).toBe("open");
      expect(d1CheckThenAct.evaluate(model).find((r) => r.subject === SUBJECT)).toMatchObject({
        status: "fail",
      });
    });
  });

  describe("R35-3 redacts email addresses and home-directory paths from stored reasons", () => {
    it("redacts emails and home paths in facts retire, facts resolve, and suppress add reasons before persisting", async () => {
      const root = await s.root();
      const ledger = await openLedger(root);
      const email = ["ops.contact+team", "example.invalid"].join("@");
      const splitEmail = ["oncall", "\u200B", "notify", "@", "example.invalid"].join("");
      const macHome = ["", "Users", "example-user", "docs", "note.md"].join("/");
      const linuxHome = ["", "home", "example-user", "note.md"].join("/");
      const winHome = ["C:", "Users", "example-user", "note.md"].join("\\");
      const splitHome = ["", "Users", "\u200B", "example-user", "secret.md"].join("/");
      const realHome = homedir();

      await ledger.write(
        "SourceFact",
        {
          id: "SF-retire-pii-00000001",
          url: "https://developers.cloudflare.com/kv/",
          section: "Limits",
          quote: "Workers KV limit 1.",
          context: "Workers KV limit 1 context.",
          claim: "limit 1",
          applies_to: "kv",
          fetched_at: NOW,
          context_digest: `sha256:${"1".repeat(64)}`,
          quote_digest: `sha256:${"2".repeat(64)}`,
          freshness: "stale",
          needs_review: true,
          suspicious_content: false,
          review: "unreviewed",
          origin: "added",
        } as Omit<SourceFact, "kind" | "schema_version" | "revision" | "parent_revision" | "updated_at" | "updated_by">,
        { expectRevision: null, actor: "flareplan", now: NOW },
      );

      await ledger.write(
        "SourceFact",
        {
          id: "SF-workers-limit-00000001",
          url: "https://developers.cloudflare.com/workers/",
          section: "Limits",
          quote: "Limit is 100.",
          context: "Limit is 100 context.",
          claim: "100",
          applies_to: "workers",
          fetched_at: NOW,
          context_digest: `sha256:${"3".repeat(64)}`,
          quote_digest: `sha256:${"4".repeat(64)}`,
          freshness: "conflict",
          needs_review: true,
          suspicious_content: false,
          review: "unreviewed",
          origin: "added",
        } as Omit<SourceFact, "kind" | "schema_version" | "revision" | "parent_revision" | "updated_at" | "updated_by">,
        { expectRevision: null, actor: "flareplan", now: NOW },
      );

      await ledger.write(
        "SourceFact",
        {
          id: "SF-workers-limit-00000002",
          url: "https://developers.cloudflare.com/workers/alt/",
          section: "Limits",
          quote: "Limit is 50.",
          context: "Limit is 50 context.",
          claim: "50",
          applies_to: "workers",
          fetched_at: NOW,
          context_digest: `sha256:${"5".repeat(64)}`,
          quote_digest: `sha256:${"6".repeat(64)}`,
          freshness: "conflict",
          needs_review: true,
          suspicious_content: false,
          review: "unreviewed",
          origin: "added",
        } as Omit<SourceFact, "kind" | "schema_version" | "revision" | "parent_revision" | "updated_at" | "updated_by">,
        { expectRevision: null, actor: "flareplan", now: NOW },
      );

      const retired = await withTty(true, () =>
        run(s, [
          "facts",
          "retire",
          "SF-retire-pii-00000001",
          "--reason",
          `contact mailto:${email} and see ${macHome} or ${splitHome}${realHome.length > 1 ? ` and ${join(realHome, "notes.txt")}` : ""}`,
        ]),
      );
      expect(retired.exit).toBe(0);

      const resolved = await withTty(true, () =>
        run(s, [
          "facts",
          "resolve",
          "SF-workers-limit-00000001",
          "--reason",
          `confirmed with ${splitEmail} using ${linuxHome}`,
        ]),
      );
      expect(resolved.exit).toBe(0);

      const { decision } = await seedDecision(s);
      const suppressed = await withTty(true, () =>
        run(s, [
          "suppress",
          "add",
          "--decision",
          decision.id,
          "--reason",
          `tracked by ${email} at ${winHome}`,
          "--until",
          "2026-12-20",
        ]),
      );
      expect(suppressed.exit).toBe(0);

      const factFiles = await readdir(join(root.root, "ledger/facts"));
      let allFactText = "";
      for (const f of factFiles) {
        allFactText += await readFile(join(root.root, "ledger/facts", f), "utf8");
      }
      expect(allFactText).not.toContain(email);
      expect(allFactText).not.toContain("example.invalid");
      expect(allFactText).not.toContain("example-user");
      if (realHome.length > 1) expect(allFactText).not.toContain(realHome);
      expect(allFactText).toContain("<redacted>");

      const suppressText = await readFile(join(root.root, "suppressions.json"), "utf8");
      expect(suppressText).not.toContain(email);
      expect(suppressText).not.toContain("example.invalid");
      expect(suppressText).not.toContain("example-user");
      expect(suppressText).toContain("<redacted>");
    });
  });

  describe("R35-5 avoids writing absolute paths into publish journals and recovers orphans by hash and tmp_name", () => {
    it("writes path_hash and tmp_name (no path or tmp) into the publish journal", async () => {
      const targetDir = join(dir, "state");
      const journalDir = join(dir, "journal");
      await mkdir(targetDir, { recursive: true });
      const targetPath = join(targetDir, "flareplan.yaml");
      const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

      let recordedJournal: Record<string, unknown> | null = null;
      vi.mocked(link).mockImplementationOnce(async (src, dst) => {
        const files = await readdir(journalDir);
        expect(files).toHaveLength(1);
        recordedJournal = JSON.parse(await readFile(join(journalDir, files[0]!), "utf8")) as Record<string, unknown>;
        return real.link(src, dst);
      });

      expect(await createFileExclusive(targetPath, "project: r35\n", 0o644, journalDir)).toBe(true);
      expect(recordedJournal).not.toBeNull();
      expect(recordedJournal).toMatchObject({
        path_hash: sha256Hex(targetPath),
        tmp_name: expect.stringMatching(new RegExp(`^\\.flareplan\\.yaml\\.${process.pid}\\.[0-9a-f]{8}\\.tmp$`)),
        pid: process.pid,
      });
      expect(recordedJournal).not.toHaveProperty("path");
      expect(recordedJournal).not.toHaveProperty("tmp");
      expect(JSON.stringify(recordedJournal)).not.toContain(targetDir);
      const realHome = homedir();
      if (realHome.length > 1) expect(JSON.stringify(recordedJournal)).not.toContain(realHome);
    });

    it("cleans dead-PID orphan links from hashed journals while rejecting mismatched hashes or path-traversal tmp_name", async () => {
      const targetDir = join(dir, "state-recover");
      const journalDir = join(dir, "journal-recover");
      await mkdir(targetDir, { recursive: true });
      await mkdir(journalDir, { recursive: true });
      const targetPath = join(targetDir, "flareplan.yaml");
      await writeFile(targetPath, "project: demo\n");

      // Safe negative controls first: mismatched path_hash and path-traversal tmp_name must not unlink anything.
      const st = lstatSync(targetPath);
      const pidns = await readlink("/proc/self/ns/pid").catch(() => null);
      const prefix = sha256Hex(targetPath).slice(0, 16);
      const badName = `.flareplan.yaml.99999999.bad00001.tmp`;
      const badTmp = join(targetDir, badName);
      await link(targetPath, badTmp);

      await writeFile(
        join(journalDir, `${prefix}.11111111.json`),
        JSON.stringify({
          path_hash: sha256Hex(join(targetDir, "other.yaml")),
          tmp_name: badName,
          pid: 99999999,
          host: hostname(),
          ...(pidns ? { pidns } : {}),
          dev: st.dev,
          ino: st.ino,
        }),
      );
      await writeFile(
        join(journalDir, `${prefix}.22222222.json`),
        JSON.stringify({
          path_hash: sha256Hex(targetPath),
          tmp_name: `../state-recover/${badName}`,
          pid: 99999999,
          host: hostname(),
          ...(pidns ? { pidns } : {}),
          dev: st.dev,
          ino: st.ino,
        }),
      );

      expect(await createFileExclusive(targetPath, "project: new\n", 0o644, journalDir)).toBe(false);
      expect(lstatSync(targetPath).nlink).toBe(2);

      // Valid hashed journal recovers and unlinks the orphan link cleanly.
      await writeFile(
        join(journalDir, `${prefix}.33333333.json`),
        JSON.stringify({
          path_hash: sha256Hex(targetPath),
          tmp_name: badName,
          pid: 99999999,
          host: hostname(),
          ...(pidns ? { pidns } : {}),
          dev: st.dev,
          ino: st.ino,
        }),
      );
      expect(await createFileExclusive(targetPath, "project: new\n", 0o644, journalDir)).toBe(false);
      expect(lstatSync(targetPath).nlink).toBe(1);
      expect(await readFileCapped(targetPath, 256 * 1024)).toBe("project: demo\n");
    });
  });
});
