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
    options: { id: string; products: string[]; unmapped: string[] }[];
  };
}

it.each(["public-web-search", "custom-tcp-proxy", "public-http-tunnel", "browser-automation", "model-gateway",
  "identity-aware-access", "transactional-email", "inbound-email", "search-for-agents", "signed-object-download",
  "signed-object-upload", "video-storage", "web-search-routing"])("honors a refusal of every alias for %s", capability => {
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
