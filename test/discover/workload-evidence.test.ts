import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { main } from "../../src/cli.ts";
import { Envelope } from "../../src/core/schema/actions.ts";
import { loadSeedFacts } from "../../src/discover/catalog.ts";
import { splitGoal } from "../../src/discover/goal.ts";
import { loadLexicon } from "../../src/discover/lexicon.ts";
import { planAccess, planFactIds } from "../../src/discover/plan-access.ts";
import { fixtureFetcher } from "../../src/collect/sources/fetcher.ts";

const cases = JSON.parse(readFileSync(new URL("../../evals/selection/workload-cases.json", import.meta.url), "utf8")) as
  [string, string, string, string[], string[], string?][];
const deny = async (): Promise<never> => { throw new Error("This study uses synthetic inputs only."); };
async function recommend(query: string, flags: string[], pages?: Record<string, string>) {
  let raw = "";
  await main(["recommend", "--json", "--query", query, ...flags, ...(pages ? [] : ["--offline"])], {
    now: "2026-12-13T12:30:00Z", cwd: ".", exec: deny, fetcher: pages ? fixtureFetcher(pages) : deny,
    stdout: s => { raw += s; },
  });
  const env = Envelope.parse(JSON.parse(raw));
  expect(env.errors).toEqual([]);
  return env.results[0] as {
    baseline: { products: string[]; unmapped: string[] };
    inferred_capabilities: string[];
    products: { slug: string; access: { state: string; fact_ids: string[] } }[];
    options: { id: string; products: string[]; unmapped: string[]; example_fact_ids?: string[] }[];
  };
}

it.each(["public-web-search", "custom-tcp-proxy", "public-http-tunnel", "browser-automation", "model-gateway",
  "identity-aware-access", "transactional-email", "inbound-email", "search-for-agents", "signed-object-download",
  "signed-object-upload", "video-storage", "web-search-routing", "managed-retrieval", "streaming-ingestion",
  "iceberg-analytics"])("honors a refusal of every alias for %s", capability => {
  const row = loadLexicon()[capability]!;
  for (const [words, locale] of [[row.en, "en"], [row.ja, "ja"]] as const) {
    for (const word of words) {
      const refusal = locale === "ja" ? word + "は禁止。" : "Do not use " + word + ".";
      const { terms, roles } = splitGoal(refusal, [word]);
      expect(terms.blocked.has(capability), word).toBe(true);
      expect(terms.capabilities.has(capability), word).toBe(false);
      expect(roles[0]?.capabilities.size, word).toBe(0);
      if (capability === "web-search-routing") expect(terms.capabilities.has("public-web-search")).toBe(false);
    }
  }
});

it.each([
  ["Do not use video on demand. Send transactional email.", "video on demand,transactional email", "email-service"],
  ["Do not use video on demand. Stream live video.", "video on demand,live video", "stream"],
  ["署名付き URL で直接アップロードは禁止。メールを送信。", "署名付き URL で直接アップロード,メールを送信", "email-service"],
])("does not map a refused job through a second capability implied by the same words: %s", async (query, roles, product) => {
  const report = await recommend(query, ["--roles", roles]);
  expect(report.options[0]).toMatchObject({ products: [product], mapped_role_indexes: [1], unmapped_role_indexes: [0] });
});

it.each(cases)("keeps the required products together with or without extra role hints in %s", async (_id, query, roles, required, avoid, zone) => {
  for (const flags of [[], ["--roles", roles]]) {
    const report = await recommend(query, ["--workers-plan", "paid", ...flags, ...(zone ? ["--zone-plan", zone] : [])]);
    const first = report.options[0];
    expect(first?.products, query).toEqual(expect.arrayContaining(required));
    for (const slug of avoid) expect(first?.products).not.toContain(slug);
    expect(first).toMatchObject({ fit: "not_assessed" });
    if (flags.length) expect(first).toMatchObject({ unmapped_role_indexes: [], unmapped: [] });
  }
});

it.each(["free", "pro", "business", "enterprise"])("checks the custom TCP condition for a %s zone", async plan => {
  const report = await recommend("Custom TCP proxy for a public broker.", ["--zone-plan", plan]);
  expect(report.options[0]).toMatchObject({
    products: ["spectrum"], purchases: ["spectrum"], plan_changes: plan === "enterprise" ? [] : ["spectrum"],
  });
  expect(report.products.find(p => p.slug === "spectrum")?.access).toMatchObject({
    for_capability: "custom-tcp-proxy", scope: "zone", requires_add_on: true,
    state: plan === "enterprise" ? "additional_purchase" : "plan_change",
  });
});

it("does not fall back to the generic product plan when the specific row is unavailable", () => {
  const all = new Map(loadSeedFacts().map(f => [f.id, f]));
  const required = new Set(["custom-tcp-proxy"]);
  const ids = planFactIds("spectrum", required);
  expect(ids).toContain("SF-spectrum-ip-origin");
  expect(planAccess("spectrum", { zone_plan: "enterprise" }, all).state).toBe("listed");
  for (const id of ids) {
    const partial = new Map(all);
    partial.delete(id);
    const missing = planAccess("spectrum", { zone_plan: "enterprise" }, partial, required);
    expect(missing).toMatchObject({ state: "unverified", condition: null, fact_ids: ids });
    expect(missing).not.toHaveProperty("requires_add_on");
  }
});

it("keeps unconfirmed usage separate from a known billing precondition", async () => {
  const report = await recommend("Search the public web for source links.", ["--workers-plan", "paid", "--zone-plan", "enterprise", "--ga-only"]);
  expect(report.options[0]).toMatchObject({
    products: ["web-search", "ai-gateway"], stage_conflicts: ["web-search"], access_unresolved: ["web-search"],
    example_fact_ids: ["SF-search-through-gateway"], unmapped: [],
  });
  expect(report.products.find(p => p.slug === "web-search")?.access).toMatchObject({
    state: "unverified", fact_ids: ["SF-search-credits"],
  });
});

it("requires the gateway in the same design and keeps its routing citation in scope", async () => {
  const role = ["--roles", "public web search"];
  const partial = await recommend("Search the public web", ["--current", "web-search", ...role]);
  expect(partial.baseline).toMatchObject({ unmapped: ["public-web-search"], unmapped_role_indexes: [0] });
  expect(partial.options[0]).toMatchObject({ added: ["ai-gateway"], mapped_role_indexes: [0], unmapped: [] });
  const complete = await recommend("Search the public web", ["--current", "web-search,ai-gateway", ...role]);
  expect(complete.baseline).toMatchObject({ unmapped: [], mapped_role_indexes: [0] });
  const unavailable = await recommend("Search the public web", ["--ga-only", ...role], {});
  expect(unavailable.baseline.unmapped).toContain("public-web-search");
  expect(unavailable.options[0]).toMatchObject({
    unmapped: ["public-web-search"], unmapped_role_indexes: [0], stage_unresolved: expect.arrayContaining(["web-search"]),
  });
});

it.each([
  ["Route TCP traffic to a Worker origin.", "spectrum"],
  ["An outbound TCP connection from our Worker to a database.", "spectrum"],
  ["Keep our managed MQTT service. Do not add a TCP proxy.", "spectrum"],
  ["Use plain HTTP to fetch data from a public site.", "tunnel"],
  ["We cannot install a connector. Serve an existing public web application.", "tunnel"],
  ["Search the private support knowledge base without web search.", "web-search"],
  ["Give AI agents a search endpoint on our website only.", "web-search"],
  ["公開Web検索は不要。社内文書の意味検索に限る。", "web-search"],
])("does not impose a different service for %s", async (query, unwanted) => {
  const result = await recommend(query, []);
  expect(result.options.some(row => row.products.includes(unwanted))).toBe(false);
});

it("keeps the private beta billing note separate from availability", async () => {
  const report = await recommend("Long-term memory for an agent", ["--roles", "agent memory", "--ga-only"]);
  expect(report.products.find(p => p.slug === "agent-memory")?.access).toMatchObject({
    scope: "separate", state: "unverified", fact_ids: ["SF-plan-agent-memory", "SF-status-agent-memory"],
  });
  expect(report.options[0]).toMatchObject({ stage_conflicts: ["agent-memory"] });
});

it.each([
  ["Search our own knowledge base only. Do not search the public web.", "live web search", "web-search"],
  ["インターネット全体の検索は禁止。内部資料のみ利用。", "search the public web", "web-search"],
  ["No custom TCP proxy. We already have a managed service.", "TCP reverse proxy", "spectrum"],
  ["No custom TCP proxies.", "custom TCP proxy", "spectrum"],
  ["No TCP proxies.", "TCP reverse proxy", "spectrum"],
  ["No browser automation. Render just one PDF.", "browser automation", "browser-run"],
  ["We cannot run a connector on the origin.", "outbound HTTP tunnel", "tunnel"],
  ["No public TCP reverse proxy. Only private HTTP apps.", "TCP reverse proxy", "spectrum"],
  ["We cannot run an outbound connector. Publish a local web service.", "outbound HTTP tunnel", "tunnel"],
  ["A web app behind NAT with no outbound connections.", "outbound HTTP tunnel", "tunnel"],
  ["Do not use external search providers. Search our own knowledge base.", "web search API", "web-search"],
  ["Web search only within our website.", "web search API", "web-search"],
  ["自社サイト内だけを検索したい。", "live web search for agents", "web-search"],
  ["Search our own private knowledge base only.", "web search API", "web-search"],
  ["Retrieve only from a private knowledge base using semantic retrieval.", "public web search", "web-search"],
  ["外向き接続で公開したいがコネクタを運用できない。", "outbound HTTP tunnel", "tunnel"],
  ["A public hostname for a server behind NAT. A connector cannot be installed.", "outbound HTTP tunnel", "tunnel"],
  ["The host cannot establish outbound connections. Publish a local web service.", "outbound HTTP tunnel", "tunnel"],
  ["Webアプリをトンネルで公開。コネクタは運用できない。", "outbound HTTP tunnel", "tunnel"],
])("preserves an explicit exclusion even when the agent repeats a possible implementation in the roles: %s", async (goal, role, excluded) => {
  const result = await recommend(goal, ["--roles", role]);
  expect(result.options.some(o => o.products.includes(excluded))).toBe(false);
});

it("keeps the Internet search scope distinct from a site's search endpoint", async () => {
  const result = await recommend("Search current public information.", ["--roles", "live web search for agents"]);
  expect(result.inferred_capabilities).toContain("public-web-search");
  expect(result.inferred_capabilities).not.toContain("search-for-agents");
  expect(result.options[0]?.unmapped).toEqual([]);
});

it.each([false, true])("combines two requested sources with a gateway already in use, roles %s", async withRoles => {
  const query = "We already use an AI gateway. We need up-to-date results from the open web plus answers from a private collection of manuals.";
  const roles = withRoles ? ["--roles", "web search,managed retrieval"] : [];
  const report = await recommend(query, ["--current", "ai-gateway", ...roles]);
  expect(report.inferred_capabilities).toEqual(expect.arrayContaining(["managed-retrieval", "public-web-search"]));
  expect(report.options[0]).toMatchObject({
    products: expect.arrayContaining(["web-search", "ai-gateway", "ai-search"]),
    added: expect.arrayContaining(["web-search", "ai-search"]),
  });
});

it("requires separate evidence for a third role performed by the mandatory gateway", async () => {
  const query = "Route model requests. Search the public web and search our internal documents.";
  const combined = await recommend(query, ["--ga-only"]);
  const products = ["web-search", "ai-search", "ai-gateway"];
  expect(combined.options).toContainEqual(expect.objectContaining({
    products: expect.arrayContaining(products), unmapped: [], stage_conflicts: ["web-search"],
  }));
  const blocked = await recommend(query + " We cannot use AI Gateway.", ["--current", "ai-gateway"]);
  expect(blocked.options.flatMap(o => o.products)).not.toContain("web-search");
  const unavailable = await recommend(query, ["--current", "ai-gateway"], {});
  expect(unavailable.options.map(o => o.id)).not.toContain("complementary-roles");
  expect(unavailable.options.every(o => o.unmapped.length > 0)).toBe(true);
});

it.each(["web search", "Web検索", "ウェブ検索"])("understands a short role for %s", async role => {
  const report = await recommend("One lookup.", ["--roles", role]);
  expect(report.inferred_capabilities).toContain("public-web-search");
  expect(report.options[0]?.products).toEqual(["web-search", "ai-gateway"]);
});

it.each([
  "Store only our private manuals in R2.", "Archive our internal documents only in R2.",
  "Only back up our internal documents.", "Translate only the private handbook.",
  "Storage is limited to our internal manuals.", "Restrict backups to our own site only.",
  "Ensure that storage is limited to our internal manuals.", "Keep this backup limited to our internal manuals.",
  "Ensure that backups are limited to our own site.",
  "Only our own site is allowed for backups.", "Only our internal manuals may be archived.",
  "自社サイトだけが保存先として許可されています。",
  "自社の資料だけをR2に保存する。", "社内のマニュアルのみを翻訳する。",
  "保存対象は社内資料だけに限定してください。",
  "自社の資料だけに限定してR2に保存する。", "社内の文書だけに限定して翻訳する。",
  "社内資料だけに限定して、R2に保存する。",
])("does not apply an unrelated limit to the public lookup in %s", async other => {
  for (const query of ["Search the public web. " + other, other + " Search the public web."]) {
    const report = await recommend(query, []);
    expect(report.inferred_capabilities).toContain("public-web-search");
    expect(report.options.map(o => o.id)).toContain("public-web-results");
  }
});

it.each([
  "Search the web, but only within our website.",
  "Use the Web Search API, but only on our own site.",
  "The results must be limited to our site. Search the web.",
  "Search the web, but it must be restricted to our site.",
  "Search the web, but keep it limited to our internal manuals.",
  "Search the web. Ensure it is restricted to our own website.",
  "Search the web, but we need it to be restricted to our own website.",
  "Search the web. Please keep this limited to our own site.",
  "Search the web. Please use only our own site.",
  "Search the web. Only use our documents.", "Search the web. Use only our documents.",
  "Search the web, but only our own site is allowed.",
  "Use the Web Search API. Only our documents are permitted.",
  "Search the web. Only our own site may be used.",
  "Search the web. Only our internal manuals are authorized.",
  "Web検索が必要です。自社サイトだけが許可されています。",
  "Web検索が必要です。社内の資料のみ利用可能です。",
  "Search the web. Please only use our internal manuals.", "Search the web. Only use our own website.",
  "Search the web. Limit it to our private manuals.",
  "Web検索が必要です。社内の文書だけに限定してください。",
  "ウェブ検索が必要です。自社サイト内に限定します。",
  "Web検索が必要です、検索対象は自社サイト内のみ。",
  "Web検索が必要です。対象は社内の資料だけです。",
])("applies a source-only qualifier to the lookup it restricts in %s", async query => {
  for (const flags of [[], ["--roles", "web search"], ["--roles", "ウェブ検索"]]) {
    const result = await recommend(query, flags);
    expect(result.inferred_capabilities).not.toContain("public-web-search");
    expect(result.options.flatMap(o => o.products)).not.toContain("web-search");
  }
});

it.each([
  "自社の文書だけを検索対象にします。", "非公開資料のみを検索したい。Web検索は不要です。",
  "Search our internal manuals only.", "Get answers from a private handbook only.",
  "Search our docs only.", "Search only within our internal docs.", "We only search our manuals.",
  "Search our own documents only.", "Search only in our knowledge base.",
])("keeps a collection boundary when a role says web search in %s", async query => {
  const report = await recommend(query, ["--roles", "web search"]);
  expect(report.inferred_capabilities).toContain("managed-retrieval");
  expect(report.options[0]?.products).toEqual(["ai-search"]);
  expect(report.options.flatMap(o => o.products)).not.toContain("web-search");
});

it.each([
  "Search our internal documents only for HR. Separately, get results from the open web for prices.",
  "Search our internal manuals only for HR, and use public web search for prices.",
  "Search the public web for prices. Search only within our internal manuals for HR.",
  "Search only in our private documents for HR and get results from the public web for prices.",
  "Search the public web for prices but look only through the internal manuals for benefits.",
  "Use public web search for prices but search our internal documents only for HR.",
  "社内の資料だけを検索し、価格は公開Web検索を使う。",
])("keeps an independent public source beside a private-only lookup in %s", async query => {
  const report = await recommend(query, []);
  expect(report.options[0]?.products).toEqual(expect.arrayContaining(["web-search", "ai-search", "ai-gateway"]));
  expect(report.inferred_capabilities).toContain("public-web-search");
});

it.each([
  "Search the web for prices and search our internal manuals.",
  "Web検索がしたい。自社の資料も検索したい。",
])("recognizes both requested lookups without role labels in %s", async query => {
  const report = await recommend(query, []);
  expect(report.options[0]?.products).toEqual(expect.arrayContaining(["web-search", "ai-gateway", "ai-search"]));
});

it("does not restore a declined managed index through a semantic search cue", async () => {
  const result = await recommend("No managed retrieval. Use semantic search with our own embedding model.", []);
  expect(result.options.map(o => o.id)).not.toContain("managed-index");
  expect(result.options.map(o => o.id)).toContain("custom-index");
});

it.each(["get", "fetch", "retrieve", "request", "return", "provide", "obtain"])(
  "distinguishes asking to %s answers from refusing the same action", async verb => {
    const privateJob = verb + " answers from a private collection of manuals";
    const webJob = verb + " results from the open web";
    const allowed = await recommend(privateJob + ". Also " + webJob + ".", []);
    expect(allowed.inferred_capabilities).toEqual(expect.arrayContaining(["public-web-search", "managed-retrieval"]));
    const publicOnly = await recommend("Do not " + privateJob + ". Search the public web.", ["--roles", "managed retrieval"]);
    expect(publicOnly.inferred_capabilities).not.toContain("managed-retrieval");
    expect(publicOnly.options.map(o => o.id)).toEqual(["public-web-results"]);
    const privateOnly = await recommend("We do not need to " + webJob + ". Search our internal manuals.", ["--roles", "web search"]);
    expect(privateOnly.inferred_capabilities).not.toContain("public-web-search");
    expect(privateOnly.options[0]?.products).toEqual(["ai-search"]);
  });

it("does not credit a refused private lookup as another use of the same service", async () => {
  const result = await recommend("No managed retrieval. Offer Search for Agents for our public website.",
    ["--current", "ai-search", "--roles", "managed retrieval,search for agents"]);
  expect(result.inferred_capabilities).not.toContain("managed-retrieval");
  expect(result.inferred_capabilities).toContain("search-for-agents");
  expect(result.options.map(o => o.id)).toContain("discoverable-search");
  expect(result.options.map(o => o.id)).not.toContain("custom-index");
});

it.each([
  ["Do not use results from the open web.", "search the web", "public-web-search"],
  ["Do not search our internal documents.", "search our private manuals", "managed-retrieval"],
  ["There is no need for managed retrieval.", "search our internal manuals", "managed-retrieval"],
  ["社内の文書を検索しない。", "自社の資料を検索", "managed-retrieval"],
  ["自社の文書を検索する必要はありません。", "managed retrieval", "managed-retrieval"],
  ["イベントデータを継続的にIcebergに取り込まない。", "streaming ingestion", "streaming-ingestion"],
  ["イベントを継続的にIcebergに取り込む必要はない。", "streaming ingestion", "streaming-ingestion"],
  ["No streaming ingestion. Query Iceberg tables.", "stream event records into Iceberg", "streaming-ingestion"],
  ["Do not ingest events into Apache Iceberg. Query Iceberg tables.", "streaming ingestion", "streaming-ingestion"],
])("does not revive a declined operation through a different phrase for %s", async (query, role, capability) => {
  const report = await recommend(query, ["--roles", role]);
  expect(report.inferred_capabilities).not.toContain(capability);
  expect(report.options.map(o => o.id)).not.toContain("managed-index");
  expect(report.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
});

it.each([
  "Feed structured event rows continuously into Iceberg tables. Analysts want SQL queries over their data.",
  "Stream event records into Iceberg and run SQL queries on it.",
  "Stream event records into Iceberg. Run SQL queries on these events.",
  "Stream events into Iceberg. Execute a SQL query against that data.",
  "イベントを継続的にIcebergに取り込む。SQLクエリも必要。",
  "イベントデータを継続的にIcebergに取り込み、SQLで集計します。",
])("covers both a continuous event feed and a table query for %s", async query => {
  const report = await recommend(query, []);
  expect(report.inferred_capabilities).toEqual(expect.arrayContaining(["streaming-ingestion", "iceberg-analytics"]));
  expect(report.options[0]?.products).toEqual(expect.arrayContaining(["basin-pipelines", "basin-sql", "basin-catalog", "r2"]));
});

it.each(["Query existing events in Iceberg with SQL.", "Icebergの既存のイベントをSQLで集計する。", "Icebergテーブルを集計したい。",
  "Query the Iceberg tables.", "Analyze existing Iceberg tables.", "Run queries against an Iceberg table.",
  "SQL over Iceberg tables of past ingestion events.", "過去の取り込みイベントのIcebergテーブルをSQLで集計。"])(
  "leaves ingestion out of a read-only request for %s", async query => {
    const report = await recommend(query, []);
    expect(report.options.flatMap(o => o.products)).toContain("basin-sql");
    expect(report.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
  });

it("does not count a search query as a separate table reader", async () => {
  const report = await recommend("Stream events into Iceberg. Our website also receives search queries.", []);
  expect(report.inferred_capabilities).not.toContain("iceberg-analytics");
  expect(report.options.flatMap(o => o.products)).not.toContain("basin-sql");
});

it.each(["Search only within our website for HR.", "Look only in our own site for HR."])(
  "lets another operation search publicly in addition to %s", async first => {
    const report = await recommend(first + " Search the public web for prices.", []);
    expect(report.inferred_capabilities).toContain("public-web-search");
    expect(report.options[0]?.products).toContain("web-search");
  });

it.each(["run queries over Iceberg data stored on R2", "run analytical queries on our Iceberg lake",
  "execute queries against the existing Iceberg dataset", "analyze our Iceberg tables"])(
  "keeps the Iceberg subject when asked to %s", async query => {
    const reader = await recommend(query, []);
    expect(reader.inferred_capabilities).toContain("iceberg-analytics");
    expect(reader.options[0]?.products).toEqual(expect.arrayContaining(["basin-sql", "basin-catalog", "r2"]));
    const declined = await recommend("Do not " + query + ". Stream events into Iceberg.", ["--roles", "query Iceberg tables"]);
    expect(declined.inferred_capabilities).not.toContain("iceberg-analytics");
    expect(declined.options.flatMap(o => o.products)).not.toContain("basin-sql");
  });
it.each(["Optional SQL queries.", "SQLでの集計は任意です。"])("keeps an optional reader separate from the ingestion job in %s", async extra => {
  const query = "Stream event records into Iceberg. " + extra + " Users can send search queries to our site.";
  const report = await recommend(query, []);
  expect(report.options[0]?.products).toContain("basin-pipelines");
  expect(report.options[0]?.products).not.toContain("basin-sql");
  expect(report.options.flatMap(o => o.products)).toContain("basin-sql");
  expect(report.inferred_capabilities).not.toContain("sql-relational");
  const separate = await recommend(query + " Query Iceberg tables for another team.", []);
  expect(separate.options[0]?.products).toEqual(expect.arrayContaining(["basin-pipelines", "basin-sql"]));
});

it.each([
  ["自社の文書を検索しないといけない。", "managed-retrieval"],
  ["イベントを継続的にIcebergに取り込まないといけない。", "streaming-ingestion"],
])("keeps a Japanese obligation in %s", async (query, capability) => {
  expect((await recommend(query, [])).inferred_capabilities).toContain(capability);
});

it.each([
  "Stream event records into Iceberg. No SQL queries.",
  "Stream events into Iceberg. Do not read those tables.",
  "Stream events into Iceberg. Do not read those tables with SQL.",
  "Do not query Iceberg tables using SQL. Stream events into Iceberg.",
  "Stream event records into Iceberg. Do not analyze the existing tables.",
  "Stream event records into Iceberg. Do not run queries on these tables.",
  "Stream events into Iceberg. Do not query them with SQL.",
  "イベントをIcebergに送る。そのテーブルをSQLで集計しない。",
  "Stream event records into Iceberg. Do not query the Iceberg tables.",
  "Stream event records into Iceberg. Do not run queries against an Iceberg table.",
  "イベントを継続的にIcebergに取り込む。既存のIcebergテーブルを集計しない。",
  "イベントを継続的にIcebergに取り込む。SQLでの集計は不要。",
])("keeps a rejected reader out of a stream even when repeated in a role in %s", async query => {
  for (const flags of [[], ["--roles", "query Iceberg tables"]]) {
    const report = await recommend(query, flags);
    expect(report.inferred_capabilities).not.toContain("iceberg-analytics");
    expect(report.inferred_capabilities).not.toContain("sql-relational");
    expect(report.options.flatMap(o => o.products)).not.toContain("basin-sql");
    expect(report.options[0]?.products).toContain("basin-pipelines");
  }
});

it.each([
  "Do not ingest events into Iceberg. Query the existing tables with SQL.",
  "イベントを継続的にIcebergに取り込まない。既存テーブルだけをSQLで集計する。",
])("keeps the table format after declining its writer in %s", async query => {
  const report = await recommend(query, []);
  expect(report.options[0]?.products).toEqual(expect.arrayContaining(["basin-sql", "basin-catalog", "r2"]));
  expect(report.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
  expect(report.inferred_capabilities).not.toContain("sql-relational");
});

it("does not transfer a rejected write target to an unrelated SQL database", async () => {
  const result = await recommend("Do not ingest events into Iceberg. We need a separate SQL database.", []);
  expect(result.inferred_capabilities).toContain("sql-relational");
  expect(result.inferred_capabilities).not.toContain("iceberg-analytics");
  expect(result.options.flatMap(o => o.products)).not.toContain("basin-sql");
});

it.each([
  "Read the existing tables in SQLite. Stream events into Iceberg.",
  "Stream events into Iceberg and read the existing tables in SQLite.",
  "Do not ingest events into Iceberg. Query the existing tables in SQLite.",
  "SQLiteの既存テーブルをSQLで集計する。イベントを継続的にIcebergに取り込む。",
])("keeps an explicit SQLite reader independent in %s", async query => {
  const report = await recommend(query, []);
  expect(report.inferred_capabilities).toContain("sql-relational");
  expect(report.inferred_capabilities).not.toContain("iceberg-analytics");
  expect(report.options.flatMap(o => o.products)).not.toContain("basin-sql");
});

it("preserves an independent database when the table reader is also explicit", async () => {
  const report = await recommend("Query the Iceberg tables. Read the existing tables in SQLite.", []);
  expect(report.inferred_capabilities).toEqual(expect.arrayContaining(["sql-relational", "iceberg-analytics"]));
});

it.each(["D1", "PostgreSQL", "MySQL", "SQL Server"])(
  "retains an independent SQLite lookup after declining a query on %s", async store => {
    const no = "No SQL queries on " + store + ".";
    const yes = "Read existing tables in SQLite.";
    for (const [query, flags] of [
      [no + " " + yes, []],
      [no, ["--roles", yes]],
      ["Two jobs", ["--roles", yes + "," + no]],
    ] as const) {
      const report = await recommend(query, [...flags, "--current", "d1"]);
      expect(report.inferred_capabilities).toContain("sql-relational");
      if (store === "D1") {
        expect(report.baseline.unmapped).toContain("sql-relational");
        expect(report.options.flatMap(o => o.products)).not.toContain("d1");
      }
    }
  });

it.each([
  ["No SQL queries on SQLite.", "read existing tables in SQLite"],
  ["No SQL queries on PostgreSQL.", "SQL queries on Postgres"],
  ["D1でのSQLクエリは禁止。", "SQL queries on D1"],
])("keeps a denied SQL target out when repeated after %s", async (no, repeated) => {
  const result = await recommend(no, ["--roles", repeated]);
  expect(result.inferred_capabilities).not.toContain("sql-relational");
  expect(result.options.flatMap(o => o.products)).not.toContain("d1");
});

it.each([
  "No SQL queries on D1.", "Do not run SQL queries against SQLite.", "No SQL queries in our PostgreSQL database.",
  "Do not read the existing tables in SQLite.", "Do not query those tables on D1.",
  "Do not read existing tables with SQL in SQLite.", "Do not read existing tables in SQLite using SQL.",
  "Do not analyze those tables using SQL on D1.",
  "Do not query D1 with SQL.", "Do not execute SQL queries on the existing SQLite database.",
  "No SQL queries on my D1 database.", "Do not read these tables in our production SQLite database.",
  "D1でのSQL集計は不要。", "SQLiteでのSQLクエリは禁止。",
])("a refusal specific to another store does not discard the Iceberg reader in %s", async refusal => {
  for (const flags of [[], ["--roles", "query Iceberg tables"]]) {
    const result = await recommend(refusal + " Query Iceberg tables.", flags);
    expect(result.inferred_capabilities).toContain("iceberg-analytics");
    expect(result.inferred_capabilities).not.toContain("sql-relational");
    expect(result.options[0]?.products).toEqual(expect.arrayContaining(["basin-sql", "basin-catalog", "r2"]));
    expect(result.options[0]?.products).not.toContain("d1");
  }
});

it.each([
  "stream events into Parquet files on R2", "write incoming events to Parquet files on R2",
  "send event records to Parquet", "write structured events as Parquet",
  "deliver events as Parquet in R2", "write these events as Parquet files", "export incoming events to Parquet",
])("keeps explicit event delivery without requiring Iceberg when asked to %s", async text => {
  const report = await recommend(text, []);
  expect(report.inferred_capabilities).toContain("streaming-ingestion");
  expect(report.options[0]).toMatchObject({ id: "analytical-storage", products: ["basin-pipelines", "r2"] });
  const no = await recommend("Do not " + text + ".", ["--roles", "streaming ingestion"]);
  expect(no.inferred_capabilities).not.toContain("streaming-ingestion");
  expect(no.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
});

it.each([
  ["Incoming events should be written as Parquet files on R2.", "Read incoming events already written as Parquet files on R2."],
  ["イベントをParquetファイルとしてR2に書き込みたい。", "イベントをParquetファイルとしてR2に書き込まない。"],
  ["イベントをParquetに変換して保存する。", "イベントをParquetに変換して保存しない。"],
])("recognizes an event destination in %s", async (positive, other) => {
  expect((await recommend(positive, [])).options[0]?.products).toEqual(["basin-pipelines", "r2"]);
  expect((await recommend(other, [])).options.flatMap(o => o.products)).not.toContain("basin-pipelines");
});

it.each(["Read incoming events from Parquet files on R2.", "Analyze event records stored as Parquet."])(
  "keeps Parquet reads separate from event delivery in %s", async text => {
    const report = await recommend(text, []);
    expect(report.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
  });

it.each([
  ["stream events into our Iceberg tables", "managed-tables"],
  ["stream checkout events into our Iceberg tables", "managed-tables"],
  ["stream our application events to the team's existing Parquet files", "analytical-storage"],
  ["send events to my existing Apache Iceberg table", "managed-tables"],
  ["write events into their team's Iceberg tables", "managed-tables"],
  ["stream events into an existing Iceberg table", "managed-tables"],
  ["write incoming events to our own Parquet files on R2", "analytical-storage"],
  ["send events to these shared Parquet files", "analytical-storage"],
])("keeps the event destination through a determiner in %s", async (job, id) => {
  const yes = await recommend(job, []);
  expect(yes.options[0]?.id).toBe(id);
  expect(yes.inferred_capabilities).toContain("streaming-ingestion");
  const no = await recommend("Do not " + job + ".", ["--roles", job]);
  expect(no.inferred_capabilities).not.toContain("streaming-ingestion");
  expect(no.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
});

it.each([
  ["イベントを自社の既存のIcebergテーブルに送", "る", "らない", "managed-tables"],
  ["イベントを社内のParquetファイルとしてR2に書き込", "む", "まない", "analytical-storage"],
])("keeps a qualified Japanese event target for %s", async (job, positive, negative, id) => {
  expect((await recommend(job + positive, [])).options[0]?.id).toBe(id);
  expect((await recommend(job + negative, ["--roles", job + positive])).options.flatMap(o => o.products)).not.toContain("basin-pipelines");
});

it.each(["Send events to our queue and query our Iceberg tables.", "Write events to our log, then read Parquet files."])(
  "does not join an unrelated file or table to a different event destination in %s", async query => {
    expect((await recommend(query, [])).options.flatMap(o => o.products)).not.toContain("basin-pipelines");
  });

it.each(["my", "their existing", "the team's", "our production", "these shared"])(
  "does not change an explicit read into a missing job for %s tables", async owner => {
    const job = "query " + owner + " Apache Iceberg tables";
    const yes = await recommend(job, []);
    expect(yes.options.map(o => o.id)).toContain("query-tables");
    expect(yes.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
    const no = await recommend("Do not " + job + ".", ["--roles", "query Iceberg tables"]);
    expect(no.options.flatMap(o => o.products)).not.toContain("basin-sql");
  });

it.each([
  ["Do not write events as Parquet. Stream events into Iceberg.", "managed-tables", "analytical-storage", "write events as Parquet"],
  ["Do not ingest events into Iceberg. Write incoming events as Parquet files on R2.", "analytical-storage", "managed-tables", "stream events into Iceberg"],
  ["イベントを継続的にIcebergに取り込まない。イベントをParquetファイルとしてR2に書き込む。", "analytical-storage", "managed-tables", "stream events into Iceberg"],
  ["イベントをParquetに変換して保存しない。イベントを継続的にIcebergに取り込む。", "managed-tables", "analytical-storage", "write events as Parquet"],
])("keeps a separate event destination in %s", async (query, wanted, denied, refusedRole) => {
  for (const flags of [[], ["--roles", refusedRole]]) {
    const report = await recommend(query, flags);
    expect(report.options[0]?.id).toBe(wanted);
    expect(report.inferred_capabilities).toContain("streaming-ingestion");
    expect(report.options.map(o => o.id)).not.toContain(denied);
    if (flags.length) expect(report.options[0]).toMatchObject({ unmapped_role_indexes: [0] });
  }
});

it.each([
  ["Write incoming events as Parquet. Query existing Iceberg tables with SQL.", []],
  ["Two independent jobs", ["--roles", "write events to Parquet,query Iceberg tables"]],
])("never cites a table write for a Parquet export beside an Iceberg reader in %s", async (goal, flags) => {
  const report = await recommend(goal, flags);
  expect(report.options.map(o => o.id)).toContain("analytical-storage");
  expect(report.options.map(o => o.id)).not.toContain("managed-tables");
  const examples = report.options.flatMap(o => o.example_fact_ids ?? []);
  expect(examples).toContain("SF-basin-query-example");
  expect(examples).not.toContain("SF-basin-ingest-example");
});

it("keeps a global refusal of ingestion across all file formats", async () => {
  const report = await recommend("No streaming ingestion.", ["--roles", "stream events into Iceberg,write events as Parquet"]);
  expect(report.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
});

it.each([
  ["Do not stream events into Iceberg. Write events as Parquet.", "streaming ingestion and query Iceberg tables", "analytical-storage", "managed-tables"],
  ["Do not write events as Parquet. Stream events into Iceberg.", "streaming ingestion", "managed-tables", "analytical-storage"],
])("keeps a generic role from guessing a declined destination in %s", async (query, role, wanted, denied) => {
  const report = await recommend(query, ["--roles", role]);
  expect(report.options.map(o => o.id)).toContain(wanted);
  expect(report.options.map(o => o.id)).not.toContain(denied);
  if (denied === "managed-tables") {
    expect(report.options.flatMap(o => o.example_fact_ids ?? [])).not.toContain("SF-basin-ingest-example");
  }
});

it.each([
  "Do not write events as Parquet,write events as Parquet",
  "Write events as Parquet,do not write events as Parquet",
  "Do not stream events into Iceberg,stream events into Iceberg",
  "イベントをIcebergに送らない,イベントをIcebergに送る",
  "Write events as Parquet,no streaming ingestion",
  "No streaming ingestion,stream events into Iceberg",
])("checks conflicting role labels in either order in %s", async roles => {
  const report = await recommend("Two independent jobs", ["--roles", roles, "--current", "basin-pipelines,r2"]);
  expect(report.inferred_capabilities).not.toContain("streaming-ingestion");
  expect(report.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
  expect(report.baseline).toMatchObject({ unmapped_role_indexes: [0, 1] });
});

it.each([
  ["Do not write events as Parquet,write events as Parquet,stream events into Iceberg", "managed-tables", "analytical-storage"],
  ["Stream events into Iceberg,do not stream events into Iceberg,write events as Parquet", "analytical-storage", "managed-tables"],
])("excludes only the declined destination across %s", async (roles, wanted, denied) => {
  const report = await recommend("Two independent jobs", ["--roles", roles]);
  expect(report.options.map(o => o.id)).toContain(wanted);
  expect(report.options.map(o => o.id)).not.toContain(denied);
  expect(report.options.find(o => o.id === wanted)).toMatchObject({ mapped_role_indexes: [2], unmapped_role_indexes: [0, 1] });
});

it.each([
  "Ingest streaming data into Iceberg", "Ingest event streams into Iceberg", "Streaming ingestion into an Iceberg table",
  "Ingest events into Iceberg", "イベントストリームをIcebergに取り込む",
])("keeps a second explicit table destination in %s", async writer => {
  for (const [query, flags] of [
    ["Write events as Parquet. " + writer + ".", []],
    ["Two independent jobs", ["--roles", "write events as Parquet," + writer]],
  ] as const) {
    const report = await recommend(query, [...flags]);
    expect(report.options.map(o => o.id)).toEqual(expect.arrayContaining(["managed-tables", "analytical-storage"]));
    if (flags.length) {
      expect(report.options.find(o => o.id === "analytical-storage")).toMatchObject({ mapped_role_indexes: [0], unmapped_role_indexes: [1] });
      expect(report.options.find(o => o.id === "managed-tables")).toMatchObject({ mapped_role_indexes: [1], unmapped_role_indexes: [0] });
    }
  }
});

it.each(["送る", "送りたい", "送ります", "送信したい", "送って集計する", "送らないといけない", "送信しないといけない"])(
  "recognizes the requested Japanese event delivery ending in %s", async ending => {
    const result = await recommend("イベントデータを連続してIcebergテーブルに" + ending + "。", []);
    expect(result.inferred_capabilities).toContain("streaming-ingestion");
    expect(result.options[0]?.id).toBe("managed-tables");
  });

it.each(["送らない", "送りません", "送信しない", "送る必要はない", "送らなくてよい", "送ってはいけない"])(
  "keeps the Japanese delivery refusal ending in %s when a role repeats it", async ending => {
    const result = await recommend("イベントを継続的にIcebergに" + ending + "。", ["--roles", "stream events into Iceberg"]);
    expect(result.inferred_capabilities).not.toContain("streaming-ingestion");
    expect(result.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
  });

it.each([
  ["Do not stream events into Iceberg.", "write events as Parquet", "analytical-storage"],
  ["Do not write events as Parquet.", "stream events into Iceberg", "managed-tables"],
])("accepts a role for an explicit other destination after %s", async (query, role, id) => {
  const report = await recommend(query, ["--roles", role]);
  expect(report.options[0]).toMatchObject({ id, mapped_role_indexes: [0] });
  const unspecified = await recommend(query, ["--roles", "streaming ingestion"]);
  expect(unspecified.options.flatMap(o => o.products)).not.toContain("basin-pipelines");
});

it.each(["Archive our internal manuals.", "自社の資料だけをバックアップしたい。", "Measure web search latency.",
  "Search the web site for prices.", "Open web standards."])(
  "does not infer retrieval from the subject alone in %s", async query => {
    const report = await recommend(query, []);
    expect(report.inferred_capabilities).not.toContain("managed-retrieval");
    expect(report.inferred_capabilities).not.toContain("public-web-search");
  });

it("can still use a stateless page export when an interactive browser has been declined", async () => {
  const report = await recommend("No browser automation. Take a screenshot.", ["--roles", "browser automation,screenshot"]);
  expect(report.inferred_capabilities).toContain("browser-page-export");
  expect(report.inferred_capabilities).not.toContain("browser-automation");
  expect(report.options[0]).toMatchObject({ products: ["browser-run"], mapped_role_indexes: [1], unmapped_role_indexes: [0] });
});

it("does not infer an unrelated model gateway job from the search provider prerequisite", async () => {
  const { products } = await recommend("Search the public web", []);
  expect(products.find(p => p.slug === "ai-gateway")).toMatchObject({ claims: [{ capability: "web-search-routing" }] });
});

it.each(["We cannot use AI Gateway.", "AI Gateway は使用禁止。", "AI Gateway is prohibited."])("does not offer an incomplete web search design when its gateway is declined: %s", async limit => {
  const report = await recommend("Search the public web. " + limit, ["--roles", "web search API"]);
  expect(report.options.flatMap(o => o.products)).not.toContain("ai-gateway");
  expect(report.options.flatMap(o => o.products)).not.toContain("web-search");
});

it.each([
  ["Search the public web. We cannot use AI Gateway.", "web-search,ai-gateway", "public web search", "public-web-search"],
  ["Object event notifications. No queues.", "r2,queues", "object event notifications", "object-event-notifications"],
])("cannot credit a refused intermediary already in %s", async (goal, current, role, feature) => {
  const report = await recommend(goal, ["--current", current, "--roles", role]);
  expect(report.baseline.products).toEqual(expect.arrayContaining(current.split(",")));
  expect(report.baseline.unmapped).toContain(feature);
  expect(report.baseline).toMatchObject({ unmapped_role_indexes: [0] });
});

it.each(["Search the public web for documents in English only.", "Search the public web only for official documents."])(
  "distinguishes result filters from collection restrictions in %s", async query => {
    const r = await recommend(query, []);
    expect(r.options[0]?.products).toEqual(["web-search", "ai-gateway"]);
  });

it.each([
  ["Provide live web search for agents and route language model requests.", "model-gateway"],
  ["Run live web search and separately provide search for agents for our own website.", "search-for-agents"],
])("retains an independent requirement beside public search in %s", async (text, other) => {
  const report = await recommend(text, []);
  expect(report.inferred_capabilities).toEqual(expect.arrayContaining(["public-web-search", other]));
  expect(report.inferred_capabilities).not.toContain("ai-inference");
});

it.each([
  "Create a custom TCP proxy with a Worker origin.",
  "Proxy SSH on port 22 over TCP behind Cloudflare.",
  "Use a Worker as the origin for an MQTT broker.",
  "Proxy RDP over TCP behind Cloudflare.",
  "Proxy SSH on port 22 over TCP behind Cloudflare using a DNS origin.",
  "Proxy RDP over TCP using an IP origin.",
  "A TCP reverse proxy with a Worker origin. Our backup service already has a DNS origin.",
  "Use a reverse proxy for HTTP. The Worker also has an outbound TCP connection to a database.",
])("does not apply the custom IP/DNS origin condition to %s", async text => {
  const report = await recommend(text, ["--roles", "TCP reverse proxy", "--zone-plan", "pro"]);
  expect(report.inferred_capabilities).not.toContain("custom-tcp-proxy");
  expect(report.options.some(o => o.id === "custom-tcp-origin")).toBe(false);
});

it("preserves HTTP and TCP work on distinct hosts", async () => {
  const report = await recommend("Publish a local website behind NAT. Also provide a TCP reverse proxy for our separate server.", []);
  expect(report.inferred_capabilities).toEqual(expect.arrayContaining(["custom-tcp-proxy", "public-http-tunnel"]));
});

it("does not use an independent SSH session to suppress the requested proxy", async () => {
  const r = await recommend("Use a custom TCP proxy for an MQTT service. Our admin console uses SSH.", []);
  expect(r.options[0]?.products).toEqual(["spectrum"]);
});

it("allows a later sentence to refer back to the MQTT broker", async () => {
  const r = await recommend("Our customers have an MQTT broker. Put a service in front of that broker to hide its origin.", []);
  expect(r.options[0]?.products).toEqual(["spectrum"]);
  const other = await recommend("Our customers have an MQTT broker. Put a reverse proxy in front of an HTTP service instead.", []);
  expect(other.options.flatMap(o => o.products)).not.toContain("spectrum");
});

it("keeps independent public and site-only searches", async () => {
  const r = await recommend("Create a search endpoint for agents on our site only. Separately search the public web for news.",
    ["--roles", "search for agents,public web search"]);
  expect(r.options[0]?.products).toEqual(expect.arrayContaining(["ai-search", "web-search", "ai-gateway"]));
});

it("keeps independent model requests when search is prohibited", async () => {
  const goal = "Search our own documents. Do not use web search.";
  const no = await recommend(goal, ["--roles", "route web search requests"]);
  expect(no.inferred_capabilities).not.toContain("web-search-routing");
  expect(no.options.flatMap(o => o.products)).not.toContain("ai-gateway");
  const other = await recommend(goal + " Route language model requests.", []);
  expect(other.options.flatMap(o => o.products)).toContain("ai-gateway");
  expect(other.options.flatMap(o => o.products)).not.toContain("web-search");
});

it.each(["Route web search requests.", "Use a web search gateway.", "Web 検索のリクエストを中継したい。"])(
  "keeps the Web Search beta conflict visible in %s", async query => {
    const r = await recommend(query, ["--ga-only"]);
    expect(r.options[0]).toMatchObject({ products: ["web-search", "ai-gateway"], stage_conflicts: ["web-search"] });
    expect(r.inferred_capabilities).toContain("public-web-search");
  });

it.each(["No sign-in or identity provider is required.", "No identity-aware access.", "認証プロバイダーは不要。"])(
  "keeps the public tunnel without an unnecessary sign-in for %s", async text => {
    const r = await recommend("Publish a status page with an outbound HTTP tunnel. " + text, ["--roles", "identity-aware access"]);
    expect(r.inferred_capabilities).not.toContain("identity-aware-access");
    expect(r.options[0]?.products).toEqual(["tunnel"]);
  });

it.each(["Do not use presigned GET URLs. Send ordinary textual receipts only.", "Do not send a signed download link."])(
  "does not infer a signed download from %s", async query => {
  const r = await recommend(query, ["--roles", "presigned GET"]);
  expect(r.inferred_capabilities).not.toContain("signed-object-download");
  expect(r.options.flatMap(o => o.products)).not.toContain("r2");
});

it("keeps PUT available on the same product after declining GET", async () => {
  const r = await recommend("署名付きダウンロードは禁止。アップロードだけ対応する。", ["--roles", "presigned GET,presigned PUT"]);
  expect(r.inferred_capabilities).not.toContain("signed-object-download");
  expect(r.inferred_capabilities).toContain("signed-object-upload");
  expect(r.options[0]?.products).toEqual(["r2"]);
});

it.each([
  ["Only accept presigned downloads. Do not allow presigned uploads.", "presigned PUT", "signed-object-upload"],
  ["No inbound email. Send transactional mail.", "inbound email", "inbound-email"],
  ["Store the recorded events separately. Broadcast live video.", "live video", "video-storage"],
  ["Use public web search for agents. No site search.", "site search for AI agents", "search-for-agents"],
  ["Publish the application with an outbound HTTP tunnel. No login required.", "identity-aware access", "identity-aware-access"],
  ["利用者に5%引きの価格を表示する。再デプロイなしで反映したい。", "show discounts", "feature-rollout"],
])("leaves a different use of a shared product alone in %s", async (text, role, denied) => {
  const r = await recommend(text, ["--roles", role]);
  expect(r.inferred_capabilities).not.toContain(denied);
});

it("keeps an independent host on the other transport", async () => {
  const r = await recommend("A TCP reverse proxy for our own servers and an independent tunnel for HTTP behind NAT.", []);
  expect(r.inferred_capabilities).toEqual(expect.arrayContaining(["custom-tcp-proxy", "public-http-tunnel"]));
});

it("keeps inbound-only email free of an outbound preview constraint", async () => {
  const r = await recommend("Only accept inbound email. Do not send transactional mail.", ["--roles", "transactional mail", "--ga-only"]);
  expect(r.inferred_capabilities).not.toContain("transactional-email");
  expect(r.options[0]).toMatchObject({ products: ["email-service"], stage_conflicts: [] });
});

it("does not assume that live-only video must purchase recording storage", async () => {
  const r = await recommend("Only live video streaming, no recording or storage.", ["--roles", "video streaming"]);
  expect(r.options[0]).toMatchObject({ products: ["stream"], purchases: [], access_unresolved: ["stream"] });
  const stored = await recommend("Offer recorded video playback.", []);
  expect(stored.options[0]).toMatchObject({ products: ["stream"], purchases: ["stream"] });
});

it.each(["Live streaming only. The video is not recorded.", "No recorded videos. Live video only."])(
  "does not infer storage in %s", async query => {
    const r = await recommend(query, []);
    expect(r.options[0]).toMatchObject({ products: ["stream"], purchases: [] });
  });

it("retains explicit storage in a separate job", async () => {
  const r = await recommend("Live video streaming without recording. Store recorded videos for a separate training portal.",
    ["--roles", "video streaming,store recorded videos"]);
  expect(r.options[0]).toMatchObject({ products: ["stream"], purchases: ["stream"], unmapped_role_indexes: [] });
});

it.each([
  ["No inbound email, send transactional mail instead.", "transactional-email", "inbound-email"],
  ["Do not send email, receive email instead.", "inbound-email", "transactional-email"],
])("respects the selected email direction in %s", async (text, accepted, denied) => {
  const r = await recommend(text, []);
  expect(r.inferred_capabilities).toContain(accepted);
  expect(r.inferred_capabilities).not.toContain(denied);
  const neither = await recommend("Do not send email or receive email.", []);
  expect(neither.inferred_capabilities).not.toContain(accepted);
});

it("does not attach public HTTP access to a request for an outbound connection alone", async () => {
  const report = await recommend("外向き接続しか許可できない。既存のバッチから外部の API を呼び出したい。", []);
  expect(report.inferred_capabilities).not.toContain("public-http-tunnel");
});

it.each([
  ["store recorded video", "video-storage"],
  ["control a browser", "browser-automation"],
  ["use custom TCP proxies", "custom-tcp-proxy"],
  ["use TCP reverse proxies", "custom-tcp-proxy"],
  ["automate browsers", "browser-automation"],
  ["use remote browser controls", "browser-automation"],
  ["use web search APIs", "public-web-search"],
  ["use signed download links", "signed-object-download"],
  ["issue short-lived S3-compatible download links", "signed-object-download"],
])("uses the same scope for the requested and declined operation to %s", async (words, capability) => {
  const positive = await recommend(words, []);
  expect(positive.inferred_capabilities).toContain(capability);
  const negative = await recommend("Do not " + words, ["--roles", words]);
  expect(negative.inferred_capabilities).not.toContain(capability);
});

it.each(["ブラウザ を 自動 操作", "ブラウザーを 自動 操作"])("accepts spaced Japanese aliases only when requested: %s", async words => {
  expect((await recommend(words, [])).inferred_capabilities).toContain("browser-automation");
  const r = await recommend(words + "は禁止。", ["--roles", words]);
  expect(r.inferred_capabilities).not.toContain("browser-automation");
});

it.each([
  ["Give a buyer a short-lived S3-compatible download link.", "r2", "signed-object-download"],
  ["領収書を期限付きのダウンロードリンクで配布したい。", "r2", "signed-object-download"],
  ["加盟店の10%だけに新画面を出し、デプロイせず対象の割合を変更したい。", "flagship", "feature-rollout"],
  ["すぐに受付を返し、再試行後も失敗した処理は別の場所に残す。", "queues", "async-messaging"],
  ["閲覧者が集中するサイトで待ち時間を表示し、先着順に案内する。", "waiting-room", "visitor-admission"],
  ["Automated junk is flooding our contact form.", "turnstile", "form-bot-check"],
])("can find a role from the operation in %s", async (goal, slug, capability) => {
  const report = await recommend(goal, []);
  expect(report.inferred_capabilities).toContain(capability);
  expect(report.options[0]?.products).toContain(slug);
});

it.each([
  ["Sign an upload with a temporary PUT URL.", "signed-object-download"],
  ["Deliver a link to a public article.", "signed-object-download"],
  ["売上の10%を表示するグラフを再デプロイする。", "feature-rollout"],
  ["APIで失敗が起きてから再試行するまでの待ち時間を計測する。", "visitor-admission"],
  ["障害のあと再試行するかは手動で決める。", "async-messaging"],
  ["Discard automated junk from our email inbox.", "form-bot-check"],
])("does not treat a single word as enough in %s", async (goal, capability) => {
  const report = await recommend(goal, []);
  expect(report.inferred_capabilities).not.toContain(capability);
});

it("keeps the limits on a temporary download next to the alternative", async () => {
  const report = await recommend("Presigned GET URL for a private object", []);
  expect(report.inferred_capabilities).not.toContain("signed-object-upload");
  expect(report.options[0]).toMatchObject({
    id: "direct-download", tradeoff: expect.stringMatching(/reuse/), skip_when: expect.stringMatching(/custom domain/),
  });
  expect(report.products.find(p => p.slug === "r2")).toMatchObject({
    claims: expect.arrayContaining([expect.objectContaining({
      capability: "signed-object-download",
      fact_ids: expect.arrayContaining(["SF-r2-presigned-get", "SF-r2-presigned-reuse", "SF-r2-presigned-domain"]),
    })]),
  });
});

it("covers the complete delivery job when the partial option requires the same purchase", async () => {
  const report = await recommend("Stream recorded lessons and keep the course handouts in object storage.",
    ["--roles", "video streaming,object storage"]);
  expect(report.options[0]).toMatchObject({
    products: expect.arrayContaining(["stream", "r2"]), purchases: ["stream"],
    mapped_role_indexes: [0, 1], fit: "not_assessed",
  });
  expect(report.options.some(o => o.products.length === 1 && o.products.includes("stream"))).toBe(true);
});

it("adds a specific download alternative without hiding the full video delivery job", async () => {
  const report = await recommend("Serve recorded videos with adaptive playback and provide short-lived download URLs for printed exercises.", []);
  expect(report.options[0]).toMatchObject({ products: expect.arrayContaining(["stream", "r2"]), purchases: ["stream"], unmapped: [] });
  expect(report.options.map(o => o.id)).toContain("direct-download");
});

it("does not add generic storage as another way of delivering a requested signed download", async () => {
  const report = await recommend("Use object storage to issue a presigned GET for one object.", []);
  expect(report.options.map(o => o.id)).toEqual(["direct-download"]);
});

it("does not bring a design with an unrelated new purchase ahead of a partial one", async () => {
  const report = await recommend("Store files, plus a distinct monitored failover service.",
    ["--roles", "object storage,HTTP health checks with failover"]);
  expect(report.options[0]?.products).toEqual(["r2"]);
  expect(report.options.find(o => o.products.includes("r2") && o.products.includes("load-balancing")))
    .toMatchObject({ purchases: ["load-balancing"] });
});
