import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isTrusted } from "../../src/commands/trust.ts";
import { digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { setHome } from "../../src/core/home-path.ts";
import { saveRegistry } from "../../src/core/registry.ts";
import { Obligation } from "../../src/core/schema/records.ts";
import { writeAdr } from "../../src/protocol/review.ts";
import { madrLangOf } from "../../src/report/madr.ts";
import { NOW, readDecision, run, RUNNERS, type Sandbox, sandbox, seedDecision, withTty, writeUserConfig } from "./helpers-15b.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

describe("human-only verbs refuse without a terminal and write nothing", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("decision review, obligation waive and trust each give E_NEEDS_TTY", async () => {
    const { decision, obligation } = await seedDecision(s);
    for (const argv of [["decision", "review", decision.id], ["obligation", "waive", obligation.id, "--reason", "covered elsewhere"], ["trust"]]) {
      const { exit, env } = await withTty(false, () => run(s, argv));
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_NEEDS_TTY" });
    }
    expect((await readDecision(s, decision.id)).revision).toBe(decision.revision);
    await expect(stat(join(s.home, "config.json"))).rejects.toThrow();
  });
});

describe("flareplan decision review", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("marks the decision and its tests reviewed by a person", async () => {
    const { decision } = await seedDecision(s);
    const { exit, env } = await withTty(true, () => run(s, ["decision", "review", decision.id]));
    expect(exit).toBe(0);
    expect(env.summary).toContain("reviewed by a person");
    const stored = await readDecision(s, decision.id);
    expect(stored).toMatchObject({ review: "reviewed", updated_by: "human", parent_revision: decision.revision });
    expect(stored.obligations.every((o) => o.reviewed_by_human)).toBe(true);
    // explain no longer labels the test agent-authored.
    const explained = await run(s, ["explain", decision.id]);
    expect(explained.env.results[0]).toMatchObject({ obligations: [{ test: { label: "reviewed by a person" } }] });
  });

  it("rewrites the ADR from the reviewed revision, in the language it was written in", async () => {
    const { decision } = await seedDecision(s);
    const root = await s.root();
    const rel = await writeAdr(root, decision, await loadModel(root, { now: NOW }), "ja", []);
    const { exit, env } = await withTty(true, () => run(s, ["decision", "review", decision.id]));
    expect(exit).toBe(0);
    expect(env.results[0]).toMatchObject({ adr: rel });
    const adr = await readFile(join(root.root, rel), "utf8");
    expect(adr).toContain(`revision: ${(await readDecision(s, decision.id)).revision}`);
    expect(adr).toContain("review: reviewed");
    expect(madrLangOf(adr)).toBe("ja");
  });

  it("needs a recorded decision and the review subcommand", async () => {
    const { decision } = await seedDecision(s);
    expect((await withTty(true, () => run(s, ["decision", "accept", decision.id]))).env.errors[0]).toMatchObject({ code: "E_VALIDATION" });
    const missing = await withTty(true, () => run(s, ["decision", "review", "DEC-nothing-0000"]));
    expect(missing.env.errors[0]).toMatchObject({ code: "E_NOT_FOUND" });
  });
});

describe("flareplan obligation waive", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("records a person's waiver with its reason, written by a human", async () => {
    const { decision, obligation } = await seedDecision(s);
    const reason = "covered by the staging soak test; token Bearer abc.def.ghi pasted by mistake";
    const { exit, env } = await withTty(true, () => run(s, ["obligation", "waive", obligation.id, "--reason", reason]));
    expect(exit).toBe(0);
    expect(env.summary).toContain("not a proof");
    const stored = await readDecision(s, decision.id);
    expect(stored.updated_by).toBe("human");
    expect(stored.obligations[0]!.status).toBe("waived");
    expect(stored.obligations[0]!.waived_reason).toContain("covered by the staging soak test");
    // Free text is pattern-redacted before it is stored.
    expect(stored.obligations[0]!.waived_reason).not.toContain("abc.def.ghi");
    // The ADR shows the waiver, from the waived revision, not the open obligation an older one had.
    const adr = await readFile(join((await s.root()).root, (env.results[0] as { adr: string }).adr), "utf8");
    expect(adr).toContain(`revision: ${stored.revision}`);
    expect(adr).toMatch(/: waived, none, `/);
  });

  it("requires a reason", async () => {
    const { obligation } = await seedDecision(s);
    const { exit, env } = await withTty(true, () => run(s, ["obligation", "waive", obligation.id]));
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_VALIDATION" });
  });

  it("redacts emails, contextual and hashed account IDs, home paths, and hidden-char-split tokens before persisting", async () => {
    const { decision, obligation } = await seedDecision(s);
    const knownAcct = "fedcba9876543210fedcba9876543210";
    const ctxAcct = "0123456789abcdef0123456789abcdef";
    const email = ["ops", "example.test"].join("@");
    const homePath = ["", "Users", "example", "repo"].join("/");
    const splitToken = ["sk", "-", "0123456789", "\u200b", "abcdefghijklmno"].join("");
    await saveRegistry({ version: 1, projects: [], accounts: [{ label: "staging", hash: digestText(knownAcct) }] });

    const reason = `Approved by ${email} for account_id ${ctxAcct} and bare ${knownAcct} in ${homePath} ref ${splitToken}`;
    const { exit } = await withTty(true, () => run(s, ["obligation", "waive", obligation.id, "--reason", reason]));
    expect(exit).toBe(0);

    const root = await s.root();
    const rawDecision = await readFile(join(root.ledger, "decisions", `${decision.id}.json`), "utf8");
    for (const secret of [email, ctxAcct, knownAcct, homePath, "sk-0123456789"]) {
      expect(rawDecision).not.toContain(secret);
    }
    const stored = await readDecision(s, decision.id);
    expect(stored.obligations[0]!.waived_reason).toBe(
      "Approved by <redacted> for account_id <account> and bare <account> in <redacted> ref <redacted>",
    );
  });

  it("rejects hidden-character-only reasons with E_VALIDATION", async () => {
    const { decision, obligation } = await seedDecision(s);
    const { exit, env } = await withTty(true, () =>
      run(s, ["obligation", "waive", obligation.id, "--reason", "\u200b\u200c\ufeff"]),
    );
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_VALIDATION" });
    expect((await readDecision(s, decision.id)).revision).toBe(decision.revision);
  });

  it("rejects a reason that expands past 500 characters after redaction with E_VALIDATION", async () => {
    const { decision, obligation } = await seedDecision(s);
    const shortEmail = ["a", "b.co"].join("@"); // 6 chars -> "<redacted>" (10 chars), +4 chars
    const reason = `${"x".repeat(493)} ${shortEmail}`; // 500 chars raw, 504 chars after redaction
    expect(reason.length).toBe(500);
    const { exit, env } = await withTty(true, () => run(s, ["obligation", "waive", obligation.id, "--reason", reason]));
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "too_long" });
    expect((await readDecision(s, decision.id)).revision).toBe(decision.revision);
  });

  it("rejects reasons where a home path survives redaction with E_VALIDATION", async () => {
    const { decision, obligation } = await seedDecision(s);
    const customHome = ["", "srv", "custom-user"].join("/");
    setHome(customHome);
    try {
      const { exit, env } = await withTty(true, () =>
        run(s, ["obligation", "waive", obligation.id, "--reason", `verified under ${customHome}/repo`]),
      );
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "contains_home_path" });
      expect((await readDecision(s, decision.id)).revision).toBe(decision.revision);
    } finally {
      setHome(null);
    }
  });
});

describe("flareplan trust", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("records the repository and its flareplan.yaml digest, keeps the runners, and a changed file needs trust again", async () => {
    await writeUserConfig(s);
    const root = await s.root();
    expect(await isTrusted(root)).toBe(false);
    const { exit } = await withTty(true, () => run(s, ["trust"]));
    expect(exit).toBe(0);
    const config = JSON.parse(await readFile(join(s.home, "config.json"), "utf8"));
    expect(config.runners).toEqual(RUNNERS);
    expect(config.trusted).toEqual([{ repo: root.repo, settings_digest: expect.stringMatching(/^sha256:/) }]);
    expect((await stat(join(s.home, "config.json"))).mode & 0o777).toBe(0o600);
    expect(await isTrusted(root)).toBe(true);

    const settings = join(s.repo, ".flareplan/flareplan.yaml");
    await writeFile(settings, `${await readFile(settings, "utf8")}# edited\n`);
    expect(await isTrusted(root)).toBe(false);
    await withTty(true, () => run(s, ["trust"]));
    expect(await isTrusted(root)).toBe(true);
    // One entry per repository.
    expect(JSON.parse(await readFile(join(s.home, "config.json"), "utf8")).trusted).toHaveLength(1);
  });

  it("keeps the keys of config.json it does not know, and leaves a malformed one untouched", async () => {
    await mkdir(s.home, { recursive: true });
    const extra = { version: 1, runners: RUNNERS, trusted: [], editor: "example-editor", notes: { by: "a person" } };
    await writeFile(join(s.home, "config.json"), JSON.stringify(extra));
    expect((await withTty(true, () => run(s, ["trust"]))).exit).toBe(0);
    expect(JSON.parse(await readFile(join(s.home, "config.json"), "utf8"))).toMatchObject({ editor: "example-editor", notes: { by: "a person" }, runners: RUNNERS, trusted: [{ repo: (await s.root()).repo }] });

    for (const torn of ["{ torn", JSON.stringify({ version: 2, runners: {}, trusted: [] })]) {
      await writeFile(join(s.home, "config.json"), torn);
      const { exit, env } = await withTty(true, () => run(s, ["trust"]));
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_VALIDATION", path: "config.json" });
      expect(await readFile(join(s.home, "config.json"), "utf8")).toBe(torn);
    }
  });

  it("creates config.json when there is none", async () => {
    await withTty(true, () => run(s, ["trust"]));
    expect(JSON.parse(await readFile(join(s.home, "config.json"), "utf8"))).toMatchObject({ version: 1, runners: {}, trusted: [{ repo: (await s.root()).repo }] });
  });
});

describe("Obligation.waived_reason (optional schema field)", () => {
  const base = {
    id: "OBL-single-winner-0001",
    candidate: "d1-conditional-update",
    statement: "one winner",
    level: 1,
    test: { runner: "vitest", file: "t.test.ts", file_digest: `sha256:${"0".repeat(64)}`, args: [] },
    negative_control: null,
    status: "waived",
    last_run: null,
    strength: "none",
    reviewed_by_human: false,
  };

  it("parses with and without it, and refuses an empty reason", () => {
    expect(Obligation.parse(base)).not.toHaveProperty("waived_reason");
    expect(Obligation.parse({ ...base, waived_reason: "covered elsewhere" }).waived_reason).toBe("covered elsewhere");
    expect(Obligation.safeParse({ ...base, waived_reason: "" }).success).toBe(false);
  });
});
