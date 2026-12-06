import { InheritanceTable } from "../../core/schema/config.ts";

// Owner: plan Task 7. shortcut: an empty table makes every key's inheritance unknown; Task 7 replaces the body with
// catalog/wrangler-keys.json merged with the doc facts. The signature is the P2 contract that loadModel calls.
const EMPTY = InheritanceTable.parse({ wrangler_version: "none", schema_sha256: "none", keys: {} });

export function loadInheritanceTable(): InheritanceTable {
  return EMPTY;
}
