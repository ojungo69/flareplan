import { afterEach, beforeEach, expect, it } from "vitest";
import { fixtureFetcher } from "../../../src/collect/sources/fetcher.ts";
import { main } from "../../../src/cli.ts";
import { openLedger, type Ledger } from "../../../src/core/ledger.ts";
import { resolveStateRoot } from "../../../src/core/paths.ts";
import { Envelope } from "../../../src/core/schema/actions.ts";
import { loadModel } from "../../../src/core/engine.ts";
import { renderMadr } from "../../../src/report/madr.ts";
import { renderReportHtml } from "../../../src/report/html.ts";
import { buildPacket } from "../../../src/protocol/packet.ts";
import { buildReport } from "../../../src/report/report.ts";
import { BOOKING_KV, NOW, sandbox, type Sandbox } from "../../cli/helpers.ts";
import { matchQuote } from "../../../src/collect/sources/markdown.ts";
import { isShareableSourceText } from "../../../src/collect/sources/public-text.ts";

const url = "https://developers.cloudflare.com/example/preview/";
const contact = ["fixture", "example.invalid"].join("@");
const quote = "Preview access is available";
const args = ["sources", "add", url, "--key", "preview-access", "--quote", quote, "--claim", "Preview access is available."];
let box: Sandbox;
let ledger: Ledger;

beforeEach(async () => {
  box = await sandbox(BOOKING_KV);
  ledger = await openLedger(await resolveStateRoot({ repo: box.repo }));
});
afterEach(async () => box.cleanup());

async function run(argv: string[], page: string) {
  let raw = "";
  await main([...argv, "--json"], {
    cwd: box.repo, now: NOW, fetcher: fixtureFetcher({ [url]: page }),
    exec: async () => { throw new Error("unexpected process"); }, stdout: s => { raw += s; },
  });
  return { env: Envelope.parse(JSON.parse(raw)), privateTextShown: raw.includes(contact) };
}

it.each([
  ["a contact in the heading", `# Preview ${contact}\n\n${quote}.`],
  ["a contact in the matched sentence", `# Preview\n\n${quote} by writing to ${contact}.`],
  ["a contact at the heading's storage boundary", `# ${"a ".repeat(96)}${contact}\n\n${quote}.`],
])("refuses to record %s while retaining the caller's ability to choose another passage", async (_, page) => {
  const { env, privateTextShown } = await run(args, page);
  expect(privateTextShown).toBe(false);
  expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", got: "private_source_text", fix: { kind: "retry_with_quote" } });
  expect((await ledger.list("SourceFact")).some(f => f.url === url)).toBe(false);
});

const mixedWord = ["Qv".repeat(10), "Qv".repeat(10)].join("");
const publicLongWord = mixedWord + "Z";
it.each([
  ["heading", `# ${"a ".repeat(80)}${publicLongWord}\n\n${quote}.`],
  ["context", `# Public\n\n${quote} ${"x".repeat(1460 - quote.length - 2)} ${publicLongWord}.`],
])("refuses an otherwise public %s whose retained slice would be withheld", async (_, page) => {
  const { env } = await run(args, page);
  expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", got: "private_source_text" });
  expect((await ledger.list("SourceFact")).some(f => f.url === url)).toBe(false);
  const later = await run(args, page + "\n\n# Open\n\n" + quote + " for this release.");
  expect(later.env.errors).toEqual([]);
  expect(later.env.results[0]).toMatchObject({ section: "Open", quote, context: quote + " for this release." });
});

it("uses a later safe storage window when an earlier window in the same public sentence cannot be shown", async () => {
  const padding = "x".repeat(1460 - quote.length - 2);
  const page = `# Public\n\n${quote} ${padding} ${publicLongWord} and ${quote} for everyone.`;
  const added = await run(args, page);
  expect(added.env.errors).toEqual([]);
  expect(added.env.results[0]).toMatchObject({ quote, context: expect.stringContaining(quote + " for everyone.") });
});

it("checks characters that can become contiguous in the output while allowing ordinary public text", async () => {
  const pieces = ["a1".repeat(8), "b2".repeat(8)];
  const joined = pieces.join("");
  const normalizedOnly = pieces.join(String.fromCodePoint(0x034f));
  const mixedPieces = mixedWord.slice(0, 20) + String.fromCodePoint(0x034f) + mixedWord.slice(20);
  expect(isShareableSourceText("X\n" + mixedPieces)).toBe(false);
  expect(isShareableSourceText("Workers\nuses the runtime.")).toBe(true);
  const result = await run(args, `# Public\n\n${quote} for ${normalizedOnly}.`);
  expect(JSON.stringify(result.env)).not.toContain(joined);
  expect(result.env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", got: "private_source_text" });
  const publicPage = `# Public\n\n${quote} for Workers and R2.`;
  expect((await run(args, publicPage)).env.results[0]).toMatchObject({ section: "Public", quote });
});

it.each([
  ["a later section", `# Staff ${contact}\n\n${quote} on request.\n\n# Public\n\n${quote} for public test projects.`],
  ["a later sentence of the same paragraph", `# Public\n\n${quote} from ${contact}. ${quote} for public test projects.`],
])("records and syncs the public occurrence in %s", async (_, page) => {
  const added = await run(args, page);
  expect(added.privateTextShown).toBe(false);
  expect(added.env.errors).toEqual([]);
  expect(added.env.results[0]).toMatchObject({ section: "Public", quote, context: quote + " for public test projects." });
  const id = (added.env.results[0] as { id: string }).id;
  expect((await run(["sources", "sync"], page)).env.results).toContainEqual(expect.objectContaining({ id, freshness: "current", changed: false }));
});

it("checks one private sentence once for its repeated words and fails closed when every occurrence is private", () => {
  const repeated = "Preview ".repeat(4000) + contact + ".";
  let fullChecks = 0;
  const canShow = (text: string) => {
    if (text.includes(contact)) fullChecks++;
    return !text.includes(contact);
  };
  expect(matchQuote([{ heading: "Public", text: repeated, row: false }], "Preview", true, canShow)).toMatchObject({
    found: false, withheld: true, nearest: [],
  });
  expect(fullChecks).toBe(1);
});

it("keeps a clean prior context when the updated source includes a private contact, then recovers", async () => {
  const original = `# Preview\n\n${quote} for this region.\n\nFor support, contact ${contact}.`;
  const added = await run(args, original);
  expect(added.env.errors).toEqual([]);
  const id = (added.env.results[0] as { id: string }).id;
  const sync = await run(["sources", "sync"], `# Preview\n\n${quote} from ${contact}.`);
  expect(sync.privateTextShown).toBe(false);
  expect(sync.env.results).toContainEqual(expect.objectContaining({ id, freshness: "unavailable", reason: "private_source_text" }));
  expect(sync.env.actions.some(action => action.blocking.includes(id))).toBe(true);
  const stored = await ledger.read("SourceFact", id);
  expect(stored?.context).toBe(quote + " for this region.");
  expect((await run(["sources", "sync"], original)).env.results).toContainEqual(expect.objectContaining({ id, freshness: "current" }));
});

it("omits unshareable nearest matches and source lines before their display limits", async () => {
  const page = `# Preview\n\nPreview is available from ${contact}.\n\nPreview runs in test accounts.\n\n# Mail ${contact}\n\nPreview details are available here.`;
  const nearest = await run(args, page);
  expect(nearest.env.errors[0]?.code).toBe("E_QUOTE_NOT_FOUND");
  expect(nearest.privateTextShown).toBe(false);
  const shown = await run(["sources", "show", url, "--grep", "preview"], page);
  expect(shown.privateTextShown).toBe(false);
  expect(shown.env.untrusted.map(u => u.text)).toContain("Preview runs in test accounts.");
});

it("refuses a private source address before requesting or returning it", async () => {
  const target = url + encodeURIComponent(contact) + "/";
  const requested: string[] = [];
  let output = "";
  await main(["sources", "show", target, "--json"], {
    cwd: box.repo, now: NOW, exec: async () => { throw new Error("unexpected process"); },
    fetcher: async url => { requested.push(url.href); return fixtureFetcher({ [target]: "# Preview" })(url); },
    stdout: s => { output += s; },
  });
  expect(requested).toHaveLength(0);
  expect(output.includes(contact) || output.includes(encodeURIComponent(contact))).toBe(false);
  expect(JSON.parse(output).errors[0]).toMatchObject({ code: "E_FETCH_DENIED", got: "private_source_url" });
});

it.each(["section", "quote"] as const)("withholds an old private %s in the fact output, report and review packet while preserving its revision", async field => {
  const added = await run(args, "# Preview\n\n" + quote + ".");
  const id = (added.env.results[0] as { id: string }).id;
  const original = (await ledger.read("SourceFact", id))!;
  const { kind, schema_version, revision, parent_revision, updated_at, updated_by, ...content } = original;
  const stored = await ledger.write("SourceFact", { ...content, [field]: contact }, { expectRevision: revision, actor: "agent", now: NOW });
  const shown = await run(["facts", "show", id], "");
  expect(shown.privateTextShown).toBe(false);
  expect(shown.env.results[0]).toMatchObject({ id, revision: stored.revision, source_text: "withheld" });
  expect(shown.env.results[0]).not.toHaveProperty("quote");
  expect((await ledger.read("SourceFact", id))?.revision).toBe(stored.revision);
  const seeds = await run(["facts", "list"], "");
  expect(seeds.privateTextShown).toBe(false);
  expect(seeds.env.results).toContainEqual(expect.objectContaining({ origin: "seed", quote: expect.any(String) }));
  const review = await run(["review", ".flareplan/inputs/proposals/booking-write-path.json"], "");
  const decisionId = (review.env.results[0] as { decision: { id: string } }).decision.id;
  const model = await loadModel(await resolveStateRoot({ repo: box.repo }), { now: NOW });
  const decision = model.decisions.find(d => d.id === decisionId)!;
  const candidate = decision.candidates.find(c => c.key === decision.selected)!;
  candidate.claims[0]!.evidence.push({ fact: id });
  expect(renderMadr(decision, model, "en").includes(contact)).toBe(false);
  const packet = buildPacket(decision, candidate.key, model).packet;
  expect(packet.facts).toContainEqual(expect.objectContaining({ id, source_text: "withheld" }));
  const report = buildReport(model, [], "en", true, true);
  expect(report.detail?.facts).toContainEqual(expect.objectContaining({ id, source_text: "withheld" }));
  const html = renderReportHtml(report);
  expect(html).not.toContain(contact);
  expect(html).toContain("private source text withheld");
});
