import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { answerRequirement } from "../../src/protocol/requirements.ts";
import { keyFromText, type StartResult, start } from "../../src/protocol/start.ts";
import { rejects, T1, type TempRepo, tempRepo } from "./proposal-path-fixture.ts";

const JA = "同じ予約枠に同時に要求が来ても、確定するのは 1 件だけにする。";
const EN = "When two customers try to book the same table at the same moment, exactly one of them may get it.";

let t: TempRepo;
beforeEach(async () => {
  t = await tempRepo();
});
afterEach(() => t.done());

const read = (rel: string) => readFile(join(t.root.root, rel), "utf8");

describe("start", () => {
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
  ])("refuses %s before it initializes anything", async (_label, text) => {
    await rm(join(t.root.root, "flareplan.yaml"));
    expect(await rejects(start(t.root, text, T1))).toMatchObject({ code: "E_VALIDATION", info: { path: "argv" } });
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
  const guessFile = (key: string) => join(t.root.privateDir, `requirements/${key}.guess.json`);

  it("stay guessed across runs, with an Action that names the confirming step", async () => {
    const first = await start(t.root, EN, T1);
    expect(confirmations(first)).toEqual([
      expect.objectContaining({
        kind: "fill_requirement",
        actor: "agent",
        why: { template: "requirement_capabilities_guessed", params: { requirement: first.requirement, capabilities: "single-winner" } },
        do: { argv: ["flareplan", "req", "answer", first.requirement, "Q-capabilities", "--value", "<capability ids, comma-separated>"] },
      }),
    ]);
    // The guess is kept apart from the file the agent edits.
    const key = first.requirement.slice(4);
    expect((await stat(guessFile(key))).mode & 0o777).toBe(0o600);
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
