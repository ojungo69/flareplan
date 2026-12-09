import { lstatSync } from "node:fs";
import { link, mkdir, readFile, readlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/canonical.ts";
import { loadSettings } from "../../src/core/engine.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { reviewProposal } from "../../src/protocol/review.ts";
import { start } from "../../src/protocol/start.ts";
import { rejects, T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

const T2 = "2026-12-07T10:00:00.000Z";
const EN = "When two customers try to book the same table at the same moment, exactly one of them may get it.";
const DEAD_PID = 99999999;

async function simulateCrashedPublish(targetPath: string, journalDir: string): Promise<string> {
  const tmpName = `.${basename(targetPath)}.${DEAD_PID}.deadbeef.tmp`;
  const orphanTmp = join(dirname(targetPath), tmpName);
  await link(targetPath, orphanTmp);
  await mkdir(journalDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(targetPath);
  const pidns = await readlink("/proc/self/ns/pid").catch(() => null);
  await writeFile(
    join(journalDir, `${sha256Hex(targetPath).slice(0, 16)}.json`),
    JSON.stringify({
      path: targetPath,
      tmp: orphanTmp,
      pid: DEAD_PID,
      host: hostname(),
      ...(pidns ? { pidns } : {}),
      dev: st.dev,
      ino: st.ino,
    }),
    { mode: 0o600 },
  );
  return orphanTmp;
}

describe("Codex round-18 publish-journal recovery before reads", () => {
  let t: TempRepo;

  beforeEach(async () => {
    t = await tempRepo();
  });

  afterEach(() => t.done());

  it("R18-5a: start retry cleans dead-PID orphan publish link on scaffold before reading it", async () => {
    const first = await start(t.root, EN, T1);
    const scaffoldPath = join(t.root.root, first.scaffold);
    await simulateCrashedPublish(scaffoldPath, join(t.root.privateDir, "publish"));
    expect(lstatSync(scaffoldPath).nlink).toBe(2);

    const retried = await start(t.root, EN, T1);
    expect(retried.created).toBe(false);
    expect(retried.requirement).toBe(first.requirement);
    expect(retried.scaffold).toBe(first.scaffold);
    expect(lstatSync(scaffoldPath).nlink).toBe(1);
  });

  it("R18-5b: review --rebase cleans dead-PID orphan publish link on canonical proposal path before reading it", async () => {
    const key = "booking-path";
    await newProposal(t.root, "REQ-no-double-booking", key, T1);
    const templatePath = join(t.root.root, "inputs/proposals/booking-write-path.json");
    const filled = JSON.parse(await readFile(templatePath, "utf8")) as { decision: { key: string } };
    filled.decision.key = key;

    const proposalPath = join(t.root.root, `inputs/proposals/${key}.json`);
    await writeFile(proposalPath, `${JSON.stringify(filled, null, 2)}\n`);
    await writeFile(join(t.root.privateDir, `proposals/${key}.base.json.pending`), "{}\n");
    await simulateCrashedPublish(proposalPath, join(t.root.privateDir, "publish"));
    expect(lstatSync(proposalPath).nlink).toBe(2);

    const rev = await reviewProposal(t.root, proposalPath, { now: T2, rebase: true });
    expect(rev.base).toBe("rebased");
    expect(lstatSync(proposalPath).nlink).toBe(1);
  });

  it("R18-5c: negative control still refuses unjournaled hard link in start retry and review --rebase", async () => {
    const first = await start(t.root, EN, T1);
    const scaffoldPath = join(t.root.root, first.scaffold);
    const rogueStartLink = join(dirname(scaffoldPath), ".rogue-start-hardlink.json");
    await link(scaffoldPath, rogueStartLink);
    expect(lstatSync(scaffoldPath).nlink).toBe(2);

    const startErr = await rejects(start(t.root, EN, T1));
    expect(startErr.code).toBe("E_NOT_ALLOWED");
    expect(startErr.info.got).toBe("hard_link");
    expect(lstatSync(scaffoldPath).nlink).toBe(2);

    const key = "booking-path";
    await newProposal(t.root, "REQ-no-double-booking", key, T1);
    const templatePath = join(t.root.root, "inputs/proposals/booking-write-path.json");
    const filled = JSON.parse(await readFile(templatePath, "utf8")) as { decision: { key: string } };
    filled.decision.key = key;

    const proposalPath = join(t.root.root, `inputs/proposals/${key}.json`);
    await writeFile(proposalPath, `${JSON.stringify(filled, null, 2)}\n`);
    await link(proposalPath, join(dirname(proposalPath), ".rogue-review-hardlink.json"));
    expect(lstatSync(proposalPath).nlink).toBe(2);

    const revErr = await rejects(reviewProposal(t.root, proposalPath, { now: T2, rebase: true }));
    expect(revErr.code).toBe("E_NOT_ALLOWED");
    expect(revErr.info.got).toBe("hard_link");
    expect(lstatSync(proposalPath).nlink).toBe(2);
  });

  it("R18-5d: loadSettings cleans dead-PID orphan publish link on flareplan.yaml before reading it", async () => {
    const yamlPath = join(t.root.root, "flareplan.yaml");
    await simulateCrashedPublish(yamlPath, join(t.root.privateDir, "publish"));
    expect(lstatSync(yamlPath).nlink).toBe(2);

    const settings = await loadSettings(t.root);
    expect(settings.project).toBeTruthy();
    expect(lstatSync(yamlPath).nlink).toBe(1);
  });
});
