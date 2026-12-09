import { readFileSync } from "node:fs";
import { Catalog } from "../core/schema/model.ts";

// loadCatalog() is the contract that loadModel calls. Packaged catalog files are read once: they do not change
// while the tool runs. Consistency (claims cite seed facts, ids exist) is checked by test/discover/catalog.test.ts.
let cache: Catalog | undefined;
const catalogFile = (name: string) => JSON.parse(readFileSync(new URL(`../../catalog/${name}`, import.meta.url), "utf8"));

export function loadCatalog(): Catalog {
  cache ??= Catalog.parse({ products: catalogFile("products.json"), capabilities: catalogFile("capabilities.json") });
  return cache;
}
