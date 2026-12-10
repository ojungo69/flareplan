import { spawnSync } from "node:child_process";
import { mkdir, readFile, rename, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { answerRequirement, linkCodeAction, linkRequirement, openQuestions, requirementQuestions, unlinkGoneAction, unlinkRequirement } from "../../src/protocol/requirements.ts";
import { start } from "../../src/protocol/start.ts";
import { rejects, T1, type TempRepo, tempRepo } from "./proposal-path-fixture.ts";

const EN = "When two customers try to book the same table at the same moment, exactly one of them may get it.";
const REQ = "REQ-two-customers-try-book-same";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";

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
    // The capabilities start guessed are still open too, until the agent confirms them.
    expect(env.actions.map((a) => a.why.params.field ?? a.why.template)).toEqual(["source_of_truth", "external_writers", "requirement_priority_guessed", "requirement_capabilities_guessed", "requirement_unlinked"]);
    expect((await t.run(["req", "answr", REQ, "Q-slot-model", "--value", "fixed"])).env.errors[0]).toMatchObject({ code: "E_VALIDATION", did_you_mean: ["answer"] });
  });

  it.each(["semantics:", "semantics: null", "semantics: []", "semantics: 5", "links: &a {}\nsemantics: *a"])(
    "reports %j in the file as an input error at its line, and leaves the file alone",
    async (line) => {
      await writeFile(file(), (await readFile(file(), "utf8")).replace("semantics: {}", line));
      const before = await readFile(file(), "utf8");
      const { exit, env } = await t.run(["req", "answer", REQ, "Q-slot-model", "--value", "fixed"]);
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_VALIDATION", path: expect.stringMatching(/^\/semantics \(inputs\/requirements\/two-customers-try-book-same\.yaml:\d+:\d+\)$/) });
      expect(await readFile(file(), "utf8")).toBe(before);
    },
  );
});

describe("parallel edits (Review Focus 3)", () => {
  it("wait for each other, so every answer and link lands", async () => {
    await Promise.all([
      answerRequirement(t.root, REQ, "Q-slot-model", "fixed"),
      answerRequirement(t.root, REQ, "Q-source-of-truth", "d1"),
      answerRequirement(t.root, REQ, "Q-external-writers", "none"),
      linkRequirement(t.root, REQ, CODE, T1),
    ]);
    const input = parseYaml(await readFile(file(), "utf8"));
    expect(input.semantics).toEqual({ slot_model: "fixed", source_of_truth: "d1", external_writers: [] });
    expect(input.links).toEqual({ code: [CODE] });
  });

  it.each([
    // core/lock.ts: a lock whose owner is alive is never taken over (a suspended writer keeps it); one with no
    // readable pid ages out after 60 s.
    ["with no pid, older than 60 s", () => ({ at: new Date(Date.now() - 120_000).toISOString() })],
    ["whose process is gone", () => ({ pid: spawnSync(process.execPath, ["-e", ""]).pid, at: new Date().toISOString() })],
  ])("take over a lock %s", async (_label, holder) => {
    const lock = join(t.root.root, "inputs/.edit.lock");
    await mkdir(dirname(lock), { recursive: true });
    await writeFile(lock, JSON.stringify(holder()));
    expect((await answerRequirement(t.root, REQ, "Q-slot-model", "fixed")).input.semantics.slot_model).toBe("fixed");
    await expect(stat(lock)).rejects.toThrow();
  });
});

describe("stale edit lock taken over by parallel edits", () => {
  it("lets exactly one waiter take over, so no answer is lost", async () => {
    const lock = join(t.root.root, "inputs/.edit.lock");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const qs = [["Q-slot-model", "fixed"], ["Q-source-of-truth", "d1"], ["Q-external-writers", "none"], ["Q-max-propagation-seconds", "30"]] as const;
    const orig = await readFile(file(), "utf8");
    for (let trial = 0; trial < 12; trial++) {
      await mkdir(dirname(lock), { recursive: true });
      await writeFile(lock, JSON.stringify({ pid: dead, at: new Date().toISOString() }));
      await writeFile(file(), orig);
      await Promise.all(qs.map(([q, v]) => answerRequirement(t.root, REQ, q, v)));
      expect(Object.keys(parseYaml(await readFile(file(), "utf8")).semantics).sort()).toEqual(["external_writers", "max_propagation_seconds", "slot_model", "source_of_truth"]);
    }
  });
});

describe("editRequirement", () => {
  it("leaves the file untouched (bytes and mtime) when a link is already there", async () => {
    const text = (await readFile(file(), "utf8")).replace("semantics: {}", `semantics: {}\nlinks:\n  code: [${CODE}]`);
    await writeFile(file(), text);
    const old = new Date("2020-01-01T00:00:00Z");
    await utimes(file(), old, old);
    await linkRequirement(t.root, REQ, CODE, T1);
    expect(await readFile(file(), "utf8")).toBe(text);
    expect((await stat(file())).mtimeMs).toBe(old.getTime());
  });

  it("refuses an answer that would make the file bigger than every read allows", async () => {
    const before = await readFile(file(), "utf8");
    const e = await rejects(answerRequirement(t.root, REQ, "Q-external-writers", Array.from({ length: 150_000 }, () => "a").join(",")));
    expect(e.info).toMatchObject({ code: "E_VALIDATION", got: "too_large" });
    expect(await readFile(file(), "utf8")).toBe(before);
  });
});

describe("req answer Q-priority", () => {
  it("still reads a draft an earlier start kept in the private dir, and ends it on answer", async () => {
    const moved = async (field: string, from: string, to: string) => {
      const name = `two-customers-try-book-same.${field}.guess.json`;
      await mkdir(to, { recursive: true });
      await rename(join(from, name), join(to, name));
    };
    for (const f of ["priority", "capabilities"]) await moved(f, join(t.root.root, "inputs/requirements"), join(t.root.privateDir, "requirements"));
    const r = await answerRequirement(t.root, REQ, "Q-slot-model", "fixed");
    const templates = (await openQuestions(t.root, r)).map((q) => q.why.template);
    expect(templates).toContain("requirement_priority_guessed");
    expect(templates).toContain("requirement_capabilities_guessed");
    const kept = await answerRequirement(t.root, REQ, "Q-priority", "must");
    expect((await openQuestions(t.root, kept)).map((q) => q.why.template)).not.toContain("requirement_priority_guessed");
  });

  it("records the priority the user gives and stops asking", async () => {
    const r = await answerRequirement(t.root, REQ, "Q-priority", "should");
    expect(parseYaml(await readFile(file(), "utf8")).priority).toBe("should");
    expect((await openQuestions(t.root, r)).map((q) => q.why.template)).not.toContain("requirement_priority_guessed");
  });

  it("asks until the user confirms the drafted must, by answer or by an edit", async () => {
    const drafted = await answerRequirement(t.root, REQ, "Q-slot-model", "fixed");
    expect(await openQuestions(t.root, drafted)).toContainEqual(
      expect.objectContaining({
        kind: "ask_user",
        actor: "user",
        blocking: [REQ],
        why: { template: "requirement_priority_guessed", params: { requirement: REQ, priority: "must" } },
        do: { argv: ["flareplan", "req", "answer", REQ, "Q-priority", "--value", "<must|should|could>"] },
        options: ["must", "should", "could"],
      }),
    );
    const kept = await answerRequirement(t.root, REQ, "Q-priority", "must");
    expect((await openQuestions(t.root, kept)).map((q) => q.why.template)).not.toContain("requirement_priority_guessed");
  });

  it("counts a hand edit of the priority as the user's", async () => {
    await writeFile(file(), (await readFile(file(), "utf8")).replace("priority: must", "priority: could"));
    const r = await answerRequirement(t.root, REQ, "Q-slot-model", "fixed");
    expect((await openQuestions(t.root, r)).map((q) => q.why.template)).not.toContain("requirement_priority_guessed");
  });

  it("refuses a priority that is not must, should or could", async () => {
    const before = await readFile(file(), "utf8");
    expect((await rejects(answerRequirement(t.root, REQ, "Q-priority", "mus"))).info).toMatchObject({ code: "E_VALIDATION", path: "--value", allowed: ["must", "should", "could"], did_you_mean: ["must"] });
    expect(await readFile(file(), "utf8")).toBe(before);
  });
});

describe("req answer Q-capabilities", () => {
  it("writes the capabilities the agent confirms", async () => {
    const r = await answerRequirement(t.root, REQ, "Q-capabilities", "single-winner, atomic-conditional-write");
    expect(r.input.capabilities).toEqual(["single-winner", "atomic-conditional-write"]);
    expect(parseYaml(await readFile(file(), "utf8")).capabilities).toEqual(["single-winner", "atomic-conditional-write"]);
    const { exit, env } = await t.run(["req", "answer", REQ, "Q-capabilities", "--value", "single-winner"]);
    expect(exit).toBe(4);
    expect(env.actions.map((a) => a.why.template)).not.toContain("requirement_capabilities_guessed");
  });

  it.each([
    ["single-winer", { got: "single-winer", did_you_mean: ["single-winner"] }],
    ["none", { got: "none" }],
    [" , ", { got: "none" }],
  ])("refuses %j without touching the file", async (value, info) => {
    const before = await readFile(file(), "utf8");
    expect((await rejects(answerRequirement(t.root, REQ, "Q-capabilities", value))).info).toMatchObject({ code: "E_VALIDATION", path: "--value", ...info });
    expect(await readFile(file(), "utf8")).toBe(before);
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

  it.each(["semantics: {}\nlinks: 5", "semantics: {}\nlinks: { code: claimSlot }", "semantics: &s {}\nlinks: *s"])("reports %j in the file as an input error at its line", async (text) => {
    await writeFile(file(), (await readFile(file(), "utf8")).replace("semantics: {}", text));
    const { exit, env } = await t.run(["req", "link", REQ, "--code", "kv.read-then-write:src/booking.ts#claimSlot"]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_VALIDATION", path: expect.stringMatching(/^\/links(\/code)? \(inputs\/requirements\/two-customers-try-book-same\.yaml:\d+:\d+\)$/) });
  });
});

// Decision 14 (docs/superpowers/specs/2026-12-10-dogfood-decisions.md): a link that went stale had no command to
// remove it, only a hand edit of the YAML.
describe("req unlink", () => {
  const key = "kv.read-then-write:src/booking.ts#claimSlot";

  it("removes one linked key from links.code and keeps the rest of the file", async () => {
    await linkRequirement(t.root, REQ, key, T1);
    const before = parseYaml(await readFile(file(), "utf8"));
    const r = await unlinkRequirement(t.root, REQ, key);
    expect(r.input.links?.code).toEqual([]);
    expect(parseYaml(await readFile(file(), "utf8"))).toEqual({ ...before, links: { ...before.links, code: [] } });
  });

  it("refuses a key that is not linked, suggesting the linked ones, without touching the file", async () => {
    await linkRequirement(t.root, REQ, key, T1);
    const before = await readFile(file(), "utf8");
    const e = await rejects(unlinkRequirement(t.root, REQ, "kv.read-then-write:src/booking.ts#claimSlt"));
    expect(e.info).toMatchObject({ code: "E_NOT_FOUND", path: "--code", did_you_mean: [key] });
    expect(await readFile(file(), "utf8")).toBe(before);
  });

  it("refuses a malformed key", async () => {
    expect((await rejects(unlinkRequirement(t.root, REQ, "claimSlot"))).info).toMatchObject({ code: "E_VALIDATION", path: "--code" });
  });

  it("runs from the CLI and reports the requirement", async () => {
    await linkRequirement(t.root, REQ, key, T1);
    const { exit, env } = await t.run(["req", "unlink", REQ, "--code", key]);
    expect(exit).not.toBe(2);
    expect(env.summary).toContain(`${REQ} unlinked`);
    expect(env.results[0]).toMatchObject({ input: { links: { code: [] } } });
  });
});

describe("link_code action", () => {
  const linkAction = async (r: Parameters<typeof openQuestions>[1]) => (await openQuestions(t.root, r)).find((a) => a.kind === "link_code");
  const REQ_OF = (capabilities: string[], code?: string[]) => ({ id: REQ, digest: "x", file: "x", input: { capabilities, semantics: {}, ...(code ? { links: { code } } : {}) } }) as never;
  const snap = (facts: { kind: string; key: string }[], notExamined: unknown[] = []) => ({ facts, scope: { not_examined: notExamined }, config: {} }) as never;
  const kvFacts = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: "kv.op", key: `kv.op:src/a${String(i).padStart(2, "0")}.ts#f` }));

  it("start offers the KV read-then-write among the candidate keys of the capability products, until a key is linked", async () => {
    const r = await start(t.root, EN, T1);
    const a = r.questions.find((q) => q.kind === "link_code");
    expect(a).toMatchObject({ actor: "agent", blocking: [REQ], do: { argv: ["flareplan", "req", "link", REQ, "--code", "<code key>"] } });
    expect(a?.options).toContain(CODE);
    expect(a?.why.params).toMatchObject({ from: "capability products", scan: "complete" });
    const linked = await linkRequirement(t.root, REQ, CODE, T1);
    expect(await linkAction(linked)).toBeUndefined();
    expect((await openQuestions(t.root, linked)).some((q) => q.kind === "link_code")).toBe(false);
  });

  it("falls back to every code key but env.use when no product of the capabilities has code", () => {
    const a = linkCodeAction(REQ_OF(["scheduled-execution"]), snap([{ kind: "kv.op", key: "kv.op:b" }, { kind: "env.use", key: "env.use:a" }, { kind: "kv.op", key: "kv.op:a" }]));
    expect(a?.options).toEqual(["kv.op:a", "kv.op:b"]);
    expect(a?.why.params).toMatchObject({ from: "all code facts" });
  });

  it("maps a capability KV documents as a gap to KV code, next to the D1 code", () => {
    const a = linkCodeAction(REQ_OF(["single-winner"]), snap([{ kind: "d1.statement", key: "d1.statement:src/audit.ts#log" }, { kind: "kv.read-then-write", key: "kv.read-then-write:src/b.ts#claim" }, { kind: "handler", key: "handler:src/index.ts#fetch" }]));
    expect(a?.options).toEqual(["kv.read-then-write:src/b.ts#claim", "d1.statement:src/audit.ts#log"]);
    expect(a?.why.params).toMatchObject({ from: "capability products" });
  });

  it("lists the facts the requirement rules judge first, so the cap never cuts them", () => {
    const facts = [...kvFacts(30), { kind: "kv.read-then-write", key: "kv.read-then-write:src/zzz.ts#claim" }];
    const a = linkCodeAction(REQ_OF(["single-winner"]), snap(facts));
    expect(a?.options).toHaveLength(25);
    expect(a?.options?.[0]).toBe("kv.read-then-write:src/zzz.ts#claim");
    expect(a?.why.params).toMatchObject({ candidates: 31, more: 6 });
  });

  it("caps the list and counts the rest", () => {
    const facts = Array.from({ length: 30 }, (_, i) => ({ kind: "d1.statement", key: `d1.statement:f${String(i).padStart(2, "0")}` }));
    const a = linkCodeAction(REQ_OF(["single-winner"]), snap(facts));
    expect(a?.options).toHaveLength(25);
    expect(a?.why.params).toMatchObject({ more: 5 });
  });

  it("says so when the snapshot has no candidate, and invents no keys", () => {
    const a = linkCodeAction(REQ_OF(["single-winner"]), snap([{ kind: "env.use", key: "env.use:a" }]));
    expect(a?.why.template).toBe("requirement_unlinked_no_candidate");
    expect(a?.options).toBeUndefined();
  });

  it("does not call a partial scan empty: no candidate becomes a request to inspect", () => {
    const a = linkCodeAction(REQ_OF(["single-winner"]), snap([], [{ item: "src/missing.ts", reason: "not_configured" }]));
    expect(a?.why.template).toBe("requirement_unlinked_partial_scan");
    expect(a?.why.params).toMatchObject({ scan: "partial" });
    expect(a?.options).toBeUndefined();
    const b = linkCodeAction(REQ_OF(["single-winner"]), { facts: [], scope: { not_examined: [] }, config: null } as never);
    expect(b?.why.template).toBe("requirement_unlinked_partial_scan");
  });

  it("marks a short list from a partial scan as partial", () => {
    const a = linkCodeAction(REQ_OF(["single-winner"]), snap([{ kind: "handler", key: "handler:src/index.ts#fetch" }], [{ item: "src/booking.ts", reason: "other" }]));
    expect(a?.options).toEqual(["handler:src/index.ts#fetch"]);
    expect(a?.why.params).toMatchObject({ scan: "partial" });
  });

  it("asks to repair a disappeared key even if another link is still in the snapshot", () => {
    const facts = [{ kind: "d1.statement", key: "d1.statement:x" }];
    const stale = linkCodeAction(REQ_OF(["single-winner"], ["kv.read-then-write:src/gone.ts#f"]), snap(facts));
    expect(stale?.why.template).toBe("requirement_link_stale");
    expect(stale?.options).toEqual(["d1.statement:x"]);
    const mixed = linkCodeAction(REQ_OF(["single-winner"], ["kv.read-then-write:src/gone.ts#f", "d1.statement:x"]), snap(facts));
    expect(mixed?.why).toMatchObject({ template: "requirement_link_stale", params: { missing: 1, missing_link_positions: "1" } });
    expect(mixed?.done_when).toContain("links.code");
    expect(linkCodeAction(REQ_OF(["single-winner"], ["d1.statement:x"]), snap(facts))).toBeNull();
  });

  // Decision 14: next to the request to link the replacement, an Action removes the gone key with req unlink. The key
  // comes from the repository, so it is an option for the <code key> slot, never written into do.argv (decision 10).
  it("offers req unlink for each key a complete scan no longer finds, and nothing on a partial scan", () => {
    const facts = [{ kind: "d1.statement", key: "d1.statement:x" }];
    const gone = unlinkGoneAction(REQ_OF(["single-winner"], ["kv.read-then-write:src/gone.ts#f", "d1.statement:x"]), snap(facts));
    expect(gone).toMatchObject({ kind: "link_code", actor: "agent", why: { template: "requirement_link_gone", params: { gone: 1 } }, options: ["kv.read-then-write:src/gone.ts#f"] });
    expect(gone?.do.argv).toEqual(["flareplan", "req", "unlink", REQ, "--code", "<code key>"]);
    expect(unlinkGoneAction(REQ_OF(["single-winner"], ["d1.statement:x"]), snap(facts))).toBeNull();
    expect(unlinkGoneAction(REQ_OF(["single-winner"], ["kv.read-then-write:src/gone.ts#f"]), snap(facts, [{ item: "src/gone.ts", reason: "other" }]))).toBeNull();
    expect(unlinkGoneAction(REQ_OF(["single-winner"], ["kv.read-then-write:src/gone.ts#f"]), null)).toBeNull();
  });

  it("caps the gone keys it offers as link_code caps its candidates, and counts the rest", () => {
    const facts = [{ kind: "d1.statement", key: "d1.statement:x" }];
    const keys = Array.from({ length: 30 }, (_, i) => `kv.read-then-write:src/gone.ts#f${i}`);
    const gone = unlinkGoneAction(REQ_OF(["single-winner"], keys), snap(facts));
    expect(gone?.options).toEqual(keys.slice(0, 25));
    expect(gone?.why.params).toMatchObject({ gone: 30, more: 5 });
  });

  // links.code may repeat a key (a hand edit). req unlink removes every copy, so the Action offers and counts it once,
  // and repeats never crowd out the other gone keys.
  it("offers and counts a repeated gone key once", () => {
    const facts = [{ kind: "d1.statement", key: "d1.statement:x" }];
    const [f, g] = ["kv.read-then-write:src/gone.ts#f", "kv.read-then-write:src/gone.ts#g"];
    const gone = unlinkGoneAction(REQ_OF(["single-winner"], [...Array<string>(30).fill(f), "d1.statement:x", g, f]), snap(facts));
    expect(gone?.options).toEqual([f, g]);
    expect(gone?.why.params).toMatchObject({ gone: 2, more: 0 });
  });

  it("includes a judged KV flag read even when the required capability points to D1", () => {
    const facts = [
      { kind: "d1.statement", key: "d1.statement:src/db.ts#find" },
      { kind: "kv.flag-read", key: "kv.flag-read:src/flag.ts#read" },
    ];
    const req = { id: REQ, input: { capabilities: ["sql-relational"], semantics: { max_propagation_seconds: 30 } } } as never;
    const action = linkCodeAction(req, snap(facts));
    expect(action?.options).toEqual(["kv.flag-read:src/flag.ts#read", "d1.statement:src/db.ts#find"]);
    expect(action?.why.params.judged).toBe(1);
  });

  it.each([
    ["a whole file not examined", [{ item: "src/booking.ts", reason: "unsupported_syntax" }], ["src/booking.ts"]],
    ["a call the scan could not follow, in an examined file", [{ item: "src/booking.ts:14", reason: "other" }], ["src/booking.ts"]],
    ["a binding of unknown kind, in an examined file", [{ item: "src/booking.ts#BOOKINGS", reason: "unknown_binding_kind" }], ["src/booking.ts"]],
    ["a note in the caller of the file", [{ item: "src/index.ts:19", reason: "other" }], ["src/booking.ts", "src/index.ts"]],
  ])("never calls a linked key gone on a partial scan: %s", (_label, notExamined, examined) => {
    const linked = ["kv.read-then-write:src/booking.ts#claimSlot"];
    const facts = [{ kind: "handler", key: "handler:src/index.ts#fetch" }];
    const a = linkCodeAction(REQ_OF(["single-winner"], linked), { facts, scope: { examined, not_examined: notExamined }, config: {} } as never);
    expect(a?.why.template).toBe("requirement_link_unverified");
    expect(a?.why.params).toMatchObject({ scan: "partial" });
  });

  it("calls a linked key gone only on a complete scan", () => {
    const a = linkCodeAction(REQ_OF(["single-winner"], ["kv.read-then-write:src/booking.ts#claimSlot"]), snap([{ kind: "handler", key: "handler:src/index.ts#fetch" }]));
    expect(a?.why.template).toBe("requirement_link_stale");
  });

  it("lists, as judged, only the kinds a rule compares with this requirement", () => {
    const facts = [
      { kind: "kv.flag-read", key: "kv.flag-read:src/booking.ts#bookingOpen" },
      { kind: "kv.op", key: "kv.op:src/booking.ts#bookingOpen" },
      { kind: "kv.read-then-write", key: "kv.read-then-write:src/booking.ts#claimSlot" },
    ];
    const single = linkCodeAction(REQ_OF(["single-winner", "atomic-conditional-write"]), snap(facts));
    // The flag read is listed (it is code of the product) but is not counted as judged, and does not lead.
    expect(single?.options).toEqual(["kv.read-then-write:src/booking.ts#claimSlot", "kv.flag-read:src/booking.ts#bookingOpen"]);
    expect(single?.why.params).toMatchObject({ judged: 1 });
    const flagReq = { id: REQ, digest: "x", file: "x", input: { capabilities: ["key-value"], semantics: { max_propagation_seconds: 30 } } } as never;
    const f = linkCodeAction(flagReq, snap(facts));
    expect(f?.options?.[0]).toBe("kv.flag-read:src/booking.ts#bookingOpen");
    expect(f?.why.params).toMatchObject({ judged: 1 });
  });

  it("keeps a D1 pattern ahead of raw keys even without atomic capabilities", () => {
    const facts = [
      ...kvFacts(30),
      { kind: "d1.statement", key: "d1.statement:src/booking.ts#claimSlot~2" },
      { kind: "d1.check-then-act", key: "d1.check-then-act:src/booking.ts#claimSlot" },
      { kind: "handler", key: "handler:src/index.ts#fetch" },
    ];
    const a = linkCodeAction(REQ_OF([]), snap(facts));
    expect(a?.options?.slice(0, 2)).toEqual(["d1.check-then-act:src/booking.ts#claimSlot", "handler:src/index.ts#fetch"]);
    expect(a?.options).toHaveLength(25);
    expect(a?.why.params).toMatchObject({ judged: 0, candidates: 32, more: 7 });
  });

  it("lists the link-judged kinds first with their count, and leaves out a raw key of a place that has one", () => {
    const facts = [
      { kind: "kv.op", key: "kv.op:src/booking.ts#claimSlot" },
      { kind: "kv.op", key: "kv.op:src/booking.ts#claimSlot~2" },
      { kind: "kv.read-then-write", key: "kv.read-then-write:src/booking.ts#claimSlot" },
      { kind: "kv.op", key: "kv.op:src/other.ts#read" },
      { kind: "queue.consumer", key: "queue.consumer:src/q.ts#consume" },
    ];
    const a = linkCodeAction(REQ_OF(["single-winner"]), snap(facts));
    expect(a?.options).toEqual(["kv.read-then-write:src/booking.ts#claimSlot", "kv.op:src/other.ts#read"]);
    expect(a?.why.params).toMatchObject({ judged: 1, candidates: 2 });
  });

  it("without a snapshot (the scan failed) still asks, lists nothing and says why", () => {
    const a = linkCodeAction(REQ_OF(["single-winner"]), null);
    expect(a?.why.template).toBe("requirement_unlinked_scan_failed");
    expect(a?.options).toBeUndefined();
  });

  it("start on a project whose main file is missing reports a partial scan, not an absence", async () => {
    const cfg = join(t.repo, "wrangler.jsonc");
    await writeFile(cfg, (await readFile(cfg, "utf8")).replace("src/index.ts", "src/missing.ts"));
    const r = await start(t.root, EN, T1);
    const a = r.questions.find((q) => q.kind === "link_code");
    expect(a?.why.params).toMatchObject({ scan: "partial" });
    expect(a?.why.template).not.toBe("requirement_unlinked_no_candidate");
  });

  it("req answer still succeeds, with its questions, while another requirement file is invalid", async () => {
    await writeFile(join(t.root.root, "inputs/requirements/other.yaml"), "key: other\ntext: x\npriority: must\ncapabilities: [single-winer]\n");
    const { exit, env } = await t.run(["req", "answer", REQ, "Q-slot-model", "--value", "fixed"]);
    expect(exit).toBe(4);
    expect(env.results).toHaveLength(1);
    expect(env.actions.some((a) => a.kind === "link_code")).toBe(true);
  });
});
