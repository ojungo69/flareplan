import { readFileSync } from "node:fs";

// The single-file plugin carries the exact same JSON. The CLI reads the adjacent package files lazily.
const embedded = (import.meta as ImportMeta & { flareplanCatalog?: Record<string, string> }).flareplanCatalog;

export function catalogFile(name: string): unknown {
  const text = embedded ? embedded[name] : readFileSync(new URL("../../catalog/" + name, import.meta.url), "utf8");
  if (text === undefined) throw new Error("Missing catalog data");
  return JSON.parse(text);
}
