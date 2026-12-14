import { catalogFile } from "../../core/catalog-file.ts";
import { InheritanceTable } from "../../core/schema/config.ts";

let cached: InheritanceTable | undefined;

/**
 * The wrangler key inheritance table: the vendored schema's notes merged with the doc facts (see
 * scripts/wrangler-keys.ts). Called by loadModel; the bundled catalog file is the only source.
 * shortcut: a repo's own node_modules/wrangler/config-schema.json is not preferred (spec §8.1), because the call has
 * no repo argument; upgrade by passing the repo and regenerating in memory when a project needs its own wrangler version.
 */
export function loadInheritanceTable(): InheritanceTable {
  cached ??= InheritanceTable.parse(catalogFile("wrangler-keys.json"));
  return cached;
}
