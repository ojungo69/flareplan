import { describe, expect, it } from "vitest";
import { ALLOWLIST } from "../../../src/collect/account/allowlist.ts";
import { listingAction } from "../../../src/collect/account/listing.ts";
import type { OpCoverage } from "../../../src/core/schema/account.ts";

const listing = (status: OpCoverage["status"], reason: string | null, error_codes: number[] = []) => ({ op: "kv.namespaces.list" as const, status, reason, error_codes });
const act = (o: ReturnType<typeof listing>, cfVersion: string | null = "1.0.1") => listingAction(o, "test:kv", cfVersion);

describe("listingAction (spec §8.2): who acts on a listing that is not complete", () => {
  it("gives nothing for a complete listing", () => {
    expect(act(listing("complete", null))).toBeNull();
  });

  it("names the permission and its fact from ALLOWLIST for a denied listing, also when a later page is denied", () => {
    const { requiredPermission: permission, fact } = ALLOWLIST["kv.namespaces.list"];
    for (const o of [listing("denied", "requires Workers KV Storage Metadata Read", [10000]), listing("partial", "access_denied", [10000])]) {
      expect(act(o)).toMatchObject({ kind: "grant_permission", actor: "user", why: { template: "listing_denied", params: { op: "kv.namespaces.list", permission, fact } } });
    }
  });

  it("leaves the fact out, never invents one, when ALLOWLIST has none for the operation", () => {
    const op = "workers.settings";
    expect(ALLOWLIST[op].fact).toBeNull();
    const a = listingAction({ op, status: "denied", reason: null, error_codes: [] }, "test:settings", null);
    expect(a?.why.params).toEqual({ op, permission: ALLOWLIST[op].requiredPermission });
  });

  it.each<[OpCoverage["status"], string | null, number[]]>([
    ["partial", "timeout", []],
    ["error", "timeout", []],
    ["partial", "count_mismatch", []],
    ["partial", "cursor_repeat", []],
    ["partial", "listing_changed", []],
    ["error", "cf_not_run", []],
    ["error", "exit_nonzero", [7003]],
    ["skipped", "identity_changed", []],
    ["skipped", null, []],
  ])("lets the agent retry a transient failure (%s, %s)", (status, reason, codes) => {
    const a = act(listing(status, reason, codes));
    expect(a).toMatchObject({ kind: "refresh_snapshot", actor: "agent", why: { template: "listing_incomplete", params: { op: "kv.namespaces.list", status } } });
    expect(a?.do.argv).toEqual(["flareplan", "inspect", "--account"]);
  });

  it.each<[OpCoverage["status"], string | null, number[], string]>([
    ["unsupported", "unparseable_stdout", [], "cf_output_unrecognized"],
    ["unsupported", "empty_stdout", [], "cf_output_unrecognized"],
    ["unsupported", null, [], "cf_output_unrecognized"],
    ["error", "exit_nonzero", [], "cf_call_failed"],
    ["partial", "exit_nonzero", [], "cf_call_failed"],
    ["partial", "unparseable_stdout", [], "cf_output_unrecognized"],
    ["partial", "page_unconfirmed", [], "cf_output_unrecognized"],
    // cf answered another page than the one asked for: it ignored --page, on every run alike.
    ["partial", "page_mismatch", [], "cf_output_unrecognized"],
    ["partial", "total_unknown", [], "cf_output_unrecognized"],
    ["partial", "short_page_inferred", [], "cf_output_unrecognized"],
    ["partial", "max_pages", [], "listing_limit"],
    ["unsupported", "no_cf_command", [], "listing_unsupported"],
  ])("gives the user what re-running cannot change (%s, %s)", (status, reason, codes, template) => {
    // An agent retry would print the same listing again: the drift loop of review focus 5.
    const a = act(listing(status, reason, codes));
    expect(a).toMatchObject({ kind: "ask_user", actor: "user", blocking: [], why: { template, params: { op: "kv.namespaces.list", status, cf_version: "1.0.1" } } });
    expect(a?.why.params.reason).toBe(reason ?? undefined);
  });

  it("names both causes of an exit with no API code, without calling it cf drift", () => {
    // A failed network call exits the same way as a refused flag; only the user can tell them apart.
    const doneWhen = act(listing("error", "exit_nonzero"))?.done_when ?? "";
    expect(doneWhen).toMatch(/flag/);
    expect(doneWhen).toMatch(/network/);
    expect(doneWhen).not.toMatch(/in a shape FlarePlan reads/);
  });

  it("keeps the cf version out when it is unknown, and the salt apart per caller", () => {
    expect(act(listing("partial", "max_pages"), null)?.why.params).not.toHaveProperty("cf_version");
    expect(listingAction(listing("partial", "timeout"), "a", null)?.id).not.toBe(listingAction(listing("partial", "timeout"), "b", null)?.id);
  });
});
