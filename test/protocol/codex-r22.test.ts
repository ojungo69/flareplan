import { lstatSync } from "node:fs";
import { link, mkdir, readlink, symlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cfTransport } from "../../src/collect/account/cf.ts";
import { paginate } from "../../src/collect/account/paginate.ts";
import { sha256Hex } from "../../src/core/canonical.ts";
import { loadSettings } from "../../src/core/engine.ts";
import type { ExecFn } from "../../src/core/io.ts";
import { cleanOrphanPublishLink } from "../../src/core/paths.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";
import { start } from "../../src/protocol/start.ts";

const ACCOUNT = "0000000000000000000000000000a001";
const CWD = "/private/cf";

function kvItems(count: number, start = 0) {
  return Array.from({ length: count }, (_, i) => ({ id: `kv-${start + i}`, title: `ns-${start + i}` }));
}

describe("Codex round-22 pagination count & publish journal resilience findings", () => {
  describe("R22-3 checks per-page result_info.count against actual items length", () => {
    it("marks a listing partial when result_info.count contradicts the page's JSON array length even across inherited total_pages", async () => {
      const exec: ExecFn = async (_file, args) => {
        const pageIdx = args.indexOf("--page");
        const page = pageIdx >= 0 ? Number(args[pageIdx + 1]) : 1;
        if (page === 1) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify(kvItems(2, 0)),
            stderr: 'result_info: {"page":1,"per_page":2,"count":2,"total_pages":2}\n',
          };
        }
        return {
          code: 0,
          signal: null,
          // Final page omits total_count, claims count: 2, but returns only 1 item in stdout.
          stdout: JSON.stringify(kvItems(1, 2)),
          stderr: 'result_info: {"page":2,"count":2}\n',
        };
      };

      const res = await paginate(cfTransport(exec, { cwd: CWD }), "kv.namespaces.list", { accountId: ACCOUNT });
      expect(res.coverage).toMatchObject({ status: "partial", reason: "count_mismatch" });

      // Mistyped count is rejected by cfTransport as unexpected_stderr.
      const badCountExec: ExecFn = async () => ({
        code: 0,
        signal: null,
        stdout: "[]",
        stderr: 'result_info: {"page":1,"count":"2","total_pages":1}\n',
      });
      expect(await cfTransport(badCountExec, { cwd: CWD }).page("kv.namespaces.list", { accountId: ACCOUNT, page: 1 })).toEqual({
        kind: "unsupported",
        reason: "unexpected_stderr",
        errorCodes: [],
      });

      // Positive control: consistent count: 2 then count: 1 completes cleanly with all 3 items.
      const goodExec: ExecFn = async (_file, args) => {
        const pageIdx = args.indexOf("--page");
        const page = pageIdx >= 0 ? Number(args[pageIdx + 1]) : 1;
        return page === 1
          ? { code: 0, signal: null, stdout: JSON.stringify(kvItems(2, 0)), stderr: 'result_info: {"page":1,"per_page":2,"count":2,"total_pages":2}\n' }
          : { code: 0, signal: null, stdout: JSON.stringify(kvItems(1, 2)), stderr: 'result_info: {"page":2,"count":1}\n' };
      };
      const ok = await paginate(cfTransport(goodExec, { cwd: CWD }), "kv.namespaces.list", { accountId: ACCOUNT });
      expect(ok.coverage).toMatchObject({ status: "complete", pages_fetched: 2, pages_total: 2, reason: null });
      expect(ok.items).toHaveLength(3);
    });
  });

  describe("R22-4 ignores unreadable or corrupted publish journal entries during read-side cleanup", () => {
    let t: TempRepo;

    beforeEach(async () => {
      t = await tempRepo();
    });

    afterEach(() => t.done());

    it("loads valid flareplan.yaml and cleans valid orphans even when another journal file is oversized, symlinked, or a directory", async () => {
      const yamlPath = join(t.root.root, "flareplan.yaml");
      const publishDir = join(t.root.privateDir, "publish");
      const prefix = sha256Hex(yamlPath).slice(0, 16);
      await mkdir(publishDir, { recursive: true, mode: 0o700 });

      // Oversized (>16 KiB) journal entry, dangling symlink entry, and directory entry matching pattern.
      await writeFile(join(publishDir, `${prefix}.deadbeef.json`), "x".repeat(20 * 1024));
      await symlink("/nonexistent/target", join(publishDir, `${prefix}.cafebabe.json`));
      await mkdir(join(publishDir, `${prefix}.12345678.json`));

      const settings = await loadSettings(t.root);
      expect(settings.project).toBe("booking-app");

      // Also verify a valid journal entry alongside broken ones still cleans up its dead-PID orphan link.
      const started = await start(t.root, "Only one customer may book a slot at a time.", T1);
      const scaffoldPath = join(t.root.root, started.scaffold);
      const scPrefix = sha256Hex(scaffoldPath).slice(0, 16);
      const orphanTmp = join(dirname(scaffoldPath), `.${basename(scaffoldPath)}.99999999.abcdef12.tmp`);
      await link(scaffoldPath, orphanTmp);
      const st = lstatSync(scaffoldPath);
      const pidns = await readlink("/proc/self/ns/pid").catch(() => null);
      await writeFile(join(publishDir, `${scPrefix}.aaaaaaaa.json`), "y".repeat(20 * 1024));
      await writeFile(
        join(publishDir, `${scPrefix}.bbbbbbbb.json`),
        JSON.stringify({
          path: scaffoldPath,
          tmp: orphanTmp,
          pid: 99999999,
          host: hostname(),
          ...(pidns ? { pidns } : {}),
          dev: st.dev,
          ino: st.ino,
        }),
      );
      expect(lstatSync(scaffoldPath).nlink).toBe(2);
      await cleanOrphanPublishLink(scaffoldPath, publishDir);
      expect(lstatSync(scaffoldPath).nlink).toBe(1);

      // Corrupted non-directory `publish` file under privateDir must also not block loadSettings().
      const t2 = await tempRepo();
      try {
        await writeFile(join(t2.root.privateDir, "publish"), "not a directory\n");
        expect((await loadSettings(t2.root)).project).toBe("booking-app");
      } finally {
        await t2.done();
      }
    });
  });
});
