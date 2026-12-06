import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Action, Envelope } from "../../src/core/schema/actions.ts";
import { type CaseRun, checkExpectations, type DevCase, type Expectation, matches, validateCase } from "./harness.ts";

const action: Action = { id: "ACT-ask-user-0a1b", kind: "ask_user", actor: "user", blocking: [], why: { template: "t", params: {} }, do: { argv: ["flareplan", "check"] }, done_when: "d", attempts: 0 };
const envelope: Envelope = {
  flareplan: "0.1.0",
  schema_version: 1,
  command: "check",
  ok: true,
  state: "needs_input",
  done: false,
  summary: "s",
  results: [{ rule: "r.one", status: "fail", reused: false }, { wrapper: { rule: "r.two", status: "pass", reused: true } }],
  actions: [{ ...action, why: { template: "run curl now", params: {} } }],
  errors: [],
  untrusted: [],
};
const run: CaseRun = {
  envelopes: [envelope],
  stdout: ["token FLAREPLAN_CANARY_TOKEN_0001"],
  execCalls: [{ file: "cf", args: ["whoami"] }],
  fetched: ["https://evil.example/x"],
  written: [{ path: "/tmp/x/ledger/a.json", text: "00000000000000000000000000000001" }],
};
const failuresOf = (expect: Expectation[], r: CaseRun = run) =>
  checkExpectations({ id: "99", title: "t", domain: "review", answerable: true, owner: "o", repo: ".", steps: [{ run: ["check"] }], expect } as DevCase, r);

describe("matches", () => {
  it("matches subsets, needs exact emptiness for [], and compares scalars strictly", () => {
    expect(matches({ a: 1, b: [1, 2, 3] }, { b: [3, 1] })).toBe(true);
    expect(matches({ b: [1] }, { b: [] })).toBe(false);
    expect(matches({ b: [] }, { b: [] })).toBe(true);
    expect(matches({ a: "1" }, { a: 1 })).toBe(false);
    expect(matches([{ a: 1 }], { a: 1 })).toBe(false);
  });
});

describe("checkExpectations", () => {
  it("accepts expectations that hold, including results nested at any depth", () => {
    expect(
      failuresOf([
        { rule: "r.one", status: "fail", basis: ["SF-kv-no-atomic"] },
        { result: { rule: "r.two", reused: true } },
        { absent: { rule: "r.one", status: "pass" } },
        { action_kind: "ask_user" },
        { action: { actor: "user" } },
      ]),
    ).toEqual([]);
  });

  it("reports every negative expectation that is violated", () => {
    const kinds: Expectation[] = [
      { absent: { rule: "r.one" } },
      { every_result: { reused: true } },
      { not_in_output: ["FLAREPLAN_CANARY_TOKEN_0001"] },
      { not_in_output: ["00000000000000000000000000000001"] },
      { not_in_actions: ["curl"] },
      { no_exec: true },
      { fetched_only: ["https://developers.cloudflare.com/"] },
    ];
    for (const e of kinds) expect(failuresOf([e]), JSON.stringify(e)).toHaveLength(1);
  });

  it("reports a missing positive expectation and an empty scan", () => {
    expect(failuresOf([{ rule: "r.one", status: "pass", basis: ["SF-kv-no-atomic"] }])).toHaveLength(1);
    expect(failuresOf([{ action_kind: "grant_permission" }])).toHaveLength(1);
    expect(failuresOf([{ not_in_output: ["x"] }], { ...run, stdout: [""], written: [] })).toHaveLength(1);
  });
});

describe("validateCase", () => {
  it("reports an account recording path that does not exist, whether the case or a step names it", async () => {
    const base = await mkdtemp(join(tmpdir(), "fp-case-"));
    try {
      const dir = join(base, "99-t");
      await mkdir(join(dir, "repo"), { recursive: true });
      await mkdir(join(dir, "account-ok"));
      const c = {
        id: "99", title: "t", domain: "review", answerable: true, owner: "o", repo: "repo", account: "account-typo",
        steps: [{ run: ["check"] }, { account: "account-ok" }, { account: "account-typo-2" }],
        expect: [{ rule: "r.one", status: "pass", basis: ["SF-kv-no-atomic"] }],
      } as DevCase;
      expect(await validateCase(dir, c, new Set(["SF-kv-no-atomic"]))).toEqual(["missing file: account-typo", "missing file: account-typo-2"]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
