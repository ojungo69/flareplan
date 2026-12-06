import { describe, expect, it } from "vitest";
import { FlareplanError } from "../../src/core/errors.ts";
import { assertId, assertKey, makeId } from "../../src/core/ids.ts";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof FlareplanError ? e.code : "not a FlareplanError";
  }
  return undefined;
}

describe("assertId", () => {
  it("accepts a valid ID and returns it", () => {
    expect(assertId("DEC-booking-write-path-3f9a")).toBe("DEC-booking-write-path-3f9a");
    expect(assertId("PKT-booking-write-path-3f9a-d1", "PKT")).toBe("PKT-booking-write-path-3f9a-d1");
  });

  it.each([
    ["path traversal", "DEC-../x"],
    ["lowercase kind", "dec-a"],
    ["uppercase body", "DEC-Booking"],
    ["too long", `REQ-${"a".repeat(80)}`],
    ["unknown kind", "XYZ-a"],
    ["too many segments", "DEC-a-b-c-d-e-f-g-h-i"],
  ])("rejects %s with E_BAD_ID", (_name, id) => {
    expect(codeOf(() => assertId(id))).toBe("E_BAD_ID");
  });

  it("rejects a valid ID of the wrong kind", () => {
    expect(codeOf(() => assertId("SNAP-x", "SF"))).toBe("E_BAD_ID");
  });
});

describe("assertKey", () => {
  it("accepts a valid key", () => {
    expect(assertKey("no-double-booking")).toBe("no-double-booking");
  });

  it.each([["Bad_Key"], ["-lead"], ["a".repeat(61)], ["a-b-c-d-e-f-g-h"], ["二重予約"]])("rejects %s with E_BAD_KEY", (key) => {
    expect(codeOf(() => assertKey(key))).toBe("E_BAD_KEY");
  });
});

describe("makeId", () => {
  it("adds an 8-hex suffix derived from key and salt", () => {
    // Reference value from `printf 'booking-write-path\0s1' | shasum -a 256`.
    expect(makeId("DEC", "booking-write-path", "s1")).toBe("DEC-booking-write-path-73b2ed39");
    expect(makeId("DEC", "booking-write-path", "s1")).toMatch(/^DEC-booking-write-path-[0-9a-f]{8}$/);
    expect(makeId("DEC", "booking-write-path", "s2")).toBe("DEC-booking-write-path-d01d8a30");
  });

  it("is deterministic for the same salt", () => {
    expect(makeId("OBL", "single-winner", "x")).toBe(makeId("OBL", "single-winner", "x"));
  });

  it("uses the bare key for REQ, Q and CAND", () => {
    expect(makeId("REQ", "no-double-booking")).toBe("REQ-no-double-booking");
    expect(makeId("Q", "slot-model")).toBe("Q-slot-model");
    expect(makeId("CAND", "status-quo")).toBe("CAND-status-quo");
  });

  it("rejects a bad key", () => {
    expect(codeOf(() => makeId("DEC", "Bad Key"))).toBe("E_BAD_KEY");
  });

  it("keeps the longest valid key within the ID grammar", () => {
    const max = `${"a".repeat(8)}-`.repeat(6) + "a".repeat(6); // 7 segments, 60 chars
    expect(max.length).toBe(60);
    expect(() => assertId(makeId("SNAP", max, "s"))).not.toThrow();
  });
});
