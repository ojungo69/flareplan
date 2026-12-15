import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildCodeSnapshot } from "../../src/collect/code/snapshot.ts";
import { containsHomePath, expandHomePath, setHome } from "../../src/core/home-path.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { answerRequirement, capabilitiesSource } from "../../src/protocol/requirements.ts";
import { cliPath, readAgentJson } from "../../src/protocol/review.ts";
import { keyFromText, type StartResult, start } from "../../src/protocol/start.ts";
import { rejects, T1, type TempRepo, tempRepo } from "./proposal-path-fixture.ts";

const JA = "同じ予約枠に同時に要求が来ても、確定するのは 1 件だけにする。";
const EN = "When two customers try to book the same table at the same moment, exactly one of them may get it.";

vi.mock(import("../../src/collect/code/snapshot.ts"), async (original) => {
  const scan = await original();
  return { ...scan, buildCodeSnapshot: vi.fn(scan.buildCodeSnapshot) };
});

let t: TempRepo;
beforeEach(async () => {
  t = await tempRepo();
});
afterEach(() => t.done());

const read = (rel: string) => readFile(join(t.root.root, rel), "utf8");

describe("start", () => {
  it("does not turn the generated truncated title into a second independent requirement", async () => {
    const statement = "Create a custom TCP proxy for a legacy inventory service on our own network through a public hostname with a Worker origin.";
    const r = await start(t.root, statement, T1);
    const draft = parseYaml(await read(r.requirementFile));
    expect(draft.title).toMatch(/…$/);
    expect(draft.capabilities).not.toContain("custom-tcp-proxy");
    expect(r.discover.capabilities).toEqual(draft.capabilities);
    expect(r.discover.candidates.flatMap(c => c.products)).not.toContain("spectrum");
  });

  it.each([
    ["Do not store recorded video. Stream live video.", "video-storage"],
    ["Do not control a browser. Export a page as PDF.", "browser-automation"],
    ["Do not issue short-lived S3-compatible download links.", "signed-object-download"],
  ])("keeps refused operations out of a draft for %s", async (query, denied) => {
    const r = await start(t.root, query, T1);
    expect(parseYaml(await read(r.requirementFile)).capabilities).not.toContain(denied);
    expect(r.discover.capabilities).not.toContain(denied);
  });

  it("keeps a declined browser job out of the generated requirement and alternatives", async () => {
    const r = await start(t.root, "No browser automation. Take a screenshot.", T1);
    const draft = parseYaml(await read(r.requirementFile));
    expect(draft.capabilities).toContain("browser-page-export");
    expect(draft.capabilities).not.toContain("browser-automation");
    expect(r.discover.capabilities).toEqual(draft.capabilities);
  });

  it("drafts a requirement from Japanese text with guessed capabilities and asks the user for slot_model", async () => {
    const r = await start(t.root, JA, T1);
    expect(r.created).toBe(true);
    expect(r.requirement).toMatch(/^REQ-req-[0-9a-f]{8}$/);
    const text = await read(r.requirementFile);
    expect(text.startsWith("# Drafted by flareplan start.")).toBe(true);
    const draft = parseYaml(text);
    // Byte-exact round trip of the user's words; keys and IDs stay ASCII.
    expect(draft).toMatchObject({ key: r.requirement.slice(4), title: JA, statement: JA, priority: "must", semantics: {} });
    expect(draft.capabilities).toContain("single-winner");
    expect(r.discover.capabilities_source).toBe("guessed");
    expect(r.discover.candidates.map((c) => c.kind)).toEqual(expect.arrayContaining(["status-quo", "minimal-change"]));

    const slot = r.questions.find((q) => q.why.params.field === "slot_model");
    expect(slot).toMatchObject({
      kind: "ask_user",
      actor: "user",
      blocking: [r.requirement],
      why: { template: "requirement_semantics_missing" },
      do: { argv: ["flareplan", "req", "answer", r.requirement, "Q-slot-model", "--value", "<fixed|arbitrary-overlap|unknown>"] },
      options: ["fixed", "arbitrary-overlap", "unknown"],
    });
    // The user's text is data: it never enters an Action's why or do.
    expect(JSON.stringify(r.questions)).not.toContain("予約");
  });

  it("writes a proposal scaffold and keeps its base in the private state dir, not in the input file", async () => {
    const r = await start(t.root, EN, T1);
    expect(r.scaffold).toBe(`inputs/proposals/${r.requirement.slice(4)}.json`);
    const scaffold = await read(r.scaffold);
    expect(scaffold).toContain("TODO");
    expect(scaffold).not.toContain("sha256:");
    const basePath = join(t.root.privateDir, `proposals/${r.requirement.slice(4)}.base.json`);
    expect((await stat(basePath)).mode & 0o777).toBe(0o600);
    const base = JSON.parse(await readFile(basePath, "utf8"));
    expect(base).toMatchObject({ version: 1, requirement: r.requirement, created_at: T1 });
    expect(Object.keys(base.facts)).toContain("SF-kv-no-atomic");
  });

  it("makes an ASCII key from English words and returns the discover result", async () => {
    const r = await start(t.root, EN, T1);
    expect(r.requirement).toBe("REQ-two-customers-try-book-same");
    expect(r.discover.capabilities).toEqual(["single-winner"]);
    expect(r.discover.candidates).toContainEqual(expect.objectContaining({ kind: "status-quo", missing: ["single-winner"] }));
  });

  it("reuses the requirement and the scaffold for the same text, keeping the agent's edits", async () => {
    const first = await start(t.root, EN, T1);
    const file = join(t.root.root, first.requirementFile);
    await writeFile(file, (await readFile(file, "utf8")).replace("semantics: {}", "semantics: { slot_model: fixed }"));
    await writeFile(join(t.root.root, first.scaffold), "{}\n");
    const again = await start(t.root, `  ${EN}\n`, "2026-12-07T10:00:00.000Z");
    expect(again.created).toBe(false);
    expect(again.requirement).toBe(first.requirement);
    expect(await readFile(file, "utf8")).toContain("slot_model: fixed");
    expect(await read(first.scaffold)).toBe("{}\n");
    expect(again.questions.some((q) => q.why.params.field === "slot_model")).toBe(false);
    // Answering a question confirms nothing about the capabilities: they are still the lexicon's guess.
    expect(again.discover.capabilities_source).toBe("guessed");
    expect(again.questions.map((q) => q.why.template)).toContain("requirement_capabilities_guessed");
  });

  it("gives a different requirement with the same first words its own key", async () => {
    const a = await start(t.root, EN, T1);
    const b = await start(t.root, `${EN} Even on public holidays.`, T1);
    expect(b.requirement).not.toBe(a.requirement);
    expect(b.requirement.startsWith(`${a.requirement}-`)).toBe(true);
  });

  it("round-trips text with colons, comment marks and several lines", async () => {
    const text = "Booking: two people, one slot # not a comment\n  second line with 'quotes' and \"more\"\nthird: 二重予約";
    const r = await start(t.root, text, T1);
    expect(parseYaml(await read(r.requirementFile)).statement).toBe(text);
  });

  it.each([
    ["empty text", "   "],
    ["text over 2000 characters", "x ".repeat(1001)],
  ])("refuses %s before it initializes or writes anything", async (_label, text) => {
    await rm(join(t.root.root, "flareplan.yaml"));
    const files = async () => [...(await readdir(t.root.root, { recursive: true })), ...(await readdir(t.root.privateDir, { recursive: true }))].sort();
    const before = await files();
    expect(await rejects(start(t.root, text, T1))).toMatchObject({ code: "E_VALIDATION", info: { path: "argv" } });
    // Not left to today's init stub, which refuses a missing flareplan.yaml: a real init would create it.
    expect(await files()).toEqual(before);
    expect(before).not.toContain("flareplan.yaml");
  });

  it("asks the user to confirm the priority it drafted as must", async () => {
    const r = await start(t.root, EN, T1);
    expect(r.questions).toContainEqual(
      expect.objectContaining({ kind: "ask_user", actor: "user", why: { template: "requirement_priority_guessed", params: { requirement: r.requirement, priority: "must" } } }),
    );
  });

  it.each([
    "Only one user can claim a coupon code",
    "Two customers must never both book the same slot; only one booking may win",
  ])("puts the KV pattern first even when no capability was guessed for %s", async (statement) => {
    const r = await start(t.root, statement, T1);
    const key = "kv.read-then-write:src/booking.ts#claimSlot";
    expect(r.discover.capabilities).toEqual([]);
    expect(r.questions).toContainEqual(expect.objectContaining({ kind: "fill_requirement", why: expect.objectContaining({ template: "requirement_capabilities_missing" }) }));
    const link = r.questions.find((q) => q.kind === "link_code");
    expect(link?.options).toEqual([key, "handler:src/index.ts#fetch"]);
    expect(link?.why.params).toMatchObject({ judged: 0, candidates: 2 });

    await t.run(["req", "link", r.requirement, "--code", key]);
    await t.run(["req", "answer", r.requirement, "Q-capabilities", "--value", "single-winner"]);
    expect((await t.run(["check"])).env.results).toContainEqual(expect.objectContaining({
      rule: "kv.atomic-requirement", subject: key, status: "fail", message: expect.stringContaining(r.requirement),
    }));
  });

  it("hands discover a list that is still guessed, so discover says so too (spec §10)", async () => {
    const r = await start(t.root, EN, T1);
    const { env } = await t.run(["discover", r.requirement]);
    expect(env.results[0]).toMatchObject({ capabilities: ["single-winner"], capabilities_source: "guessed" });
    expect(env.actions.map((a) => a.why.template)).toContain("discover.confirm-capabilities");
    await answerRequirement(t.root, r.requirement, "Q-capabilities", "single-winner");
    expect((await t.run(["discover", r.requirement])).env.results[0]).toMatchObject({ capabilities_source: "declared" });
  });

  it("names its files so the CLI takes them back, relative to the repo", async () => {
    const { env } = await t.run(["start", EN]);
    const { file, scaffold } = env.results[0] as { file: string; scaffold: string };
    expect(scaffold).toBe(".flareplan/inputs/proposals/two-customers-try-book-same.json");
    expect(parseYaml(await readFile(join(t.repo, file), "utf8")).statement).toBe(EN);
    // Found and read: what stops it is the scaffold's own TODO markers.
    for (const argv of [["review", scaffold], ["proposal", "validate", scaffold]]) {
      expect((await t.run(argv)).env.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "TODO" });
    }
    expect((await t.run(["proposal", "new", "REQ-two-customers-try-book-same", "--key", "second-path"])).env.results[0]).toMatchObject({
      scaffold: ".flareplan/inputs/proposals/second-path.json",
    });
    expect((await t.run(["req", "answer", "REQ-two-customers-try-book-same", "Q-slot-model", "--value", "fixed"])).env.results[0]).toMatchObject({ file });
  });

  it("names its files without exposing home paths when the state root is outside the repo", async () => {
    const state = join(t.base, "home", "elsewhere");
    await cp(join(t.repo, ".flareplan"), state, { recursive: true });
    const { env } = await t.run(["start", EN, "--state-dir", state]);
    const { scaffold } = env.results[0] as { scaffold: string };
    expect(containsHomePath(scaffold)).toBe(false);
    expect(scaffold).toBe(join(state, "inputs/proposals/two-customers-try-book-same.json"));
    for (const argv of [["review", scaffold, "--state-dir", state], ["proposal", "validate", scaffold, "--state-dir", state]]) {
      expect((await t.run(argv)).env.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "TODO" });
    }
  });

  it("shortens paths under $HOME with ~/ across start, req, proposal new, and review conflicts, and accepts them back without shell expansion", async () => {
    const savedHome = process.env.HOME;
    const savedFlareplanHome = process.env.FLAREPLAN_HOME;
    const fakeHome = join(t.base, "user-home");
    const state = join(fakeHome, ".flareplan", "test-state");
    await mkdir(join(fakeHome, ".flareplan"), { recursive: true });
    await cp(join(t.repo, ".flareplan"), state, { recursive: true });
    process.env.HOME = fakeHome;
    delete process.env.FLAREPLAN_HOME;
    try {
      const current = homedir();
      expect(current).toBe(fakeHome);

      const started = await t.run(["start", EN, "--state-dir", state]);
      expect(started.out).not.toContain(current);
      const { requirement, file, scaffold } = started.env.results[0] as { requirement: string; file: string; scaffold: string };
      expect(file).toBe("~/.flareplan/test-state/inputs/requirements/two-customers-try-book-same.yaml");
      expect(scaffold).toBe("~/.flareplan/test-state/inputs/proposals/two-customers-try-book-same.json");
      expect(containsHomePath(file)).toBe(false);
      expect(containsHomePath(scaffold)).toBe(false);

      const answered = await t.run(["req", "answer", requirement, "Q-slot-model", "--value", "fixed", "--state-dir", state]);
      expect(answered.out).not.toContain(current);
      expect(answered.env.results[0]).toMatchObject({ file });

      const created = await t.run(["proposal", "new", requirement, "--key", "second-path", "--state-dir", state]);
      expect(created.out).not.toContain(current);
      const secondScaffold = (created.env.results[0] as { scaffold: string }).scaffold;
      expect(secondScaffold).toBe("~/.flareplan/test-state/inputs/proposals/second-path.json");
      expect(containsHomePath(secondScaffold)).toBe(false);

      // Follow-up commands accept the ~/ path directly without shell tilde expansion.
      for (const argv of [["review", scaffold, "--state-dir", state], ["proposal", "validate", scaffold, "--state-dir", state]]) {
        const res = await t.run(argv);
        expect(res.out).not.toContain(current);
        expect(res.env.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "TODO" });
      }

      // Fill the scaffold with a valid proposal citing src/booking.ts, then modify src/booking.ts to trigger a conflict.
      const scaffoldPath = join(state, "inputs/proposals/two-customers-try-book-same.json");
      const validProposal = {
        proposal_version: 1,
        decision: { key: "two-customers-try-book-same", existing: null },
        title: "Use Durable Object for booking serialization",
        requirements: [requirement],
        context: "Two customers must not book the same slot.",
        drivers: ["single-winner"],
        candidates: [
          {
            key: "kv-current",
            kind: "status-quo",
            title: "Current KV read-then-write",
            products: ["kv"],
            claims: [
              {
                about: requirement,
                verdict: "contradicts",
                text: "KV is eventually consistent and has no atomic conditional write.",
                evidence: [{ fact: "SF-kv-no-atomic" }, { code: "kv.read-then-write:src/booking.ts#claimSlot" }],
              },
            ],
          },
          {
            key: "durable-object",
            kind: "minimal-change",
            title: "Per-slot Durable Object",
            products: ["durable-objects"],
            claims: [
              {
                about: requirement,
                verdict: "supports",
                text: "Durable Objects serialize writes per slot.",
                evidence: [{ fact: "SF-kv-no-atomic" }],
              },
            ],
          },
        ],
        selected: "durable-object",
        not_selected: [
          {
            candidate: "kv-current",
            state: "rejected",
            reason: "Cannot prevent double booking.",
            reconsider_when: [{ fact_changed: "SF-kv-no-atomic" }],
          },
        ],
      };
      await writeFile(scaffoldPath, `${JSON.stringify(validProposal, null, 2)}\n`);
      expect((await t.run(["proposal", "validate", scaffold, "--state-dir", state])).env.results[0]).toMatchObject({ valid: true });
      const recorded = await t.run(["review", scaffold, "--state-dir", state]);
      expect(recorded.out).not.toContain(current);
      expect(recorded.env.errors).toEqual([]);

      const bookingFile = join(t.repo, "src/booking.ts");
      await writeFile(bookingFile, `${await readFile(bookingFile, "utf8")}\n// input changed after review\n`);

      const conflict = await t.run(["review", scaffold, "--state-dir", state]);
      expect(conflict.out).not.toContain(current);
      expect(conflict.env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT" });
      const fix = conflict.env.errors[0]!.fix!;
      expect(fix.do.argv).toEqual(["flareplan", "review", scaffold, "--rebase"]);
      expect(fix.done_when).toContain(scaffold);
      expect(containsHomePath(fix.done_when)).toBe(false);

      // Running the suggested follow-up command (without shell tilde expansion) succeeds.
      const rebased = await t.run([...fix.do.argv.slice(1), "--state-dir", state]);
      expect(rebased.out).not.toContain(current);
      expect(rebased.env.errors).toEqual([]);
      expect(rebased.env.results[0]).toMatchObject({ decision: { status: "proposed" } });
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedFlareplanHome === undefined) delete process.env.FLAREPLAN_HOME;
      else process.env.FLAREPLAN_HOME = savedFlareplanHome;
    }
  });

  it("expands only leading ~/ or ~\\ in expandHomePath and readAgentJson, and preserves security checks", async () => {
    const fakeHome = join(t.base, "tilde-home");
    const state = join(fakeHome, ".flareplan", "proj");
    await mkdir(join(state, "inputs/proposals"), { recursive: true });
    await cp(join(t.repo, ".flareplan"), state, { recursive: true });
    const propPath = join(state, "inputs/proposals/sample.json");
    await writeFile(propPath, '{"ok":true}\n');
    const outsidePath = join(fakeHome, "outside.json");
    await writeFile(outsidePath, '{"outside":true}\n');

    const savedFlareplanHome = process.env.FLAREPLAN_HOME;
    process.env.FLAREPLAN_HOME = join(fakeHome, ".flareplan");
    setHome(fakeHome);
    try {
      expect(expandHomePath("~/.flareplan/proj/a.json")).toBe(join(fakeHome, ".flareplan/proj/a.json"));
      expect(expandHomePath("~\\.flareplan\\proj\\a.json")).toBe(join(fakeHome, ".flareplan\\proj\\a.json"));
      expect(expandHomePath("~otheruser/a.json")).toBe("~otheruser/a.json");
      expect(expandHomePath("~")).toBe("~");

      const root = await resolveStateRoot({ repo: t.repo, stateDir: state });
      const read = await readAgentJson(root, "~/.flareplan/proj/inputs/proposals/sample.json", "a proposal JSON file");
      expect(read.value).toEqual({ ok: true });
      expect(read.arg).toBe("~/.flareplan/proj/inputs/proposals/sample.json");

      // Secrets files and out-of-root files are still rejected.
      expect(await rejects(readAgentJson(root, "~/.env", "a proposal JSON file"))).toMatchObject({ code: "E_NOT_ALLOWED", info: { got: "secrets_file" } });
      expect(await rejects(readAgentJson(root, "~/.dev.vars", "a proposal JSON file"))).toMatchObject({ code: "E_NOT_ALLOWED", info: { got: "secrets_file" } });
      expect(await rejects(readAgentJson(root, "~/outside.json", "a proposal JSON file"))).toMatchObject({ code: "E_OUT_OF_ROOT" });

      // Custom FLAREPLAN_HOME outside $HOME whose path matches a standard home-path pattern never emits a home path.
      setHome("/srv/custom-home");
      const syntheticRoot = { ...root, root: "/home/shared/flareplan/proj", home: "/home/shared/flareplan" };
      const shown = cliPath(syntheticRoot, "/home/shared/flareplan/proj/inputs/proposals/sample.json");
      expect(shown).toBe("inputs/proposals/sample.json");
      expect(containsHomePath(shown)).toBe(false);
    } finally {
      setHome(null);
      if (savedFlareplanHome === undefined) delete process.env.FLAREPLAN_HOME;
      else process.env.FLAREPLAN_HOME = savedFlareplanHome;
    }
  });

  it("is a CLI command that prints the discover result and waits on the user", async () => {
    const { exit, env } = await t.run(["start", EN]);
    expect(exit).toBe(4);
    expect(env.state).toBe("blocked_on_human");
    expect(env.results[0]).toMatchObject({ requirement: "REQ-two-customers-try-book-same", capabilities: ["single-winner"], directory: { status: "not_checked" } });
    expect(env.actions.map((a) => a.kind)).toEqual(expect.arrayContaining(["ask_user", "fill_requirement", "fetch_source"]));
    expect((await t.run(["start"])).exit).toBe(2);
  });
});

describe("guessed capabilities (spec §10: the agent confirms them)", () => {
  const confirmations = (r: StartResult) => r.questions.filter((q) => q.why.template === "requirement_capabilities_guessed");
  const guessFile = (key: string) => join(t.root.root, `inputs/requirements/${key}.capabilities.guess.json`);

  it("stay guessed across runs, with an Action that names the confirming step", async () => {
    const first = await start(t.root, EN, T1);
    expect(confirmations(first)).toEqual([
      expect.objectContaining({
        kind: "fill_requirement",
        actor: "agent",
        why: { template: "requirement_capabilities_guessed", params: { requirement: first.requirement, capabilities: "single-winner" } },
        do: { argv: ["flareplan", "req", "answer", first.requirement, "Q-capabilities", "--value", "<capability ids, comma-separated>"] },
        // Found in the B/C pilot: without the vocabulary the agent had to send a wrong ID to learn it.
        options: expect.arrayContaining(["single-winner", "atomic-conditional-write", "at-least-once-delivery"]),
      }),
    ]);
    // The guess is kept beside the requirement, apart from the file the agent edits.
    const key = first.requirement.slice(4);
    expect((await stat(guessFile(key))).isFile()).toBe(true);
    expect(JSON.parse(await readFile(guessFile(key), "utf8"))).toEqual(["single-winner"]);

    const again = await start(t.root, EN, T1);
    expect(again.discover.capabilities_source).toBe("guessed");
    expect(confirmations(again)).toHaveLength(1);
  });

  it("are declared once the agent keeps them with req answer Q-capabilities", async () => {
    const first = await start(t.root, EN, T1);
    await answerRequirement(t.root, first.requirement, "Q-capabilities", "single-winner");
    const again = await start(t.root, EN, T1);
    expect(again.discover.capabilities_source).toBe("declared");
    expect(confirmations(again)).toEqual([]);
  });

  it("are declared once the agent edits the list", async () => {
    const first = await start(t.root, EN, T1);
    const file = join(t.root.root, first.requirementFile);
    await writeFile(file, (await readFile(file, "utf8")).replace("  - single-winner\n", "  - single-winner\n  - atomic-conditional-write\n"));
    const again = await start(t.root, EN, T1);
    expect(again.discover).toMatchObject({ capabilities: ["single-winner", "atomic-conditional-write"], capabilities_source: "declared" });
    expect(confirmations(again)).toEqual([]);
  });

  it("stay guessed when the record of the guess cannot be read", async () => {
    const first = await start(t.root, EN, T1);
    await writeFile(guessFile(first.requirement.slice(4)), "{not json");
    expect((await start(t.root, EN, T1)).discover.capabilities_source).toBe("guessed");
  });
});

describe("keyFromText", () => {
  it("skips stop words, keeps at most five words and 40 characters", () => {
    expect(keyFromText(EN)).toBe("two-customers-try-book-same");
    expect(keyFromText("Notify the customer once").length).toBeLessThanOrEqual(40);
  });
  it("falls back to a stable hash key when there are too few ASCII words", () => {
    expect(keyFromText(JA)).toMatch(/^req-[0-9a-f]{8}$/);
    expect(keyFromText(JA)).toBe(keyFromText(JA));
    expect(keyFromText("D1 で予約を確定する")).toMatch(/^req-[0-9a-f]{8}$/);
  });
});

describe("start in a shared state root", () => {
  it("lets requirement edits finish during the scan and uses the updated requirement", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const scan = await vi.importActual<typeof import("../../src/collect/code/snapshot.ts")>("../../src/collect/code/snapshot.ts");
    vi.mocked(buildCodeSnapshot).mockImplementationOnce(async (...args) => {
      const snapshot = await scan.buildCodeSnapshot(...args);
      entered.resolve();
      await release.promise;
      return snapshot;
    });
    const starting = start(t.root, EN, T1);
    await entered.promise;
    const answer = answerRequirement(t.root, "REQ-two-customers-try-book-same", "Q-capabilities", "key-value").finally(release.resolve);
    const [result] = await Promise.all([starting, answer]);
    expect(result.discover).toMatchObject({ capabilities: ["key-value"], capabilities_source: "declared" });
  });
  it("keeps the guess where another checkout sees it: a different privateDir still reads the capabilities as guessed", async () => {
    const r = await start(t.root, EN, T1);
    const req = { id: r.requirement, input: { key: r.requirement.slice(4), capabilities: ["single-winner"] } } as never;
    expect(await capabilitiesSource({ ...t.root, privateDir: join(t.base, "other-machine") }, req)).toBe("guessed");
  });

  it("gives two concurrent starts with the same first words two requirements, each with its own statement", async () => {
    const a = `${EN} Variant A`;
    const b = `${EN} Variant B`;
    const [ra, rb] = await Promise.all([start(t.root, a, T1), start(t.root, b, T1)]);
    expect(ra.requirement).not.toBe(rb.requirement);
    expect(parseYaml(await read(ra.requirementFile)).statement).toBe(a);
    expect(parseYaml(await read(rb.requirementFile)).statement).toBe(b);
  });

  it("does not hand another requirement's proposal over as this one's scaffold", async () => {
    const proposal = "inputs/proposals/two-customers-try-book-same.json";
    await mkdir(join(t.root.root, "inputs/proposals"), { recursive: true });
    await writeFile(join(t.root.root, proposal), JSON.stringify({ requirements: ["REQ-a"], decision: { key: "two-customers-try-book-same" } }));
    const r = await start(t.root, EN, T1);
    expect(r.requirement).not.toBe("REQ-two-customers-try-book-same");
    expect(r.scaffold).not.toBe(proposal);
    expect(JSON.parse(await read(r.scaffold)).requirements).toEqual([r.requirement]);
    expect(JSON.parse(await read(proposal)).requirements).toEqual(["REQ-a"]);
  });

  it("does not reuse an orphaned proposal whose requirement ID collides", async () => {
    const old = await start(t.root, `${EN} Variant A`, T1);
    await rm(join(t.root.root, old.requirementFile));
    const fresh = await start(t.root, `${EN} Variant B`, T1);
    expect(fresh.requirement).not.toBe(old.requirement);
    expect(fresh.scaffold).not.toBe(old.scaffold);
    expect(JSON.parse(await read(old.scaffold)).requirements).toEqual([old.requirement]);
  });

  it("refuses to return a foreign proposal even when the requirement already exists", async () => {
    const old = await start(t.root, EN, T1);
    await writeFile(join(t.root.root, old.scaffold), JSON.stringify({ requirements: ["REQ-no-double-booking"] }));
    await expect(start(t.root, EN, T1)).rejects.toMatchObject({ code: "E_VALIDATION" });
  });
});
