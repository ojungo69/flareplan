import { readFileSync } from "node:fs";
import { Catalog } from "../core/schema/model.ts";

// Owner: plan Task 13. loadCatalog() is the P2 contract that loadModel calls; Task 13 adds products.json and
// lexicon.json and replaces the body. Packaged catalog files are read once: they do not change while the tool runs.
let cache: Catalog | undefined;
const catalogFile = (name: string) => readFileSync(new URL(`../../catalog/${name}`, import.meta.url), "utf8");

export function loadCatalog(): Catalog {
  // shortcut: no products until Task 13 adds catalog/products.json.
  cache ??= Catalog.parse({ products: [], capabilities: JSON.parse(catalogFile("capabilities.json")) });
  return cache;
}
