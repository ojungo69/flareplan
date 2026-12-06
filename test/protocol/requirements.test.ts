import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerRequirement, linkRequirement, requirementQuestions } from "../../src/protocol/requirements.ts";
import { start } from "../../src/protocol/start.ts";
import { rejects, T1, type TempRepo, tempRepo } from "./proposal-path-fixture.ts";

const EN = "When two customers try to book the same table at the same moment, exactly one of them may get it.";
const REQ = "REQ-two-customers-try-book-same";

let t: TempRepo;
beforeEach(async () => {
  t = await tempRepo();
  await start(t.root, EN, T1);
});
afterEach(() => t.done());

const file = () => join(t.root.root, "inputs/requirements/two-customers-try-book-same.yaml");

describe("req answer", () => {
  it("records the answer in the file, keeps its comments and stops asking", async () => {
    const r = await answerRequirement(t.root, REQ, "Q-slot-model", "fixed");
    expect(r).toMatchObject({ id: REQ, file: "inputs/requirements/two-customers-try-book-same.yaml", input: { semantics: { slot_model: "fixed" } } });
    const text = await readFile(file(), "utf8");
    expect(text.startsWith("# Drafted by flareplan start.")).toBe(true);
    expect(text).toContain("slot_model: fixed");
    expect(requirementQuestions(r).map((q) => q.why.params.field)).not.toContain("slot_model");
  });

  it.each([
    ["Q-external-writers", "google-calendar, crm", { external_writers: ["google-calendar", "crm"] }],
    ["Q-external-writers", "none", { external_writers: [] }],
    ["Q-max-propagation-seconds", "30", { max_propagation_seconds: 30 }],
    ["Q-max-propagation-seconds", "none", { max_propagation_seconds: null }],
    ["Q-no-message-loss", "true", { no_message_loss: true }],
    ["Q-source-of-truth", "d1", { source_of_truth: "d1" }],
  ])("parses %s = %s", async (q, value, semantics) => {
    expect((await answerRequirement(t.root, REQ, q, value)).input.semantics).toMatchObject(semantics);
  });

  it("names the questions it knows when the question is unknown", async () => {
    const e = await rejects(answerRequirement(t.root, REQ, "Q-slot-modle", "fixed"));
    expect(e.info).toMatchObject({ code: "E_VALIDATION", path: "argv", got: "Q-slot-modle", did_you_mean: ["Q-slot-model"] });
  });

  it.each([
    ["Q-slot-model", "fixd", { allowed: ["fixed", "arbitrary-overlap", "unknown"], did_you_mean: ["fixed"] }],
    ["Q-max-propagation-seconds", "-1", { expected: "a number of seconds, or none" }],
    ["Q-max-propagation-seconds", "soon", { expected: "a number of seconds, or none" }],
  ])("refuses %s = %s without touching the file", async (q, value, info) => {
    const before = await readFile(file(), "utf8");
    expect((await rejects(answerRequirement(t.root, REQ, q, value))).info).toMatchObject({ code: "E_VALIDATION", path: "--value", ...info });
    expect(await readFile(file(), "utf8")).toBe(before);
  });

  it("reports an unknown requirement with the nearest IDs", async () => {
    const e = await rejects(answerRequirement(t.root, "REQ-two-customers-try-book-sme", "Q-slot-model", "fixed"));
    expect(e.info).toMatchObject({ code: "E_NOT_FOUND", did_you_mean: [REQ] });
  });

  it("refuses an edit that would leave the file invalid", async () => {
    await writeFile(file(), (await readFile(file(), "utf8")).replace("priority: must", "priority: mustt"));
    expect((await rejects(answerRequirement(t.root, REQ, "Q-slot-model", "fixed"))).info).toMatchObject({ code: "E_VALIDATION", path: expect.stringContaining("/priority") });
  });

  it("is the req answer command, which returns the questions still open", async () => {
    const { exit, env } = await t.run(["req", "answer", REQ, "Q-slot-model", "--value", "fixed"]);
    expect(exit).toBe(4);
    expect(env.results[0]).toMatchObject({ requirement: REQ, input: { semantics: { slot_model: "fixed" } } });
    expect(env.actions.map((a) => a.why.params.field)).toEqual(["source_of_truth", "external_writers"]);
    expect((await t.run(["req", "answr", REQ, "Q-slot-model", "--value", "fixed"])).env.errors[0]).toMatchObject({ code: "E_VALIDATION", did_you_mean: ["answer"] });
  });
});

describe("req link", () => {
  it("refuses a code key that is not in the current snapshot and suggests the nearest", async () => {
    const e = await rejects(linkRequirement(t.root, REQ, "kv.read-then-write:src/booking.ts#claimSlt", T1));
    expect(e.info).toMatchObject({ code: "E_VALIDATION", path: "--code", did_you_mean: ["kv.read-then-write:src/booking.ts#claimSlot"] });
  });

  it("refuses a malformed key", async () => {
    expect((await rejects(linkRequirement(t.root, REQ, "claimSlot", T1))).info).toMatchObject({ code: "E_VALIDATION", path: "--code" });
  });

  it("links a key once", async () => {
    const key = "kv.read-then-write:src/booking.ts#claimSlot";
    await linkRequirement(t.root, REQ, key, T1);
    const r = await linkRequirement(t.root, REQ, key, T1);
    expect(r.input.links?.code).toEqual([key]);
    const { env } = await t.run(["req", "link", REQ, "--code", key]);
    expect(env.results[0]).toMatchObject({ input: { links: { code: [key] } } });
  });
});
