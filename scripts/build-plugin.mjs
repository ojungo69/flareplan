import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { resolve } from "node:path";
import { build } from "vite";

const [target, flag, pin] = process.argv.slice(2);
if (!target || (process.argv.length !== 3 && !(process.argv.length === 5 && flag === "--check" && pin))) {
  throw new Error("Usage: node scripts/build-plugin.mjs <output.mjs> [--check plugin/release.txt]");
}
const root = resolve(import.meta.dirname, "..");
const read = name => readFileSync(resolve(root, name), "utf8");
const files = readdirSync(resolve(root, "catalog")).filter(name => name.endsWith(".json")).sort();
const catalog = Object.fromEntries(files.map(name => [name, read("catalog/" + name)]));
const { output } = await build({
  root, configFile: false, envDir: false, publicDir: false, logLevel: "warn",
  define: { "import.meta.flareplanCatalog": JSON.stringify(catalog) },
  ssr: { noExternal: true },
  build: {
    ssr: "scripts/plugin-entry.ts", target: "node22", write: false,
    license: { fileName: "licenses.json" },
    rolldownOptions: { output: { codeSplitting: false } },
  },
});
const chunks = output.filter(item => item.type === "chunk");
const [entry] = chunks;
if (chunks.length !== 1 || entry.imports.some(name => !isBuiltin(name)) || entry.dynamicImports.length) {
  throw new Error("The public server must contain all of its dependencies.");
}
const licenses = output.find(item => item.fileName === "licenses.json");
if (!licenses) throw new Error("Missing dependency licenses.");
const dependencies = JSON.parse(licenses.source);
if (!dependencies.length || dependencies.some(item => !item.text?.trim())) throw new Error("Incomplete license notices.");
const notice = [read("LICENSE"), read("NOTICE"), ...dependencies.map(({ name, version, text }) =>
  name + " " + version + "\n\n" + text)].join("\n\n");
const code = "// " + notice.replaceAll(/\r\n?|[\n\u2028\u2029]/g, "\n// ") + "\n" + entry.code;
const digest = createHash("sha256").update(code).digest("hex");
if (pin) {
  const expected = "server " + JSON.parse(read("package.json")).version + " " + digest;
  if (readFileSync(pin, "utf8").split("\n", 1)[0] !== expected) {
    throw new Error("The release build does not match the installed plugin pin. Expected " + expected);
  }
}
writeFileSync(target, code, { flag: "wx" });
console.log(digest);
