// A stand-in for src/collect/code/parse-worker.ts that speaks the same protocol, for crash, timeout and env tests.
// A file whose text contains CRASH ends the process abnormally, HANG never answers, ENV reports the env's names
// in `imports`. Every other file gets an empty result; in config mode, an empty config.
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
for (const file of request.mode === "config" ? [request.file] : request.files) {
  if (file.text.includes("CRASH")) process.exit(70);
  if (file.text.includes("HANG")) {
    setInterval(() => {}, 60_000);
    await new Promise(() => {});
  }
  const imports = file.text.includes("ENV") ? Object.keys(process.env).sort() : [];
  const result = request.mode === "config" ? { ok: true, value: {}, dynamic: [], lines: {} } : { path: file.path, ok: true, imports, facts: [] };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
