import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureTransport } from "../../../src/collect/account/fixture.ts";
import { takeAccountSnapshot } from "../../../src/collect/account/inventory.ts";
import { clearAccountSnapshot, loadLatestAccountSnapshot, saveAccountSnapshot } from "../../../src/collect/account/store.ts";
import type { Identity, Transport } from "../../../src/collect/account/transport.ts";
import { digestText } from "../../../src/core/canonical.ts";
import { resolveStateRoot, type StateRoot } from "../../../src/core/paths.ts";
import { saveRegistry } from "../../../src/core/registry.ts";
import { AccountSnapshot, OpName } from "../../../src/core/schema/account.ts";

const BASIC = fileURLToPath(new URL("../../../fixtures/account/basic", import.meta.url));
const A = "00000000000000000000000000000001";
const NOW = "2026-12-06T12:00:00.000Z";
const target = { label: "main", accountId: A, profile: "default" };

/** Answers listings with one empty complete page and whoami from `identities`, in order. */
function scripted(identities: Identity[]) {
  let pages = 0;
  const t: Transport = {
    kind: "fixture",
    version: async () => null,
    whoami: async () => identities.shift() ?? { authenticated: false, accounts: [] },
    page: async () => {
      pages++;
      return { kind: "ok", items: [], info: { page: 1, per_page: 100, total_pages: 1, total_count: 0 } };
    },
  };
  return { t, pages: () => pages };
}

describe("takeAccountSnapshot", () => {
  it("stores the account label and hash, never the raw ID, an email or an account name", async () => {
    const snap = await takeAccountSnapshot(fixtureTransport(BASIC, { profile: "default" }), target, OpName.options, NOW);
    expect(AccountSnapshot.parse(snap)).toEqual(snap);
    expect(snap).toMatchObject({ transport: "fixture", cf_version: null, profile: "default", identity_consistent: true, taken_at: NOW });
    expect(snap.account).toEqual({ label: "main", hash: digestText(A) });
    expect(snap.id).toMatch(/^SNAP-account-[0-9a-f]{8}$/);
    const text = JSON.stringify(snap);
    for (const s of [A, "example-account", "user@example.invalid", "scopes"]) expect(text).not.toContain(s);
    expect(snap.operations.map((o) => [o.op, o.status])).toEqual(OpName.options.map((op) => [op, op === "workers.settings" ? "unsupported" : "complete"]));
    expect(snap.resources).toContainEqual({ type: "kv_namespace", id: "0000000000000000000000000000000a", title: "example-title-bookings" });
    expect(snap.resources).toContainEqual({ type: "worker", name: "booking-api", compatibility_date: null });
  });

  it("an unchanged account keeps its digest and ID at another time, so rule results stay reusable", async () => {
    const take = (now: string) => takeAccountSnapshot(fixtureTransport(BASIC, { profile: "default" }), target, OpName.options, now);
    const [first, later] = [await take(NOW), await take("2026-12-07T09:30:00.000Z")];
    expect(later.taken_at).not.toBe(first.taken_at);
    expect([later.id, later.digest]).toEqual([first.id, first.digest]);
    const other = await takeAccountSnapshot(fixtureTransport(BASIC, { profile: "default" }), { ...target, label: "other" }, OpName.options, NOW);
    expect(other.digest).not.toBe(first.digest);
  });

  it("an identity that changes during listing skips every operation and keeps no resources", async () => {
    const { t } = scripted([
      { authenticated: true, accounts: [{ id: A }] },
      { authenticated: true, accounts: [{ id: A }, { id: "0000000000000000000000000000a002" }] },
    ]);
    const snap = await takeAccountSnapshot(t, target, OpName.options, NOW);
    expect(snap.identity_consistent).toBe(false);
    expect(snap.operations.every((o) => o.status === "skipped" && o.reason === "identity_changed")).toBe(true);
    expect(snap.resources).toEqual([]);
  });

  it("another sign-in that reaches the same accounts during listing also skips every operation (spec §8.2)", async () => {
    const { t } = scripted([
      { authenticated: true, accounts: [{ id: A }], principal: digestText("user@example.invalid") },
      { authenticated: true, accounts: [{ id: A }], principal: digestText("other@example.invalid") },
    ]);
    const snap = await takeAccountSnapshot(t, target, OpName.options, NOW);
    expect(snap.identity_consistent).toBe(false);
    expect(snap.operations.every((o) => o.status === "skipped" && o.reason === "identity_changed")).toBe(true);
    expect(snap.resources).toEqual([]);
  });

  it("a target that is no longer reachable lists nothing, and says so rather than claiming a change", async () => {
    const { t, pages } = scripted([{ authenticated: true, accounts: [{ id: "0000000000000000000000000000a002" }] }]);
    const snap = await takeAccountSnapshot(t, target, OpName.options, NOW);
    expect(pages()).toBe(0);
    expect(snap).toMatchObject({ identity_consistent: false, resources: [] });
    expect(snap.operations.every((o) => o.status === "skipped" && o.reason === "target_unreachable")).toBe(true);
    // A cf failure on the first whoami is the same: unreachable, not changed.
    expect((await takeAccountSnapshot(scripted([{ authenticated: false, accounts: [], reason: "cf_failed" }]).t, target, ["kv.namespaces.list"], NOW)).operations[0]).toMatchObject({
      status: "skipped",
      reason: "target_unreachable",
    });
  });
});

describe("account snapshot store", () => {
  let base: string;
  let root: StateRoot;
  const savedHome = process.env.FLAREPLAN_HOME;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-account-")));
    process.env.FLAREPLAN_HOME = join(base, "home");
    root = await resolveStateRoot({ repo: base });
  });

  afterEach(async () => {
    process.env.FLAREPLAN_HOME = savedHome;
    await rm(base, { recursive: true, force: true });
  });

  const snapshot = () => takeAccountSnapshot(fixtureTransport(BASIC, { profile: "default" }), target, ["kv.namespaces.list"], NOW);
  const file = () => join(root.privateDir, "snapshots/account.json");

  it("has no snapshot before the first inspect --account", async () => {
    expect(await loadLatestAccountSnapshot(root)).toBeNull();
  });

  it("keeps the latest snapshot in the private state directory, readable by the owner only", async () => {
    const first = await snapshot();
    await saveAccountSnapshot(root, first);
    await saveAccountSnapshot(root, { ...first, taken_at: "2026-12-06T13:00:00.000Z" });
    expect(await loadLatestAccountSnapshot(root)).toMatchObject({ taken_at: "2026-12-06T13:00:00.000Z" });
    expect((await stat(file())).mode & 0o777).toBe(0o600);
  });

  it("clears the latest snapshot, and clearing when there is none is not an error", async () => {
    await clearAccountSnapshot(root);
    await saveAccountSnapshot(root, await snapshot());
    await clearAccountSnapshot(root);
    expect(await loadLatestAccountSnapshot(root)).toBeNull();
  });

  it("refuses to save a snapshot whose digest does not match, so whatever saves also loads", async () => {
    const s = await snapshot();
    const placeholder = `sha256:${"0".repeat(64)}` as const;
    await expect(saveAccountSnapshot(root, { ...s, digest: placeholder })).rejects.toMatchObject({ code: "E_VALIDATION", info: { got: "bad_digest" } });
    await expect(saveAccountSnapshot(root, { ...s, resources: [] })).rejects.toMatchObject({ info: { got: "bad_digest" } });
    expect(await loadLatestAccountSnapshot(root)).toBeNull();
  });

  // registry.json labels serve every repository on the machine: another one may re-point "main" to another account.
  it("does not hand out a snapshot whose label registry.json now maps to another account", async () => {
    await saveAccountSnapshot(root, await snapshot());
    await saveRegistry({ version: 1, projects: [], accounts: [{ label: "main", hash: digestText("0000000000000000000000000000000b") }] });
    expect(await loadLatestAccountSnapshot(root)).toBeNull();
    // The label still maps to the snapshot's account, or registry.json does not name it: the snapshot stands.
    await saveRegistry({ version: 1, projects: [], accounts: [{ label: "main", hash: digestText(A) }] });
    expect(await loadLatestAccountSnapshot(root)).toMatchObject({ account: { label: "main" } });
    await saveRegistry({ version: 1, projects: [], accounts: [] });
    expect(await loadLatestAccountSnapshot(root)).not.toBeNull();
  });

  it("offers registry repair when a valid snapshot cannot be linked to the current account label", async () => {
    await saveAccountSnapshot(root, await snapshot());
    await writeFile(join(root.home, "registry.json"), "{not json");
    await expect(loadLatestAccountSnapshot(root)).rejects.toMatchObject({
      code: "E_VALIDATION", info: { path: "registry.json", got: "registry_unreadable", fix: { kind: "resolve_conflict", actor: "user" } },
    });
    await saveRegistry({ version: 1, accounts: [], projects: [] });
    expect(await loadLatestAccountSnapshot(root)).toMatchObject({ account: { label: "main" } });
  });

  it("refuses a snapshot edited outside FlarePlan instead of trusting it", async () => {
    await saveAccountSnapshot(root, await snapshot());
    const text = await readFile(file(), "utf8");
    await writeFile(file(), text.replace('"status":"complete"', '"status":"denied"'));
    await expect(loadLatestAccountSnapshot(root)).rejects.toMatchObject({ code: "E_VALIDATION", info: { got: "bad_digest" } });
    await writeFile(file(), "{not json");
    await expect(loadLatestAccountSnapshot(root)).rejects.toMatchObject({ code: "E_VALIDATION", info: { got: "bad_schema" } });
  });
});
