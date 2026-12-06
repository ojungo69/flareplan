import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../../src/core/canonical.ts";
import { loadInheritanceTable } from "../../../src/collect/config/inheritance.ts";
import { BINDING_KEYS, NAME_OPTIONAL_KEYS, REMOTE_KEYS } from "../../../src/collect/config/normalize.ts";
import { buildTable, wranglerVersionFromNotice } from "../../../scripts/wrangler-keys.ts";

const at = (p: string) => new URL(`../../../${p}`, import.meta.url);
const seed = new Set((JSON.parse(readFileSync(at("catalog/facts.seed.json"), "utf8")) as { id: string }[]).map((f) => f.id));

describe("wrangler inheritance table", () => {
  const bytes = readFileSync(at("vendor/wrangler/config-schema.json"));
  const generated = buildTable(JSON.parse(bytes.toString("utf8")), sha256Hex(bytes), wranglerVersionFromNotice(readFileSync(at("vendor/wrangler/NOTICE.md"), "utf8")));

  it("the committed catalog is what the generator produces", () => {
    expect(loadInheritanceTable()).toEqual(generated);
  });

  it("matches the vendored schema's version and hash", () => {
    expect(generated.wrangler_version).toBe("4.171.0");
    expect(readFileSync(at("vendor/wrangler/NOTICE.md"), "utf8")).toContain(generated.schema_sha256);
  });

  it("schema notes give the not-inherited keys; keys only in RawConfig are top-level only", () => {
    const k = generated.keys;
    expect(k.kv_namespaces?.status).toBe("not_inherited");
    expect(k.vars?.status).toBe("not_inherited");
    expect(k.compatibility_date?.status).toBe("inherited");
    expect(k.env?.status).toBe("top_level_only");
    expect(k.site?.status).toBe("top_level_only");
  });

  it("uses Wrangler's validation for binding keys whose schema descriptions omit inheritance", () => {
    // workers-utils/src/config/validation.ts at wrangler@4.171.0: assets uses inheritable,
    // version_metadata and k2 use notInheritable.
    expect(generated.keys.assets?.status).toBe("inherited");
    expect(generated.keys.version_metadata?.status).toBe("not_inherited");
    expect(generated.keys.k2?.status).toBe("not_inherited");
  });

  it("does not infer inheritance for a schema key with no inheritance evidence", () => {
    const properties = { future_key: { description: "A future config value." } };
    const table = buildTable({ definitions: { RawConfig: { properties }, RawEnvironment: { properties } } }, "schema-hash", generated.wrangler_version);
    expect(table.keys.future_key?.status).toBe("unknown");
  });

  it("doc overlays carry both origins and cite seed facts that exist", () => {
    const k = generated.keys;
    expect(k.durable_objects).toEqual({ status: "not_inherited", sources: ["wrangler-schema#RawEnvironment.durable_objects", "SF-env-non-inheritable-def"] });
    expect(k.exports).toEqual({ status: "inherited", sources: ["wrangler-schema#RawEnvironment.exports", "SF-do-exports-env-inherit"] });
    expect(k.migrations?.status).toBe("unknown");
    for (const v of Object.values(k)) for (const s of v.sources) if (s.startsWith("SF-")) expect(seed.has(s)).toBe(true);
  });

  it("refuses a NOTICE without a version", () => {
    expect(() => wranglerVersionFromNotice("no version here")).toThrow();
  });

  it("every schema key whose entries declare a binding is read by normalizeConfig", () => {
    type Def = { $ref?: string; anyOf?: Def[]; type?: string; items?: Def; properties?: Record<string, Def> };
    const defs = (JSON.parse(readFileSync(at("vendor/wrangler/config-schema.json"), "utf8")) as { definitions: Record<string, Def> }).definitions;
    const props = (x: Def | undefined): string[] => {
      const d = x?.$ref ? defs[x.$ref.split("/").pop() as string] : x;
      if (!d) return [];
      if (d.anyOf) return d.anyOf.flatMap(props);
      return d.type === "array" ? props(d.items) : Object.keys(d.properties ?? {});
    };
    const declaring = Object.entries(defs.RawConfig?.properties ?? {})
      .filter(([, v]) => props(v).some((p) => p === "binding"))
      .map(([k]) => k)
      // `name`-keyed kinds, not found by the `binding` property above.
      .concat(["send_email", "ratelimits", "workflows"]);
    expect(declaring.length).toBeGreaterThan(20);
    expect(declaring.filter((k) => !BINDING_KEYS.includes(k))).toEqual([]);
  });

  it("NAME_OPTIONAL_KEYS lists exactly the binding kinds whose schema does not require the name", () => {
    type Def = { $ref?: string; anyOf?: Def[]; type?: string; items?: Def; properties?: Record<string, Def>; required?: string[] };
    const defs = (JSON.parse(readFileSync(at("vendor/wrangler/config-schema.json"), "utf8")) as { definitions: Record<string, Def> }).definitions;
    const entry = (x: Def | undefined): Def | undefined => {
      const d = x?.$ref ? defs[x.$ref.split("/").pop() as string] : x;
      if (!d) return undefined;
      if (d.anyOf) return entry(d.anyOf[0]);
      return d.type === "array" ? entry(d.items) : d;
    };
    const optional = Object.entries(defs.RawConfig?.properties ?? {})
      .map(([k, v]) => [k, entry(v)] as const)
      .filter(([, d]) => d?.properties?.binding !== undefined && !(d.required ?? []).includes("binding"))
      .map(([k]) => k)
      .sort();
    expect(optional).toEqual([...NAME_OPTIONAL_KEYS].sort());
  });

  it("REMOTE_KEYS lists exactly the binding kinds whose entries may set remote, but services, whose flag is not kept", () => {
    type Def = { $ref?: string; anyOf?: Def[]; type?: string; items?: Def; properties?: Record<string, Def> };
    const defs = (JSON.parse(readFileSync(at("vendor/wrangler/config-schema.json"), "utf8")) as { definitions: Record<string, Def> }).definitions;
    const entry = (x: Def | undefined): Def | undefined => {
      const d = x?.$ref ? defs[x.$ref.split("/").pop() as string] : x;
      if (!d) return undefined;
      if (d.anyOf) return entry(d.anyOf[0]);
      return d.type === "array" ? entry(d.items) : d;
    };
    const remote = Object.entries(defs.RawConfig?.properties ?? {})
      .filter(([k, v]) => k !== "services" && entry(v)?.properties?.remote !== undefined)
      .map(([k]) => k)
      .sort();
    expect(remote).toEqual([...REMOTE_KEYS].sort());
  });
});
