// A stand-in for src/collect/code/parse-worker.ts that speaks the same protocol, for crash, timeout and env tests.
// A file whose text contains CRASH ends the process abnormally, HANG never answers, ENV reports the env's names
// in `imports`. Every other file gets an empty result.
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
for (const file of JSON.parse(input).files) {
  if (file.text.includes("CRASH")) process.exit(70);
  if (file.text.includes("HANG")) {
    setInterval(() => {}, 60_000);
    await new Promise(() => {});
  }
  const imports = file.text.includes("ENV") ? Object.keys(process.env).sort() : [];
  process.stdout.write(`${JSON.stringify({ path: file.path, ok: true, imports, facts: [] })}\n`);
}
