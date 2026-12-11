import { expect, it } from "vitest";
import { CodeSnapshot } from "../../src/core/schema/code.ts";
import { checkResults, H, runAll, TOP } from "./home-path-coverage.ts";

const config = (parts: string) => `export default { ${parts}, main: "src/index.ts", name: "booking-api" };`;
const template = "config_dynamic_unread";

it.each([
  ["a computed Durable Object name", 'durable_objects: { bindings: [{ name: compute(), class_name: "Room" }] }'],
  ["a spread in the consumer list", "queues: { consumers: [...extra] }"],
  ["computed vars", "vars: { [key]: value }"],
  ["a literal var name with a computed value", "vars: { k: String(1) }"],
  ["an environment with a spread", "env: { stage: { ...extra } }"],
  ["an unknown environment list", "...extra"],
])("keeps %s open with a question about the selected config", async (_, part) => {
  const outputs = await runAll({ config: config(part) });
  for (const command of ["check", "next", "report"] as const) {
    const { env } = outputs[command]!;
    expect(env.errors).toEqual([]);
    expect(["blocked_on_human", "needs_input"]).toContain(env.state);
    expect(env.actions.filter((a) => a.why.template === template)).toMatchObject([
      { do: { argv: ["flareplan", "check"] }, done_when: expect.stringContaining("literal") },
    ]);
  }
});

it("lists a spread without reporting literal vars written after it as unread", async () => {
  const out = await runAll({ config: config('...extra, env: {}, vars: { PUBLIC: "ok" }') }, ["check"]);
  const finding = checkResults(out.check).find((r) => r.actions.some((a) => a.why.template === template));
  expect(finding).toBeDefined();
  expect(JSON.stringify(finding)).not.toContain("vars");
});

it("resolves the question with literal settings in the selected deployment config", async () => {
  const out = await runAll({ config: { ...TOP, env: {}, queues: { consumers: [] }, vars: { PUBLIC: "ok" } } });
  for (const command of ["check", "next", "report"] as const) expect(out[command]!.env.state).toBe("complete");
});

it("asks about the producer expression first and keeps a literal missing name when only the consumers are dynamic", async () => {
  const computed = await runAll({ config: config('queues: { producers: [{ binding: pick(), queue: "jobs" }] }') }, ["check"]);
  const missing = await runAll({ config: config('queues: { producers: [{ queue: "jobs" }], consumers: [{ queue: pick() }] }') }, ["check"]);
  const questions = (out: typeof computed) => out.check!.env.actions.map((a) => a.why.template);
  expect(questions(computed)).toContain(template);
  expect(questions(computed)).not.toContain("config_binding_name_unread");
  expect(questions(missing)).toContain("config_binding_name_unread");
});

it("keeps a declaration with no required binding name open until the declaration is repaired or removed", async () => {
  const bad = await runAll({ config: { ...TOP, durable_objects: { bindings: [{ class_name: "Room" }] } } });
  for (const cmd of ["check", "next", "report"] as const) {
    expect(bad[cmd]!.env.errors).toEqual([]);
    expect(["needs_input", "blocked_on_human"]).toContain(bad[cmd]!.env.state);
    expect(bad[cmd]!.env.actions.map((a) => a.why.template)).toContain("config_binding_name_unread");
  }
  const fixed = await runAll({ config: { ...TOP, durable_objects: { bindings: [] } } }, ["inspect", "check"]);
  expect(fixed.check!.env.state).toBe("complete");
});

it("retains both reasons for a discarded array containing a home path without printing its binding", async () => {
  const out = await runAll({ config: config(`kv_namespaces: [...extra, { binding: "${H}/K" }]`) });
  for (const command of ["check", "next", "report"] as const) {
    const { raw, env } = out[command]!;
    expect(raw).not.toContain(H);
    expect(env.actions.map((a) => a.why.template)).toEqual(expect.arrayContaining([template, "config_home_path_unread"]));
  }
});

it.each(["[...extra]", "{ nested: [...extra] }"])("reports no fabricated length for a partially read var value %s", async (value) => {
  const out = await runAll({ config: config(`vars: { OPTIONS: ${value} }`) }, ["inspect", "check"]);
  const top = CodeSnapshot.parse(out.inspect!.env.results[0]).config!.environments[0]!;
  expect(top.bindings.some((b) => b.name === "OPTIONS")).toBe(false);
  expect(out.check!.env.actions.some((a) => a.why.template === template)).toBe(true);
});
