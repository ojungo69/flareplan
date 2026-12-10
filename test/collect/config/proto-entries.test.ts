import { describe, expect, it } from "vitest";
import { loadInheritanceTable } from "../../../src/collect/config/inheritance.ts";
import { normalizeConfig } from "../../../src/collect/config/normalize.ts";
import { readJsonc } from "../../../src/collect/config/read.ts";
import { digestText } from "../../../src/core/canonical.ts";

const norm = (text: string) => normalizeConfig(readJsonc(text), "wrangler.jsonc", "wrangler-jsonc", loadInheritanceTable(), digestText("x"));
const binding = (text: string, name: string) => norm(text).environments[0]!.bindings.find((b) => b.name === name)!;

// A reader that assigns keys (JSON.parse, jsonc-parser's parse(), which `wrangler d1` commands go through) makes an
// own `__proto__` key the entry's prototype, so its keys read as the entry's own. FlarePlan's reader keeps it as data:
// every value the entry does not write as its own key is then not known, never a definite default.
describe("a binding entry with a __proto__ key", () => {
  it("leaves an R2 bucket's jurisdiction unknown, not the default", () => {
    const text = '{"name":"w","r2_buckets":[{"binding":"FILES","bucket_name":"files","__proto__":{"jurisdiction":"eu"}}]}';
    expect(binding(text, "FILES")).toMatchObject({ type: "r2", jurisdiction: null, remote: null });
    expect(binding(text.replace(',"__proto__":{"jurisdiction":"eu"}', ""), "FILES")).toMatchObject({ jurisdiction: "default", remote: false });
  });

  it("leaves a D1 database ID unknown, not left out, and marks the D1 config as not read literally", () => {
    const text = '{"name":"w","d1_databases":[{"binding":"DB","database_name":"db","__proto__":{"database_id":"00000000-0000-4000-8000-0000000000d1"}}]}';
    const c = norm(text);
    expect(c.environments[0]!.bindings.find((b) => b.name === "DB")).toMatchObject({ type: "d1", database_id: "", remote: null });
    // `wrangler d1` reads an inherited migrations_dir too, so the entry is not read literally.
    expect(c.environments[0]!.unresolved.map((u) => u.key)).toContain("d1_databases");
    const plain = norm(text.replace(',"__proto__":{"database_id":"00000000-0000-4000-8000-0000000000d1"}', ""));
    expect(plain.environments[0]!.bindings.find((b) => b.name === "DB")).toMatchObject({ database_id: null, remote: false });
    expect(plain.environments[0]!.unresolved.map((u) => u.key)).not.toContain("d1_databases");
  });
});
