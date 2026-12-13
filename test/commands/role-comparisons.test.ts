import { expect, it } from "vitest";
import { main } from "../../src/cli.ts";
import { Envelope } from "../../src/core/schema/actions.ts";

const denied = async (): Promise<never> => { throw new Error("These role comparisons must stay offline."); };
async function check(roles: string, query = "Independent tasks", ...flags: string[]) {
  let raw = "";
  const args = ["recommend", "--offline", "--json", "--query", query, ...flags];
  if (roles) args.push("--roles", roles);
  await main(args, { cwd: ".", now: "2026-12-13T00:00:00Z", fetcher: denied, exec: denied, stdout: s => { raw += s; } });
  const env = Envelope.parse(JSON.parse(raw));
  expect(env.errors).toEqual([]);
  return env.results[0] as {
    baseline: object;
    options: { id: string; products: string[] }[];
    role_comparisons: unknown[];
    inferred_capabilities: string[];
    comparison_only_capabilities?: string[];
    products: { slug: string; claims: { capability: string }[] }[];
    facts: { id: string; freshness: string; quote_ref: string | null; scope_ref?: string | null }[];
  };
}

it.each([
  ["background job queue,browser screenshots", ["queues", "browser-run"]],
  ["adaptive video streaming,private object storage", ["stream", "r2"]],
  ["background job queue,Git repositories,isolated shell execution", ["queues", "artifacts", "sandbox"]],
] as const)("surfaces the combination before partial recipes for %s", async (roles, products) => {
  const indexes = products.map((_, i) => i);
  const { options } = await check(roles, "Workers and KV are familiar here.", "--workers-plan", "paid");
  expect(options[0]).toMatchObject({
    products: expect.arrayContaining([...products]), mapped_role_indexes: indexes, unmapped_role_indexes: [],
    unmapped: [], fit: "not_assessed",
  });
  expect(options.slice(1)).toContainEqual(expect.objectContaining({ unmapped_role_indexes: expect.arrayContaining([1]) }));
});

it("keeps a comparison against an already sufficient stack and changes one role at a time", async () => {
  const result = await check("isolated code execution,Git repositories", "Independent tasks", "--current", "sandbox,artifacts,kv");
  expect(result.baseline).toMatchObject({ mapped_role_indexes: [0, 1], unmapped_role_indexes: [] });
  expect(result.options[0]).toMatchObject({
    id: "existing-roles", products: ["sandbox", "artifacts"], added: [], mapped_role_indexes: [0, 1],
    example_fact_ids: ["SF-sandbox-artifacts-example"], fit: "not_assessed",
  });
  expect(result.role_comparisons).toEqual([{
    role_index: 0, reference: "baseline", other_role_indexes: [1], reference_products: ["sandbox"],
    keep_products: ["artifacts"], supported_alternatives: ["dynamic-workers"], listing_candidates: null,
    announcement_refs: [], documentation_matches: [], fit: "not_assessed",
  }]);
});

it.each([
  ["Store build outputs in object storage.", "sandbox,r2,kv", ["r2"]],
  ["Store objects in R2 and record each shipment in a SQL database.", "sandbox,r2,d1,kv", ["r2", "d1"]],
  ["バックアップを R2 に保存する。", "kv,r2,sandbox", ["r2"]],
  ["Keep our SQL database.", "kv,d1,sandbox", ["d1"]],
  ["Send a message on object creation.", "d1,r2,queues,sandbox", ["r2", "queues"]],
  ["Query Iceberg tables using SQL.", "sandbox,basin-sql,basin-catalog,r2,kv", ["basin-sql", "basin-catalog", "r2"]],
] as const)("preserves work specified only by the original goal for %s", async (query, stack, keep) => {
  const result = await check("isolated code execution", query, "--current", stack, "--workers-plan", "paid");
  expect(result.role_comparisons).toMatchObject([{
    role_index: 0, reference: "baseline", other_role_indexes: [], reference_products: ["sandbox"],
    keep_products: [...keep], supported_alternatives: ["dynamic-workers"],
  }]);
});

it("retains an evidenced storage prerequisite when a separate catalog is still missing", async () => {
  const data = await check("isolated code execution", "Query Iceberg tables using SQL and keep our SQL database.",
    "--current", "sandbox,basin-sql,r2,d1,kv");
  expect(data.baseline).toMatchObject({ unmapped: ["iceberg-analytics"] });
  expect(data.role_comparisons).toMatchObject([{ reference: "baseline", keep_products: ["basin-sql", "r2", "d1"] }]);
});

it.each(["Do not store objects in R2.", "R2 に保存しない。", "An R2 team has examples."])(
  "does not require storage based on a product mention alone in %s", async query => {
    const data = await check("isolated code execution", query, "--current", "sandbox,r2,kv");
    expect(data.inferred_capabilities).not.toContain("object-storage");
    expect(data.role_comparisons).toMatchObject([{ keep_products: [] }]);
  });

it("preserves work in the original request when the comparison starts with a proposed design", async () => {
  const result = await check("isolated code execution", "Keep the files in Git repositories.", "--workers-plan", "paid");
  expect(result.role_comparisons).toMatchObject([{
    role_index: 0, reference: "complementary-roles", keep_products: ["artifacts"],
  }]);
});

it("retains shared products and required intermediaries when investigating a different implementation", async () => {
  const result = await check("object event notifications,isolated code execution,object storage", "Independent tasks",
    "--current", "sandbox", "--workers-plan", "paid");
  expect(result.options[0]).toMatchObject({ mapped_role_indexes: [0, 1, 2], unmapped_role_indexes: [] });
  expect(result.role_comparisons).toMatchObject([{
    role_index: 1, reference: "complementary-roles", other_role_indexes: [0, 2],
    reference_products: ["sandbox"], keep_products: ["r2", "queues"], supported_alternatives: ["dynamic-workers"],
  }]);
});

it("requires the queue in the same option and distinguishes a missing role from unrecognized prose", async () => {
  const data = await check("object event notifications,SQL database,normalize polarization", "Independent tasks", "--current", "r2,d1");
  expect(data.baseline).toMatchObject({ mapped_role_indexes: [1], unmapped_role_indexes: [0, 2] });
  expect(data.options.find(o => o.id === "object-arrival")).toMatchObject({ mapped_role_indexes: [0], unmapped_role_indexes: [1, 2] });
});

it("keeps plan and stage restrictions visible and does not move known conflicts ahead of other drafts", async () => {
  const data = await check("background job queue,isolated shell execution", "Independent tasks", "--workers-plan", "free", "--ga-only");
  expect(data.options[0]?.id).not.toBe("complementary-roles");
  expect(data.options.find(o => o.id === "complementary-roles")).toMatchObject({
    mapped_role_indexes: [0, 1], plan_changes: ["sandbox"], stage_conflicts: ["sandbox"], fit: "not_assessed",
  });
});

it("never suggests replacing an external source of truth or reviving an excluded option", async () => {
  const external = await check("prevent double booking,isolated code execution", "Keep existing PostgreSQL authoritative. Prevent double booking.");
  expect(external.options[0]?.id).toBe("existing-authority");
  expect(external.role_comparisons).toEqual([]);
  const excluded = await check("isolated code execution,Git repositories", "Generated JavaScript. No shell, no Git.");
  expect(excluded.role_comparisons).toEqual([]);
  expect(excluded.options.some(o => o.products.includes("sandbox") || o.products.includes("artifacts"))).toBe(false);
});

it("does not make up role indexes when no role list is supplied", async () => {
  const data = await check("", "Run an isolated build from a Git repository.");
  expect(data.role_comparisons).toEqual([]);
  expect(data.baseline).not.toHaveProperty("mapped_role_indexes");
  expect(data.options[0]).not.toHaveProperty("unmapped_role_indexes");
});

it.each([
  "Take a screenshot after rendering and use a background job queue for retries.",
  "スクリーンショットの取得をキューで再試行したい。",
])("brings a jointly mapped design forward from the original request %s", async query => {
  const result = await check("", query, "--workers-plan", "paid");
  expect(result.options[0]).toMatchObject({ products: expect.arrayContaining(["queues", "browser-run"]), unmapped: [] });
  expect(result.options[0]).not.toHaveProperty("mapped_role_indexes");
  expect(result.options.slice(1)).toContainEqual(expect.objectContaining({ products: ["queues"] }));
});

it("does not borrow upload timing from another operation", async () => {
  const result = await check("", "Resize images on demand. Sign the manifest before storing it.", "--current", "r2");
  expect(result.options[0]?.id).toBe("image-variants");
  expect(result.facts.some(f => f.id === "SF-r2-images-upload-example")).toBe(false);
});

it.each([
  "Resize images on demand and sign the manifest before storing it.",
  "Sign a manifest before upload, resize images on demand.",
  "Sign a manifest before upload and resize images on delivery.",
  "画像を配信時に変換し、マニフェストを保存前に署名する。",
  "マニフェストは保存前に署名して画像は配信時にリサイズする。",
])("keeps the timing of a second operation out of an image job for %s", async query => {
  const result = await check("object storage,image transformation", query, "--current", "r2");
  expect(result.options[0]?.id).toBe("image-variants");
  expect(result.options.some(o => o.id === "image-ingest")).toBe(false);
  expect(result.facts.some(f => f.id === "SF-r2-images-upload-example")).toBe(false);
});

it.each([
  "Resize images before upload and render receipts on demand.",
  "公開前の画像をリサイズしてから保存し、納品書は表示時に確認する。",
])("does not turn an unrelated delivery step into an image job for %s", async query => {
  const result = await check("object storage,image transformation", query, "--current", "r2");
  expect(result.options[0]?.id).toBe("image-ingest");
  expect(result.options.some(o => o.id === "image-variants")).toBe(false);
});

it.each([
  ["language model routing across providers", "ai-gateway", "ai-inference"],
  ["言語モデルのリクエストを複数プロバイダーに振り分ける", "ai-gateway", "ai-inference"],
  ["crop and downscale product photos", "images", "object-storage"],
  ["画像のトリミングと縮小", "images", "object-storage"],
  ["HTTP health checks for primary and standby servers with automatic failover", "load-balancing", "scheduled-execution"],
  ["HTTPで本番サーバーを定期監視し、障害時に予備サーバーに切り替える", "load-balancing", "scheduled-execution"],
])("distinguishes a specialized job from familiar background services for %s", async (job, slug, unrelated) => {
  const data = await check(job, "We use Workers, R2 and D1 elsewhere.");
  expect(data.options[0]).toMatchObject({ products: [slug], mapped_role_indexes: [0] });
  expect(data.inferred_capabilities).not.toContain(unrelated);
});

it.each([
  ["host a language model to generate text", "model-gateway"],
  ["route HTTP traffic to a model documentation page", "model-gateway"],
  ["a scheduled job for HTTP status reports", "origin-failover"],
  ["failover for a hosted language model provider", "origin-failover"],
  ["crop inventory report for our farm", "image-transformation"],
  ["Optimize SQL queries. Keep photos in the existing store.", "image-transformation"],
  ["Transform JSON before storage. Also show a photo catalog.", "image-transformation"],
  ["既存の写真を使う。データはCSVに変換する。", "image-transformation"],
  ["画像を R2 に保存し、SQL を最適化する。", "image-transformation"],
  ["画像を保管し、JSON を変換する。", "image-transformation"],
  ["CSV を変換し、写真を保存する。", "image-transformation"],
  ["画像を保存する一方で、クエリを最適化します。", "image-transformation"],
  ["Save the photos and optimize the SQL queries.", "image-transformation"],
])("does not infer a different capability for %s", async (job, absent) => {
  const data = await check(job);
  expect(data.inferred_capabilities).not.toContain(absent);
});

it.each([
  "Route language model requests across providers. Summarize support tickets.",
  "Route language model requests across providers and translate the replies.",
  "Use LLM routing and generate text for each accepted request.",
  "Use an AI gateway to route language model requests. Classify new tickets.",
  "Use LLM routing and email summarization.",
  "Route model requests and translate the customer feedback.",
  "言語モデルのリクエストを振り分け、届いたメッセージを要約する。",
  "言語モデルのリクエストを振り分け、届いたメッセージを分類する。",
  "言語モデルのルーティングと文章の翻訳が必要です。",
])("preserves explicit inference work alongside model routing for %s", async query => {
  const result = await check("", query, "--workers-plan", "paid");
  expect(result.inferred_capabilities).toEqual(expect.arrayContaining(["ai-inference", "model-gateway"]));
  expect(result.options).toContainEqual(expect.objectContaining({
    products: expect.arrayContaining(["ai-gateway", "workers-ai"]), unmapped: [], fit: "not_assessed",
  }));
});

it.each([
  "Route language model requests across providers.",
  "Only add LLM routing for our existing providers.",
  "Route model requests to our existing chatbot provider.",
  "Route model requests to our existing image generation provider.",
  "Route model requests. Our chatbot provider already runs inference.",
  "Route model requests. Our existing provider already handles translation.",
  "Route model requests. Our existing provider handles summarization and translation.",
  "Route model requests. Our existing provider handles summarization and translation is already handled by that provider.",
  "Use LLM routing. Translation is handled by our existing provider.",
  "Use LLM routing. Translation is already performed by the current service.",
  "Route model requests. Our existing provider handles translation and summarization.",
  "Route model requests. Our existing provider handles transcription, summarization, and translation.",
  "Use LLM routing. We use our existing service for translation and classification.",
  "Use LLM routing. Our existing model summarizes and translates the responses.",
  "言語モデルのリクエストを振り分ける。要約と翻訳は既存サービスが処理します。",
  "Route model requests. No need for inference.",
  "Use LLM routing. Do not run inference.",
  "Route model requests. No new model inference.",
  "Route model requests. Our existing provider summarizes the messages.",
  "Route model requests to our existing translation provider. No new model inference.",
  "Route model requests. No new model inference. Use our existing provider for translation.",
  "Route model requests to our existing translation provider.",
  "Route model requests. Use our existing provider for translation.",
  "Route model requests to our summarization service.",
  "言語モデルのリクエストを既存の翻訳サービスに振り分ける。推論は不要。",
  "言語モデルのリクエストを既存の翻訳サービスに振り分ける。",
  "言語モデルのルーティングだけ。推論は不要です。",
  "言語モデルのリクエストを振り分け、要約は既存サービスが処理します。",
  "言語モデルのルーティング。既存のモデルで翻訳済みです。",
  "言語モデルのリクエストを既存のチャットボット事業者に振り分ける。",
  "言語モデルのリクエストを振り分ける。",
  "Route language model requests across providers. Do not summarize or translate.",
  "AI request logging for our existing model. No need to generate text.",
  "LLM のルーティング。要約は不要です。",
  "言語モデルのリクエストを振り分ける。翻訳しない。",
])("does not require a second model provider for routing alone in %s", async query => {
  const result = await check("", query);
  expect(result.inferred_capabilities).not.toContain("ai-inference");
  expect(result.options.every(o => !o.products.includes("workers-ai"))).toBe(true);
});

it.each([
  ["届いたメッセージを要約する。", false],
  ["届いたメッセージを分類する。", false],
  ["メッセージの翻訳をしたい。", false],
  ["キューから受け取ったメッセージを要約する。", true],
  ["メッセージを要約する。別のジョブは非同期で処理する。", true],
])("separates the message content from the delivery method for %s", async (goal, queued) => {
  const result = await check("", goal);
  expect(result.inferred_capabilities).toContain("ai-inference");
  expect(result.inferred_capabilities.includes("async-messaging")).toBe(queued);
});

it.each([
  ["Route language model requests. Do not summarize or translate.", "summarize messages"],
  ["Route language model requests. Do not summarize or translate.", "translate messages"],
  ["Route model requests. No new model inference.", "language model inference"],
  ["Route model requests. No new model inference.", "translate messages"],
  ["Route model requests. No new model inference.", "generate text embeddings"],
  ["Route model requests to our existing translation provider.", "translate messages"],
  ["言語モデルのルーティング。推論は不要です。", "メッセージを要約する"],
  ["言語モデルのリクエストを振り分ける。要約は既存サービスが処理します。", "メッセージを要約する"],
  ["言語モデルのルーティング。メッセージを要約しない。", "メッセージを要約する"],
])("does not let an extra role reinstate an excluded inference task in %s", async (query, task) => {
  const result = await check("language model routing," + task, query);
  expect(result.inferred_capabilities).toEqual(["model-gateway"]);
  expect(result.options[0]).toMatchObject({ products: ["ai-gateway"], unmapped_role_indexes: [1] });
});

it("keeps an independent translation task after declining summaries", async () => {
  const data = await check("language model routing,summarize support tickets,translate replies",
    "Route model requests. Do not summarize. Translate replies.");
  expect(data.options.find(o => o.id === "complementary-roles")).toMatchObject({ products: expect.arrayContaining(["ai-gateway", "workers-ai"]),
    mapped_role_indexes: [0, 2], unmapped_role_indexes: [1] });
  expect(data.options[0]?.id).not.toBe("complementary-roles");
});

it.each([
  "summarize tickets and redact personal identifiers",
  "redact personal identifiers before summarizing tickets",
  "チケットを要約して個人情報を伏せる",
])("does not discard an unknown job next to a rejected task in %s", async role => {
  const data = await check("language model routing," + role + ",translate replies",
    "Do not summarize. Redact personal identifiers. Translate replies and route language model requests.");
  expect(data.options.some(o => o.id === "complementary-roles")).toBe(false);
  expect(data.options[0]).toMatchObject({ unmapped_role_indexes: expect.arrayContaining([1]) });
});

it.each([
  ["Our existing provider summarizes tickets. Summarize new reports and route language model requests.", "summarize reports"],
  ["Translate reports. Our existing provider translates tickets. Use LLM routing.", "translate reports"],
  ["通知の要約は既存サービスが処理します。別途、報告書を要約して言語モデルのリクエストを振り分けます。", "報告書を要約する"],
])("keeps a second task of the same kind in %s", async (query, role) => {
  const data = await check("language model routing," + role, query);
  expect(data).toMatchObject({ excluded_signals: [] });
  expect(data.options[0]).toMatchObject({
    products: expect.arrayContaining(["ai-gateway", "workers-ai"]), mapped_role_indexes: [0, 1],
  });
});

it("does not treat an unknown job as an explicitly declined operation", async () => {
  const data = await check("language model routing,unfamiliar task,translate replies",
    "Route model requests. Do not summarize. Translate replies.");
  expect(data.options.some(o => o.id === "complementary-roles")).toBe(false);
});

it.each([
  ["workers", "complementary-roles"],
  ["workers-ai,r2,ai-gateway", "existing-roles"],
])("includes an evidenced job named only by the original request alongside supplied roles on %s", async (current, design) => {
  const data = await check("summarize reports,object storage",
    "Ticket summarization is handled by our existing provider. Route language model requests.",
    "--current", current, "--workers-plan", "paid");
  expect(data.options[0]).toMatchObject({ id: design, products: expect.arrayContaining(["workers-ai", "r2", "ai-gateway"]),
    fit: "not_assessed", unmapped: [], mapped_role_indexes: [0, 1], example_fact_ids: ["SF-gateway-workers-ai-example"] });
  expect(data.options[0]?.products).toHaveLength(3);
});

it.each(["d1", "d1,durable-objects,r2"])("does not assign a consistency requirement to an unrelated store on %s", async current => {
  const data = await check("browser screenshots,Git repositories", "Strong consistency is required.", "--current", current);
  for (const option of data.options.filter(o => o.products.includes("d1"))) {
    expect(option).toMatchObject({ unmapped: expect.arrayContaining(["browser-page-export", "git-compatible-repositories"]) });
  }
  expect(data.options.some(o => o.id === "complementary-roles")).toBe(false);
});

it.each([
  ["Our existing provider handles translation for invoices.", "translate support tickets"],
  ["Ticket summarization is handled by our existing provider. Route language model requests.", "summarize reports"],
  ["Invoice translation is handled by our existing provider.", "translate support tickets"],
  ["All ticket summarization is handled by our existing provider.", "summarize invoices"],
  ["Our existing provider summarizes invoices.", "summarize monthly reports"],
  ["Our existing provider handles translation for invoices.", "translate invoices and translate support tickets"],
  ["Our existing provider handles translation for invoices.", "translate invoices and support tickets"],
  ["請求書の翻訳は既存サービスが処理します。", "問い合わせを翻訳する"],
])("retains a role for a different object when %s (%s)", async (query, job) => {
  const data = await check(job + ",object storage", query);
  expect(data.inferred_capabilities).toContain("ai-inference");
  expect(data.options[0]).toMatchObject({
    products: expect.arrayContaining(["workers-ai", "r2"]), unmapped_role_indexes: [],
  });
});

it.each([
  ["Our existing provider handles translation for invoices.", "translate invoices"],
  ["Our existing provider summarizes invoices.", "summarize the invoices"],
  ["Ticket summarization is handled by our existing provider.", "summarize tickets"],
  ["All summarization is handled by our existing provider.", "summarize tickets"],
  ["All ticket summarization is handled by our existing provider.", "summarize tickets"],
  ["All translation is handled by our existing provider.", "translate invoices"],
  ["Invoice translation is handled by our existing provider.", "translate invoices"],
  ["Our existing provider handles translation for invoices and reports.", "translate reports"],
  ["請求書の翻訳は既存サービスが処理します。", "請求書を翻訳する"],
])("keeps an assigned operation with the matching object when %s (%s)", async (query, job) => {
  const data = await check(job + ",object storage", query);
  expect(data.inferred_capabilities).not.toContain("ai-inference");
  expect(data.options[0]).toMatchObject({ products: ["r2"], unmapped_role_indexes: [0] });
});

it("keeps the matching old job out when the original request assigns a second job explicitly", async () => {
  const data = await check("translate invoices,translate support tickets,object storage",
    "Our existing provider handles translation for invoices. Translate support tickets.");
  expect(data).toMatchObject({ role_searches: [
    { supported_by: [] }, { supported_by: ["workers-ai"] }, { supported_by: ["r2"] },
  ] });
  expect(data.options.find(o => o.products.includes("workers-ai") && o.products.includes("r2"))).toMatchObject({
    mapped_role_indexes: [1, 2], unmapped_role_indexes: [0],
  });
});

it.each([
  "We already use two hosted language models. Switch to a backup provider on failures and record token counts.",
  "Log token usage and fail over between LLM providers.",
  "既存の言語モデルを維持したまま、障害時は予備のプロバイダに切り替えたい。",
])("checks provider failover independently of hosting another model in %s", async query => {
  const data = await check("", query);
  expect(data.inferred_capabilities).toEqual(["model-gateway"]);
  expect(data.options[0]).toMatchObject({ products: ["ai-gateway"] });
});

it("keeps model hosting separate from unrelated provider changes", async () => {
  const data = await check("", "Run language model inference. Fail over between payment providers.");
  expect(data.inferred_capabilities).not.toContain("model-gateway");
});

it("does not route a model because the payment provider has a backup", async () => {
  const data = await check("", "Use a language model to summarize notes. Our billing service switches to a backup provider.");
  expect(data.inferred_capabilities).not.toContain("model-gateway");
  expect(data.inferred_capabilities).toContain("ai-inference");
});

it.each([
  "Use LLM routing. Our existing provider handles translation. Summarize customer messages.",
  "Use LLM routing. Our existing provider handles summarization and we must translate new reports.",
  "Use LLM routing. Our existing provider handles summarization and translation. Classify incoming messages.",
  "Our existing provider handles summarization and translation, and image generation is a new requirement. Route language model requests.",
  "Use LLM routing. Our existing provider handles summarization and translation will be a new task.",
  "Use LLM routing. Our existing provider handles summarization, but translation must run independently.",
  "Use LLM routing. Our existing provider handles translation for invoices and we need to summarize the new reports.",
  "Use LLM routing. Our existing provider runs inference. Also classify new messages.",
  "Route model requests to an existing translation service. Summarize customer messages.",
  "言語モデルのルーティング。要約は既存サービスが処理します。別途メッセージを翻訳する。",
])("keeps the independently requested operation in %s", async query => {
  const data = await check("", query);
  expect(data.options[0]).toMatchObject({ products: expect.arrayContaining(["ai-gateway", "workers-ai"]) });
});

it.each(["summarize invoices", "translate invoices"])("retains the assigned operation for %s in a shared list", async job => {
  const data = await check(job + ",object storage", "Our existing provider handles summarization and translation of invoices.");
  expect(data.inferred_capabilities).not.toContain("ai-inference");
  expect(data.options[0]).toMatchObject({ products: ["r2"], unmapped_role_indexes: [0] });
});

it("keeps new objects independent of an assigned operation list", async () => {
  const data = await check("translate messages,object storage", "Our existing provider handles summarization and translation of invoices.");
  expect(data.options[0]).toMatchObject({ products: expect.arrayContaining(["workers-ai", "r2"]), unmapped_role_indexes: [] });
});

it("keeps vector search without a new provider when inference is expressly declined", async () => {
  const data = await check("vector similarity search,generate text embeddings",
    "Search an index by vector similarity. Do not run model inference.");
  expect(data.inferred_capabilities).not.toContain("ai-inference");
  expect(data.options.some(o => o.products.includes("workers-ai"))).toBe(false);
  expect(data.options.some(o => o.products.includes("vectorize"))).toBe(true);
});

it.each([
  "The other team has many examples for D1. Monitor HTTP health checks for failover and recover traffic automatically.",
  "HTTP監視により予備サーバーに切り替え、復旧したら戻します。D1やKVの社内事例があります。",
])("does not join an unrelated product name to an origin recovery request in %s", async goal => {
  const data = await check("HTTP health checks with automatic failover", goal);
  expect(data.inferred_capabilities).not.toContain("database-time-travel");
  expect(data.options.map(o => o.products)).toEqual([["load-balancing"]]);
});

it.each([
  "KV reads by key can be stale. Should we move the lookup to a relational database?",
  "We read a public label from Workers KV. Do we gain anything by migrating to SQL?",
  "KV でキーを指定して読み取り、多少古くても構いません。SQL に移行すべきですか？",
  "今の KV の読み取りを SQL に移す利点はある？",
  "Would moving the existing KV lookup to SQL help?",
  "We read records by key from KV. Do we need a SQL migration?",
  "Read invoices from KV by key. Is a migration to SQL necessary?",
  "Read invoices from KV by key. Is a SQL migration required?",
  "Read invoices from KV by key. Should we migrate the data to SQL?",
  "Read sessions from KV by key. Should we, after maintenance, move sessions to SQL?",
  "Read sessions from KV by key. Would we have to move sessions to SQL?",
  "Read sessions from KV by key. Do we have to move sessions to SQL?",
  "Read sessions from KV by key. Would I have to migrate to a relational database?",
  "Read sessions from KV by key. Should we determine whether we must move sessions to SQL?",
  "Read sessions from KV by key. Evaluate whether I will need to move sessions to SQL.",
  "Read sessions from KV by key. Check whether to migrate to SQL.",
  "Read sessions from KV by key. Should we, given that sessions expire, move sessions to SQL?",
  "Read sessions from KV by key. Would we, after the next outage, need a SQL migration?",
  "Read sessions from KV by key. Should we move invoices to SQL and move sessions to SQL?",
  "Read sessions from KV by key. Should we move sessions to SQL and move invoices to SQL?",
  "Read sessions from KV by key. Should we migrate sessions to SQL or switch invoices to SQL?",
  "KV lookup service. Is a migration to SQL necessary?",
  "KV の読み取りを使っています。SQL への移行は必要ですか？",
  "KV reads by key can tolerate stale reads. Should we switch to SQL?",
  "KV の読み取りは数分古い値を読んでもよい。SQL に移行すべきですか？",
  "We read a record from KV by key. Stale reads are acceptable. Should we move to SQL?",
])("keeps evidence for a suggested database migration outside the required design in %s", async query => {
  const data = await check("", query, "--current", "kv");
  expect(data.inferred_capabilities).toContain("key-value");
  expect(data.inferred_capabilities).not.toContain("sql-relational");
  expect(data.comparison_only_capabilities).toContain("sql-relational");
  expect(data.products.find(p => p.slug === "d1")?.claims).toContainEqual(expect.objectContaining({ capability: "sql-relational" }));
  expect(data.options[0]).toMatchObject({ id: "reuse-kv", products: ["kv"], added: [], unmapped: [] });
});

it("does not suggest keeping a stale lookup when strong consistency is required", async () => {
  const data = await check("key-value lookup,strong consistency", "We read KV by key. Should we switch to SQL?", "--current", "kv");
  expect(data.options.some(o => o.id === "reuse-kv")).toBe(false);
});

it.each([
  ["Keep our key-value session cache in KV; stale reads are acceptable. Use SQL transactions for invoices as an independent job.",
    "key-value session cache,SQL transactions for invoices"],
  ["Use SQL transactions for invoices. The separate KV session cache can be stale.",
    "SQL transactions for invoices,key-value session cache"],
  ["Store session data in a KV cache. Separately handle payment transactions in SQL.",
    "key-value session cache,SQL transactions"],
  ["セッション用の KV キャッシュは古い値を読んでもよい。別の請求処理では SQL トランザクションを使う。",
    "key-value session cache,SQL transactions"],
  ["Keep a separate session cache with eventual consistency. The invoice database needs strong consistency.",
    "key-value session cache,SQL with strong consistency"],
  ["Keep our KV session cache. Use SQL transactions for invoices as an independent job. Do not mirror records between stores.",
    "key-value session cache,SQL transactions for invoices"],
  ["Do not sync both stores. Use a separate KV cache for sessions. SQL transactions are for invoices.",
    "key-value session cache,SQL transactions for invoices"],
  ["Our session cache in KV is independent. Use SQL transactions for invoicing without replicating rows to KV.",
    "key-value session cache,SQL transactions for invoices"],
  ["KV はセッションのキャッシュ用に残す。別の請求処理は SQL トランザクションを使う。データは同期しない。",
    "key-value session cache,SQL transactions for invoices"],
])("keeps distinct stores when the guarantee is scoped to the other job in %s", async (goal, roles) => {
  const data = await check(roles, goal, "--current", "kv,d1");
  expect(data.baseline).toMatchObject({ unmapped: [], mapped_role_indexes: [0, 1], unmapped_role_indexes: [] });
  expect(data.options[0]).toMatchObject({ id: "existing-roles", products: expect.arrayContaining(["kv", "d1"]),
    unmapped: [], added: [], mapped_role_indexes: [0, 1], fit: "not_assessed" });
});

it("does not read an asynchronous job as synchronization between two stores", async () => {
  const data = await check("key-value session cache,SQL transactions",
    "セッションは KV キャッシュ。別の請求処理には SQL トランザクションを使う。請求書の発行は非同期。", "--current", "kv,d1");
  expect(data.baseline).toMatchObject({ unmapped: ["async-messaging"], mapped_role_indexes: [0, 1] });
});

it.each([
  ["All key-value reads require strong consistency. Use SQL transactions for independent reports.",
    "key-value cache with strong consistency,SQL transactions for reports"],
  ["Our session cache in KV needs atomic compare-and-swap. The separate SQL database handles transactions.",
    "key-value session cache,SQL transactions"],
  ["Keep a KV cache for session data. Strong consistency is required. SQL handles a separate report.",
    "key-value cache,SQL database"],
  ["An unrelated report is independent. Each KV write requires an atomic transaction in SQL for the same key.",
    "key-value lookup,SQL transactions"],
  ["Read records from KV by key. These reads must be strongly consistent with a separate SQL database.",
    "key-value lookup,SQL with strong consistency"],
  ["KV からキーで読み取る。同じデータを別の SQL データベースと強い整合性で同期させる。",
    "key-value lookup,SQL with strong consistency"],
  ["Read records from KV by key. The same records must have strong consistency across both stores, including a separate SQL database.",
    "key-value lookup,SQL with strong consistency"],
  ["Keep a separate session cache in KV. Sync records with our SQL database with strong consistency.",
    "key-value session cache,SQL with strong consistency"],
  ["Keep an independent KV cache. Both stores must have strong consistency with our SQL database.",
    "key-value cache,SQL with strong consistency"],
  ["Read records from KV. Use a separate SQL database with strong consistency.",
    "key-value lookup,SQL with strong consistency"],
  ["Keep an independent KV cache. Do not mirror invoices. Synchronize session rows with SQL using strong consistency.",
    "key-value cache,SQL with strong consistency"],
  ["Keep an independent KV cache. Do not mirror invoices when you synchronize session rows with SQL using strong consistency.",
    "key-value cache,SQL with strong consistency"],
  ["Keep an independent KV cache. Do not mirror invoices while synchronizing session rows with SQL using strong consistency.",
    "key-value cache,SQL with strong consistency"],
  ["Keep an independent KV cache. Do not sync receipts while mirroring session data to SQL with strong consistency.",
    "key-value cache,SQL with strong consistency"],
])("keeps the lookup unresolved if the guarantee may also apply to it in %s", async (goal, roles) => {
  const data = await check(roles, goal, "--current", "kv,d1");
  expect(data.baseline).toMatchObject({ unmapped: expect.arrayContaining(["key-value"]), unmapped_role_indexes: expect.arrayContaining([0]) });
  expect(data.options.some(o => o.products.includes("kv"))).toBe(false);
});

it.each([
  "Keep our key-value cache in KV for sessions. Move invoices to SQL.",
  "Move invoices to SQL. Keep our key-value cache in KV for sessions.",
  "Keep our session cache in KV and move invoices to a relational database.",
  "Keep the session cache in KV. Store invoices in SQL.",
  "セッション用の KV は維持します。請求書を SQL へ移行します。",
  "We read sessions from KV by key. Migrate the invoice data to SQL.",
  "Read sessions from KV by key. Move invoices to SQL. Move credits to SQL.",
  "Read sessions from KV by key. Move invoices to SQL. Should we also move sessions to SQL?",
  "Read sessions from KV by key. Read labels from KV by key. Move sessions to SQL. Move invoices to SQL.",
  "Read sessions from KV by key. Read labels from KV by key. Move invoices to SQL. Move sessions from KV to SQL.",
  "Read sessions from KV by key. Read labels from KV by key. Move sessions from KV to SQL. Move invoices to SQL.",
  "Read sessions from KV by key. Read labels from KV by key. Move the sessions from our KV store to SQL.",
  "セッションの読み取りは KV に残す。売上データを SQL に移行する。",
])("keeps the source of an independent lookup distinct from a SQL move in %s", async query => {
  const data = await check("", query, "--current", "kv");
  expect(data.inferred_capabilities).toEqual(expect.arrayContaining(["key-value", "sql-relational"]));
  expect(data.options[0]).toMatchObject({ products: expect.arrayContaining(["kv", "d1"]), added: ["d1"], unmapped: [] });
});

it("keeps an independent proposed migration optional", async () => {
  const data = await check("", "Keep the session key-value cache. Should we move invoices to SQL?", "--current", "kv");
  expect(data.comparison_only_capabilities).toEqual(["sql-relational"]);
  expect(data.options[0]).toMatchObject({ products: ["kv"], added: [] });
});

it.each([
  "Keep our identifiers. A separate service uses KV. Generate embeddings and search by vector similarity.",
  "番号の形式は維持します。別件では KV を使っています。埋め込みを生成して類似検索します。",
  "Read the source documents. A separate app uses KV. Generate embeddings and search by vector similarity.",
])("does not attach unrelated KV usage to %s", async query => {
  const data = await check("run text embedding inference,vector similarity search", query, "--current", "workers,kv");
  expect(data.inferred_capabilities).not.toContain("key-value");
  expect(data.options[0]).toMatchObject({ products: expect.arrayContaining(["workers-ai", "vectorize"]), unmapped: [] });
});

it.each([
  "We read KV by key. Do not move to SQL.",
  "We read from KV by key. We do not plan to move to SQL.",
  "Read KV by key. We don't intend to switch to a relational database.",
  "Read KV by key. We have no plans to move to SQL.",
  "Read KV by key. No need for a SQL migration.",
  "KV の読み取りから SQL に移行する予定はありません。",
  "We read KV by key. No migration to SQL.",
  "We read KV by key. Avoid migrating to a relational database.",
  "KV の読み取りを SQL に移行しない。",
  "KV の読み取りを SQL に移す予定はありません。",
  "We need a simple KV lookup. Strong consistency is unnecessary.",
  "Read KV by key. No need for strong consistency.",
  "KV の読み取りは強い整合性が不要です。",
])("does not add a database in response to an explicit refusal in %s", async query => {
  const data = await check("", query, "--current", "kv");
  expect(data.options[0]).toMatchObject({ id: "reuse-kv", products: ["kv"], unmapped: [] });
  expect(data.options.some(o => o.products.includes("d1"))).toBe(false);
});

it("retains independently required SQL after the user declines a lookup migration", async () => {
  const data = await check("", "We read KV by key. Do not move to SQL. Build a separate report with SQL joins.", "--current", "kv");
  expect(data.inferred_capabilities).toEqual(expect.arrayContaining(["key-value", "sql-relational"]));
  expect(data.options[0]).toMatchObject({ products: expect.arrayContaining(["kv", "d1"]) });
});

it.each([
  ["We use a key-value store. Stale reads are acceptable.", ""],
  ["We read items by key. Stale reads are acceptable.", "key-value lookup"],
  ["古い値を読んでも構いません。", "key-value lookup"],
])("checks stated freshness tolerance across roles and the declared stack in %s", async (query, roles) => {
  const data = await check(roles, query, "--current", "kv");
  expect(data.inferred_capabilities).not.toContain("strong-consistency");
  expect(data.options[0]).toMatchObject({ products: ["kv"], unmapped: [] });
});

it("keeps an optional migration and an independent required SQL report distinct", async () => {
  const data = await check("", "We read a record from KV by key. Should we move to SQL? Monthly reports require SQL joins.", "--current", "kv");
  expect(data.inferred_capabilities).toEqual(expect.arrayContaining(["key-value", "sql-relational"]));
  expect(data.comparison_only_capabilities ?? []).not.toContain("sql-relational");
  expect(data.options[0]).toMatchObject({ products: expect.arrayContaining(["kv", "d1"]) });
});

it.each([
  ["key-value lookup,strong consistency", "Both writes and lookups must address the same key.", "kv,d1"],
  ["key-value lookup", "All reads require strong consistency.", "kv,r2"],
  ["", "We read KV by key. Strong consistency is required.", "kv,d1"],
  ["", "KV の読み取りに強い整合性が必要です。", "kv,d1"],
  ["", "Read KV by key. We require multi-statement transactions.", "kv,d1"],
  ["", "Read KV by key. Use compare-and-swap.", "kv,d1"],
  ["", "Store records in KV and read them by key. Strong consistency is required.", "kv,d1"],
  ["", "We use KV and read records by key. All updates require compare-and-swap.", "kv,d1"],
  ["", "KV に保存して、キー指定で読み取る。強い整合性が必要です。", "kv,d1"],
  ["", "Our primary KV read requires strong consistency. Should we move to SQL? Build separate reports with SQL joins.", "kv,d1"],
  ["", "We read KV by key. We cannot tolerate stale reads.", "kv,d1"],
  ["", "KV のキーから古い値を読んではいけない。", "kv,d1"],
  ["", "We read KV by key. The old feed can tolerate stale reads. The new one requires strong consistency.", "kv,d1"],
  ["key-value store,exactly one winner", "Concurrent claims use a single unique key.", "kv,d1"],
  ["", "We need a strongly consistent key-value lookup with strong consistency on the same key.", "kv,d1"],
])("does not borrow a second store's guarantees for KV in %s %s", async (roles, query, stack) => {
  const data = await check(roles, query, "--current", stack);
  expect(data.inferred_capabilities).toContain("key-value");
  expect(data.options.some(o => o.products.includes("kv"))).toBe(false);
  expect(data.baseline).toMatchObject({ unmapped: expect.arrayContaining(["key-value"]) });
  expect(data.products.find(p => p.slug === "kv")?.claims).toContainEqual(expect.objectContaining({ kind: "gap" }));
  if (roles) expect(data.baseline).toMatchObject({ unmapped_role_indexes: expect.arrayContaining([0]) });
});

it.each([
  ["Read from KV by key. Move these lookups to a relational database.", ""],
  ["We read from KV. Should we move to SQL? A new report requires SQL joins.", ""],
  ["Read-heavy KV. Should we migrate to a relational database?", "SQL database"],
  ["KV の読み取りを SQL に移行します。", ""],
  ["KV でキーを指定して読み取り、SQL に移行する。", ""],
  ["We read KV by key. Move to SQL to benefit from transactions.", ""],
])("preserves an actual SQL requirement in %s", async (query, roles) => {
  const data = await check(roles, query, "--current", "kv");
  expect(data.inferred_capabilities).toContain("sql-relational");
  expect(data.comparison_only_capabilities ?? []).not.toContain("sql-relational");
  expect(data.options.some(o => o.products.includes("d1"))).toBe(true);
});

it.each([
  "Read from KV by key. Move these lookups to a relational database.",
  "Move the current KV key-value lookup to SQL.",
  "Read from KV by key. Complete the SQL migration.",
  "Read invoices from KV by key. The required next step is a migration to SQL.",
  "Read invoices by key from KV. The next step is the SQL migration.",
  "KV で請求書を読み取っています。SQL への移行は必要です。",
  "Read sessions from KV by key. Move invoices to SQL. Move sessions to SQL.",
  "Read sessions from KV by key. Move sessions to SQL. Move invoices to SQL.",
  "Read sessions from KV by key. Move invoices to SQL and move sessions to SQL.",
  "Read sessions from KV by key. Move sessions from KV to SQL.",
  "Read sessions from KV by key. Move the sessions from our KV store to SQL.",
  "Read sessions from KV by key. Read labels from KV by key. Move the labels from KV to SQL. Move sessions from KV to SQL.",
  "Read sessions from KV by key. Should we migrate invoices to SQL? Move sessions to SQL.",
  "Read sessions from KV by key. Should we move invoices to SQL, but after the next maintenance window we must move sessions to SQL.",
  "Read sessions from KV by key. Should we move invoices to SQL, but we have to move sessions to SQL.",
  "Read sessions from KV by key. We discussed whether we should move invoices to SQL, but we must move sessions to SQL.",
  "Read sessions from KV by key. Should we review costs first, given that we must move sessions to SQL?",
  "Read sessions from KV by key. Check whether we need backups, given that we must move sessions to SQL.",
  "Read sessions from KV by key. Should we review pricing because we must move sessions to SQL?",
  "Read sessions from KV by key. Decide whether to update the cache, but we must move sessions to SQL.",
  "Read sessions from KV by key. Should we migrate invoices to SQL, and should we also review plans, but we must move sessions to SQL.",
  "Read sessions from KV by key. We must switch sessions to SQL but should we move invoices to SQL?",
  "Read sessions from KV by key. Should we move invoices to SQL and do we have to evaluate costs? We must move sessions to SQL.",
  "Read sessions from KV by key. Move sessions to SQL. Do we need to migrate invoices to SQL?",
  "Read invoices from KV by key. Move invoices to SQL.",
  "We store invoices in KV. Move invoices to SQL.",
  "We read invoice data from KV by key. Migrate the invoice data to SQL.",
  "Move from KV to SQL. Stop using the key-value store.",
  "Do not keep the key-value cache in KV. Move the lookup to SQL.",
  "We no longer want to keep invoices in KV. Move invoices to SQL.",
  "KV のキーによる検索を維持しない。SQL に移行する。",
  "We read KV values by key today. Migrate these records to SQL.",
  "今の KV での読み取りを SQL に移行してください。",
])("does not lead with the old lookup when the migration is required in %s", async query => {
  const data = await check("", query, "--current", "kv");
  expect(data.options[0]).toMatchObject({ products: ["d1"], added: ["d1"] });
  expect(data.options.some(o => o.id === "reuse-kv")).toBe(false);
});

it.each([
  ["バケットで作成から30日経過した仮ファイルを順次削除したい。毎晩全件を調べる処理は必要ですか？", "expire-objects", "r2"],
  ["オブジェクトストレージの古いデータを自動削除。定期ジョブを運用する余裕がない。", "expire-objects", "r2"],
  ["Expire old objects in our bucket. Do we need a nightly scan?", "expire-objects", "r2"],
  ["Expire old objects but never add a scheduled job.", "expire-objects", "r2"],
  ["Expire old objects in R2. No need for a scheduled job.", "expire-objects", "r2"],
  ["Do not add a scheduled job. Expire old objects.", "expire-objects", "r2"],
  ["Expire old objects in R2 without running a nightly job.", "expire-objects", "r2"],
  ["Expire old objects in R2 after 30 days. Do not run nightly polling.", "expire-objects", "r2"],
  ["Expire old objects. Don't run a scheduled job.", "expire-objects", "r2"],
  ["Wait for approval and resume. Never run a cron job.", "resumable-steps", "workflows"],
  ["Do I need a cron job to expire objects by age in the same bucket?", "expire-objects", "r2"],
  ["Expire old objects. Do I need a scheduled job to delete them?", "expire-objects", "r2"],
  ["Wait for approval and resume. Avoid scheduled polling.", "resumable-steps", "workflows"],
  ["校了通知を待ち、届いたら印刷手配に進む。定期巡回を自作せずに済みますか？", "resumable-steps", "workflows"],
])("does not impose a scheduler when considering how to avoid one in %s", async (query, design, target) => {
  const data = await check("", query, "--current", "r2");
  expect(data.inferred_capabilities).not.toContain("scheduled-execution");
  expect(data.options[0]).toMatchObject({ id: design, products: [target], unmapped: [] });
  expect(data.options.some(o => o.products.includes("workers"))).toBe(false);
});

it.each([
  ["kv", "Keep the existing lookup.", "KV reads by key can be stale. Should we move the lookup to a relational database?", "sql-relational", "d1"],
  ["r2", "Store files in R2.", "Expire stored objects. Do we need a scheduled job?", "scheduled-execution", "workers"],
])("keeps comparisons inside a role on %s available for research", async (stack, goal, role, capability, product) => {
  const data = await check(role, goal, "--current", stack);
  expect(data.comparison_only_capabilities).toEqual([capability]);
  expect(data.inferred_capabilities).not.toContain(capability);
  expect(data.products.find(p => p.slug === product)?.claims).toContainEqual(expect.objectContaining({ capability }));
  expect(data.options[0]).toMatchObject({ products: [stack], added: [] });
});

it.each([
  ["kv", "KV reads by key. Should we move the lookup to SQL?", "SQL database", "sql-relational"],
  ["r2", "Expire stored objects. Do we need a scheduled job?", "scheduled invoicing", "scheduled-execution"],
])("keeps another explicit requirement on %s over a comparison-only mention", async (stack, role, required, capability) => {
  const data = await check(role + "," + required, "Independent jobs", "--current", stack);
  expect(data.inferred_capabilities).toContain(capability);
  expect(data.comparison_only_capabilities ?? []).not.toContain(capability);
});

it("marks a proposed scheduled scan for comparison and keeps its evidence separate", async () => {
  const data = await check("automatic age-based object expiration", "Expire old objects in a bucket. Do I need a scheduled job?", "--current", "r2");
  expect(data.comparison_only_capabilities).toContain("scheduled-execution");
  expect(data.products.find(p => p.slug === "workers")?.claims).toContainEqual(expect.objectContaining({ capability: "scheduled-execution" }));
});

it.each(["Do not expire stored objects.", "Never expire old objects.", "オブジェクトの自動削除は不要。"])(
  "does not propose expiration when a role contradicts %s", async query => {
    const data = await check("object expiration,object storage", query, "--current", "r2");
    expect(data.inferred_capabilities).not.toContain("object-lifecycle");
    expect(data.options.some(o => o.id === "expire-objects")).toBe(false);
    expect(data.options[0]).toMatchObject({ products: ["r2"], unmapped_role_indexes: [0] });
  });

it.each(["expire stored objects by age", "expire objects by prefix", "object expiration by age"])(
  "maps the expiration policy in %s independently of an automatic job", async role => {
    const data = await check(role, "Retain archived files temporarily.", "--current", "r2");
    expect(data.options[0]).toMatchObject({ id: "expire-objects", products: ["r2"], mapped_role_indexes: [0] });
  });

it.each([
  ["Expire old objects in the bucket. I do not need a nightly scan, but export a report every day.", "scheduled-execution"],
  ["オブジェクトのライフサイクルを使う。定期巡回をやめ、毎日別の集計をする。", "scheduled-execution"],
  ["Do I need a scheduled job to build a report?", "scheduled-execution"],
  ["Expire old objects. Do we need a scheduled job to build a separate report?", "scheduled-execution"],
  ["Expire old objects. Do I need a scheduled job for my recurring invoices?", "scheduled-execution"],
  ["Expire old objects. Do we need a scheduled job to delete inactive user accounts?", "scheduled-execution"],
  ["Expire old objects in R2. Do we need a scheduled job to delete expired objects and generate an unrelated report?", "scheduled-execution"],
  ["Expire old objects. Do we need a scheduled job to scan user records?", "scheduled-execution"],
  ["Expire old objects. Do we need a scheduled job to delete expired objects and email me a summary?", "scheduled-execution"],
  ["Expire old objects. Do we need a scheduled job to delete stale rows?", "scheduled-execution"],
  ["Expire old objects. Do we need a scheduled job to poll another service?", "scheduled-execution"],
  ["Do I need a scheduled task to export an unrelated report? Expire old objects.", "scheduled-execution"],
  ["バケットの古いオブジェクトを削除する。別に集計の定期ジョブは必要ですか？", "scheduled-execution"],
  ["KV reads by key can be stale. Should we move to SQL if we need joins?", "sql-relational"],
])("leaves a separate or unresolved workload in place for %s", async (query, needed) => {
  const data = await check("", query, "--current", "r2,kv");
  expect(data.inferred_capabilities).toContain(needed);
});

it.each([
  ["Expire old objects. Export a daily job report every night.", ""],
  ["Expire old objects in our bucket. No nightly scan and run a report every day.", ""],
  ["Expire old objects in R2. Do not run nightly polling but export a report every day.", ""],
  ["Run a daily job for reports without running nightly polling.", ""],
  ["Expire old objects. Export a report every day without a scheduled scan.", ""],
  ["バケットの期限切れオブジェクトを自動削除する。別途毎日売上を集計する。", ""],
  ["Wait for approval. Do I need scheduled polling? Also run the ledger reconciliation every night.", ""],
  ["Expire old objects. No nightly scan.", "scheduled backups"],
])("keeps an independent scheduled task in %s", async (query, roles) => {
  const data = await check(roles, query, "--current", "r2");
  expect(data.inferred_capabilities).toContain("scheduled-execution");
  expect(data.comparison_only_capabilities ?? []).not.toContain("scheduled-execution");
});

it.each([
  ["動画を1本アップロードして回線に合わせて再生したい。", false],
  ["動画をアップロードして再生したい。別途画像を保存する。", true],
  ["動画をアップロードして配信します。オブジェクトストレージにも原本を保存します。", true],
])("distinguishes video ingestion from independent object storage in %s", async (query, storage) => {
  const data = await check("", query, "--current", "r2");
  expect(data.inferred_capabilities.includes("object-storage")).toBe(storage);
  if (!storage) expect(data.options[0]).toMatchObject({ products: ["stream"] });
});

it("preserves separate database and scheduled work when the request needs them", async () => {
  const result = await check("SQL database,scheduled jobs",
    "Recover our D1 database after the import. Schedule a daily job. Also monitor HTTP health for failover.");
  expect(result.inferred_capabilities).toEqual(expect.arrayContaining(["database-time-travel", "scheduled-execution", "origin-failover"]));
});

it.each([
  "I need a daily job. Enable HTTP health checks and failover.",
  "バックアップを毎日実行する。HTTP定期監視で予備サーバーに切り替える。",
])("keeps scheduled work independent of checking the servers in %s", async query => {
  const result = await check("", query);
  expect(result.inferred_capabilities).toEqual(expect.arrayContaining(["scheduled-execution", "origin-failover"]));
  expect(result.options.find(o => o.id === "healthy-origins")).toMatchObject({ unmapped: ["scheduled-execution"] });
});

it("only promotes an existing pair after checking its stage", async () => {
  const result = await check("transactional email,browser screenshots", "Two jobs", "--current", "email-service,browser-run", "--ga-only");
  expect(result.options[0]).toMatchObject({ products: ["browser-run"] });
  expect(result.options.find(o => o.id === "existing-roles")).toMatchObject({ stage_conflicts: ["email-service"] });
});

it.each([
  ["Optimize JSON before writing it. Resize images on demand.", "image-variants"],
  ["Resize images and save only the resized copy on R2", "image-ingest"],
  ["画像を縮小して縮小版だけを保存する", "image-ingest"],
  ["We need object storage and image transformation.", "image-processing"],
])("respects the scope of image timing in %s", async (query, id) => {
  const data = await check("image transformation,object storage", query, "--current", "r2");
  expect(data.options[0]?.id).toBe(id);
  if (id === "image-processing") expect(data.facts.some(f => f.id.startsWith("SF-r2-images-"))).toBe(false);
});

it.each([
  "画像のトリミングは不要。元画像をオブジェクトストレージに保存する。",
  "Keep original photos in object storage. No need to crop or downscale images.",
])("leaves excluded image work out of %s", async query => {
  const data = await check("", query, "--current", "r2");
  expect(data.options[0]?.products).toEqual(["r2"]);
  expect(data.options.every(o => !o.products.includes("images"))).toBe(true);
  expect(data.inferred_capabilities).not.toContain("image-transformation");
});

it.each([
  ["Use precomputed embeddings for vector similarity search.", "vector similarity search"],
  ["We have precomputed embeddings already. Search by vector similarity. No need to generate embeddings.", "vector similarity search"],
  ["We already have precomputed embeddings. Do not generate embeddings.", ""],
  ["既存の埋め込みを使って類似検索したい。埋め込みの生成は不要。", "vector similarity search"],
  ["Use precomputed embeddings. No need to generate embeddings.", "vector similarity search,run text embedding inference"],
  ["Use precomputed embeddings. Do not generate embeddings. Search by vector similarity.", "language model for text embedding inference,vector similarity search"],
  ["Use precomputed embeddings. Do not generate embeddings. Search by vector similarity.", "language model inference to generate embeddings,vector similarity search"],
  ["Use precomputed embeddings. Do not generate embeddings.", "generate embeddings using model inference,vector similarity search"],
  ["Use precomputed embeddings. Do not generate embeddings.", "LLM inference for generating text embeddings,vector similarity search"],
  ["Use precomputed embeddings. Do not generate embeddings.", "run inference to compute embeddings,vector similarity search"],
  ["Use precomputed embeddings instead of generating more.", "vector similarity search,LLM to generate text embeddings"],
])("does not bring back inference through a shorter role for %s", async (query, roles) => {
  const result = await check(roles, query);
  if (roles) expect(result.options.some(o => o.products.includes("vectorize"))).toBe(true);
  expect(result.options.some(o => o.products.includes("workers-ai"))).toBe(false);
  expect(result.facts.some(f => f.id === "SF-vectorize-workers-ai-example")).toBe(false);
  expect(result.inferred_capabilities).not.toContain("ai-inference");
});

it.each([
  "Generate text embeddings using an inference model.",
  "推論モデルで文章をベクトルに変換したい。",
])("does not invent an index when the job ends at embedding generation for %s", async goal => {
  const result = await check("", goal);
  expect(result.options.map(o => o.products)).toEqual([["workers-ai"]]);
  expect(result.inferred_capabilities).toContain("ai-inference");
  expect(result.inferred_capabilities).not.toContain("vector-similarity-search");
});

it.each(["language model inference to generate embeddings", "generate text embeddings", "run text embedding inference"])(
  "combines the remaining search and storage jobs after declining %s", async role => {
    const data = await check(role + ",vector similarity search,object storage",
      "Use precomputed embeddings. Do not generate embeddings. Search by vector similarity.");
    expect(data.options.some(o => o.products.includes("workers-ai"))).toBe(false);
    expect(data.options.find(o => o.id === "complementary-roles")).toMatchObject({
      products: expect.arrayContaining(["vectorize", "r2"]), mapped_role_indexes: [1, 2], unmapped_role_indexes: [0],
      unmapped: [], fit: "not_assessed",
    });
  });

it.each([" and ", " / ", "/", " + ", " & ", " | "])("keeps unknown work after declining embeddings with %s", async separator => {
  const data = await check("generate embeddings" + separator + "redact identifiers,vector similarity search,object storage",
    "Use precomputed embeddings. Do not generate embeddings. Search by vector similarity.");
  expect(data.options.some(o => o.id === "complementary-roles")).toBe(false);
  expect(data.options.some(o => o.products.includes("workers-ai"))).toBe(false);
});

it("does not turn existing embeddings into an inference requirement", async () => {
  const result = await check("", "Use precomputed embeddings for vector similarity search");
  expect(result.inferred_capabilities).toContain("vector-similarity-search");
  expect(result.inferred_capabilities).not.toContain("ai-inference");
  expect(result.options.some(o => o.products.includes("workers-ai"))).toBe(false);
});

it("removes a declined embedding model without losing independent summarization in the same role", async () => {
  const data = await check("language model for text embedding inference and summarize results,vector similarity search",
    "Use precomputed embeddings. Do not generate embeddings. Search by vector similarity.");
  expect(data.inferred_capabilities).toContain("ai-inference");
  expect(data.facts.some(f => f.id === "SF-vectorize-workers-ai-example")).toBe(false);
});

it.each([
  "language model inference to generate embeddings and translate the results",
  "summarize results and use inference for text embedding generation",
])("preserves independent operation evidence in %s", async role => {
  const data = await check(role + ",vector similarity search", "Use precomputed embeddings. Do not generate embeddings.");
  expect(data.inferred_capabilities).toContain("ai-inference");
  expect(data.facts.some(f => f.id === "SF-vectorize-workers-ai-example")).toBe(false);
});

it("keeps independent summarization without using an embedding-generation example", async () => {
  const data = await check("vector similarity search,language model inference",
    "We have precomputed embeddings. Do not generate embeddings. Use inference to summarize the retrieved text.");
  expect(data.options[0]).toMatchObject({
    products: expect.arrayContaining(["vectorize", "workers-ai"]), mapped_role_indexes: [0, 1], unmapped_role_indexes: [],
  });
  expect(data.facts.some(f => f.id === "SF-vectorize-workers-ai-example")).toBe(false);
});

it.each([
  "Use existing embeddings for previously indexed documents. Generate query embeddings on demand.",
  "文書は計算済みのベクトルを使う。検索時にクエリの埋め込みを生成したい。",
])("permits query embedding generation when only the document vectors are supplied for %s", async query => {
  const result = await check("run text embedding inference,vector similarity search", query);
  expect(result.options[0]).toMatchObject({
    products: expect.arrayContaining(["workers-ai", "vectorize"]), mapped_role_indexes: [0, 1],
    example_fact_ids: ["SF-vectorize-workers-ai-example"],
  });
});

it.each([
  ["Do not generate document embeddings. Generate query embeddings on demand and search a vector index.", ""],
  ["Do not generate query embeddings. Generate document embeddings for vector similarity search.", ""],
  ["Use precomputed document vectors for vector similarity search.", "generate query embeddings,vector similarity search"],
  ["文書の埋め込みの生成は不要。クエリの埋め込みを生成し、類似検索をする。", ""],
])("keeps a request to embed one side when the other side is already supplied for %s", async (query, roles) => {
  const result = await check(roles, query);
  expect(result.inferred_capabilities).toEqual(expect.arrayContaining(["ai-inference", "vector-similarity-search"]));
  expect(result.options[0]).toMatchObject({
    products: expect.arrayContaining(["workers-ai", "vectorize"]), example_fact_ids: ["SF-vectorize-workers-ai-example"],
  });
});

it.each([
  ["Use precomputed query vectors and precomputed document vectors for vector similarity search.", ""],
  ["Use precomputed query and document embeddings for similarity search.", "vector similarity search"],
  ["Do not generate document embeddings. Use a vector index for similarity search.", "generate document embeddings,vector similarity search"],
  ["Do not generate embeddings. Use a vector index for similarity search.", "generate query embeddings,vector similarity search"],
])("respects supplied vectors when there is no independent generation request for %s", async (query, roles) => {
  const result = await check(roles, query);
  expect(result.inferred_capabilities).not.toContain("ai-inference");
  expect(result.options.some(o => o.products.includes("workers-ai"))).toBe(false);
  expect(result.facts.some(f => f.id === "SF-vectorize-workers-ai-example")).toBe(false);
});

it.each([
  "Do not generate document embeddings. Do not generate query embeddings.",
  "Do not generate query embeddings. Do not generate document embeddings.",
  "文書の埋め込みの生成は不要。クエリの埋め込みの生成も不要。",
  "Use precomputed document and query vectors.",
  "Use precomputed query vectors and precomputed document vectors.",
  "Do not generate embeddings.",
])("a generic role cannot override restrictions on both sources for %s", async constraint => {
  const phrases = ["run text embedding inference", "generate text embeddings"];
  const cases = await Promise.all(phrases.map(role =>
    check(role + ",vector similarity search", constraint + " Use an existing index for vector similarity search.")));
  for (const result of cases) {
    expect(result.inferred_capabilities).not.toContain("ai-inference");
    expect(result.options[0]).toMatchObject({ products: ["vectorize"], unmapped_role_indexes: [0] });
    expect(result.facts.some(f => f.id === "SF-vectorize-workers-ai-example")).toBe(false);
  }
});

it("does not move an externally handled form onto a familiar Pages deployment", async () => {
  const data = await check("serverless form handler,form spam",
    "Our form handler stays on an external backend. Limit automated submissions.", "--current", "pages");
  expect(data.options.some(o => o.products.includes("pages"))).toBe(false);
});

it.each([
  "Our existing backend handles our forms for billing. Handle signup forms with Pages and prevent form spam.",
  "Our backend handles billing forms. Pages Functions handles the contact form.",
  "Our existing backend handles billing forms and Pages handles signup forms.",
  "The existing backend handles billing forms and we handle contact forms on Pages.",
  "Handle signup forms with Pages and prevent form spam. Our existing backend handles billing forms.",
  "Keep billing forms on the existing backend, but handle registration forms on Pages.",
  "Keep contact and billing forms on the existing backend. Handle signup forms on Pages.",
  "請求フォームの送信先は外部バックエンドです。登録フォームは Pages で処理し自動登録を防ぎます。",
])("keeps a Pages handler for a different form in %s", async query => {
  const data = await check("serverless form handler,form spam", query, "--current", "pages");
  expect(data.options[0]).toMatchObject({ id: "pages-form-check", mapped_role_indexes: [0, 1],
    example_fact_ids: ["SF-pages-turnstile-example"] });
});

it("maps named form roles to the matching handlers only", async () => {
  const data = await check("billing form handler,signup form handler,form spam",
    "Our existing backend handles billing forms. Handle signup forms on Pages.", "--current", "pages");
  expect(data.options.find(o => o.id === "pages-form-check")).toMatchObject({
    mapped_role_indexes: [1, 2], unmapped_role_indexes: [0],
  });
});

it.each(["受付しないといけない", "処理しないといけません", "受付しないとならない"])(
  "keeps a required Pages handler for a different form in %s", async obligation => {
    const query = "注文フォームは外部バックエンドで処理します。Pagesでお問い合わせフォームを" + obligation + "。";
    const data = await check("form spam", query, "--current", "pages");
    expect(data.inferred_capabilities).toContain("static-site-form-handler");
    expect(data.options[0]).toMatchObject({ id: "pages-form-check" });
    expect(data).not.toHaveProperty("form_handler_conflict");
  });

it.each(["受付しない", "処理しません"])("respects a rejected Pages handler in %s", async rejection => {
  const data = await check("form spam", "Pagesでお問い合わせフォームを" + rejection + "。", "--current", "pages");
  expect(data.inferred_capabilities).not.toContain("static-site-form-handler");
  expect(data.options.some(o => o.products.includes("pages"))).toBe(false);
});

it("asks where the same contact form should go when both Pages and our backend receive it", async () => {
  const query = "Pages Functions handles the contact form. Our backend receives contact forms.";
  const data = await check("", query, "--current", "pages");
  expect(data).toMatchObject({ form_handler_conflict: { in_query: true, role_indexes: [] } });
  expect(data.options.some(o => o.products.includes("pages"))).toBe(false);
});

it("keeps form contents and spam protection as separate requirements", async () => {
  const data = await check("", "フォームの入力内容を受け付ける。フォームのスパムを防ぐ。", "--current", "pages");
  expect(data.options[0]).toMatchObject({ id: "pages-form-check", products: ["pages", "turnstile"] });
});

it.each(["contact and signup form handler on Pages", "Pages handles contact and signup forms"])(
  "does not mark a mixed role complete because only one form can move in %s", async role => {
    const data = await check(role + ",form spam",
      "Our existing backend handles contact forms.", "--current", "pages");
    expect(data).toMatchObject({
      form_handler_conflict: { in_query: false, role_indexes: [0] },
      role_searches: [{ supported_by: [] }, { supported_by: ["turnstile"] }],
      baseline: { unmapped_role_indexes: [0, 1] },
    });
    expect(data.options.find(o => o.id === "pages-form-check")).toMatchObject({
      mapped_role_indexes: [1], unmapped_role_indexes: [0], fit: "not_assessed",
    });
  });

it.each(["フォームのボット対策処理のみ", "フォームのスパム処理", "フォームのボット対策を Pages で処理"])(
  "keeps the submitted form distinct from the protection task in %s", async role => {
    const data = await check(role, "Pagesで登録フォームを受け付ける。", "--current", "pages");
    expect(data.inferred_capabilities).toContain("static-site-form-handler");
    expect(data).toMatchObject({
      role_searches: [{ inferred_capabilities: ["form-bot-check"], supported_by: ["turnstile"] }],
    });
    expect(data.options[0]).toMatchObject({ products: ["pages", "turnstile"], mapped_role_indexes: [0] });
  });

it.each(["フォームの受付", "フォームの送信内容を処理", "フォーム送信を受け付ける", "フォームの入力内容を受け付ける"])(
  "still assigns a separate explicit form handler in %s", async role => {
    const data = await check(role + ",フォームのスパム", "Pagesで登録フォームを受け付ける。");
    expect(data.options[0]).toMatchObject({ products: ["pages", "turnstile"], mapped_role_indexes: [0, 1] });
  });

it("maps the only unassigned Pages handler to an unnamed form job without a declared stack", async () => {
  const data = await check("Pages Functions should handle form submissions,form spam",
    "Pages Functions handles the contact form. Our existing backend handles invoice forms.");
  expect(data.options[0]).toMatchObject({ id: "pages-form-check", mapped_role_indexes: [0, 1] });
  expect(data).not.toHaveProperty("form_handler_conflict");
});

it.each([
  ["Our existing backend handles contact forms.", "signup form handler on Pages"],
  ["Our existing backend handles billing and contact forms.", "handle signup forms on Pages"],
  ["問い合わせフォームは外部バックエンドで処理します。", "登録フォームは Pages で処理する"],
  ["外部バックエンドで請求フォームを処理します。", "登録フォームは Pages で処理する"],
  ["既存のバックエンドが問い合わせフォームを受け付けます。", "登録フォームは Pages で処理する"],
])("combines an explicit Pages role with a different handler in the request %s", async (query, role) => {
  const data = await check(role + ",form spam", query, "--current", "pages");
  expect(data.options[0]).toMatchObject({ id: "pages-form-check", mapped_role_indexes: [0, 1],
    products: ["pages", "turnstile"], example_fact_ids: ["SF-pages-turnstile-example"] });
});

it.each([
  ["Our existing backend handles contact forms.", "contact form handler on Pages"],
  ["Our existing backend handles billing and contact forms.", "contact form handler on Pages"],
  ["Our existing backend handles all forms.", "signup form handler on Pages"],
  ["Our existing backend handles every form.", "signup form handler on Pages"],
  ["Our existing backend handles all web forms.", "signup form handler on Pages"],
  ["全てのフォームは外部バックエンドで処理します。", "登録フォームは Pages で処理する"],
  ["外部バックエンドで登録フォームを処理します。", "登録フォームは Pages で処理する"],
  ["既存のバックエンドが問い合わせフォームを受け付けます。", "問い合わせフォームは Pages で処理する"],
  ["既存のバックエンドで全てのフォームを処理します。", "登録フォームは Pages で処理する"],
  ["既存の問い合わせフォームは外部バックエンドで処理します。", "問い合わせフォームは Pages で処理する"],
  ["既存のバックエンドですべてのフォームを処理します。", "登録フォームは Pages で処理する"],
  ["すべてのフォームは外部バックエンドで処理します。", "登録フォームは Pages で処理する"],
  ["送信されたフォームは外部バックエンドで処理します。", "登録フォームは Pages で処理する"],
  ["問い合わせフォームは外部バックエンドで処理します。", "問い合わせフォームは Pages で処理する"],
])("does not redirect an overlapping or unresolved form in %s", async (query, role) => {
  const data = await check(role + ",form spam", query, "--current", "pages");
  expect(data.options.some(o => o.products.includes("pages"))).toBe(false);
  expect(data.options[0]).toMatchObject({ products: ["turnstile"], unmapped_role_indexes: [0] });
});

it("resolves each named handler independently across supplied roles", async () => {
  const data = await check("existing backend handles contact forms,signup form handler on Pages,form spam",
    "Prevent automated form submissions.", "--current", "pages");
  expect(data.options.find(o => o.id === "pages-form-check")).toMatchObject({
    mapped_role_indexes: [1, 2], unmapped_role_indexes: [0],
  });
});

it.each([
  ["signup form handler on Pages,handle form submissions,form spam", 0, 1],
  ["serverless form handler,signup form handler on Pages,form spam", 1, 0],
] as const)("keeps the unnamed role unresolved alongside another explicitly assigned role %s", async (roles, named, unknown) => {
  const data = await check(roles, "Our existing backend handles contact forms.", "--current", "pages");
  expect(data.options.find(o => o.id === "pages-form-check")).toMatchObject({
    mapped_role_indexes: [named, 2], unmapped_role_indexes: [unknown],
  });
});

it("a role with the same external assignment keeps the handler outside Pages", async () => {
  const data = await check("existing backend handles contact forms,contact form handler on Pages,form spam",
    "Prevent automated form submissions.", "--current", "pages");
  expect(data.options.some(o => o.products.includes("pages"))).toBe(false);
});

it("does not infer a second form from the name of an external form or a generic Pages role", async () => {
  const data = await check("handle form submissions on Pages,form spam",
    "Our existing backend handles signup forms. We have a Pages site.", "--current", "pages");
  expect(data.options.some(o => o.products.includes("pages"))).toBe(false);
});

it.each([
  "Our existing Pages site must handle form submissions on Pages and stop form spam. We have no external backend.",
  "Use a serverless form handler on Pages without an existing backend.",
  "Another product has a separate backend. Keep form handling with the current static site.",
  "Do not send the form to an external backend. Use the Pages handler.",
  "Do not keep the form handler on our existing backend. Move it to Pages.",
  "The existing backend handles billing. Our Pages site needs the form handler.",
  "外部のバックエンドはありません。既存の Pages でフォームを処理して自動登録を防ぎたい。",
  "既存の Pages でフォームを処理したい。外部のバックエンドは請求書の発行専用です。",
  "Our existing backend handles billing and a worker handles form submissions.",
  "フォームの送信先は外部バックエンドではありません。Pages で登録を受け付けます。",
  "外部バックエンドで登録フォームを処理しません。Pages で受け付けます。",
  "The existing backend handles unrelated invoices. Handle our signup forms on Pages.",
])("keeps Pages in scope if another backend is absent or unrelated for %s", async query => {
  const result = await check("handle form submissions on Pages,form spam", query, "--current", "pages");
  expect(result.options[0]).toMatchObject({
    id: "pages-form-check", products: ["pages", "turnstile"], mapped_role_indexes: [0, 1],
    example_fact_ids: ["SF-pages-turnstile-example"],
  });
});

it.each([
  "Keep the form handler on our existing backend.",
  "The form handler must stay on our existing backend.",
  "Our forms are handled by our existing backend.",
  "Our existing backend handles billing and a separate backend handles form submissions.",
  "Our existing backend will continue to handle form submissions.",
  "Our existing backend handles form submissions.",
  "Send the form to the external backend.",
  "The form handler is on our existing backend.",
  "フォームの送信先は外部のバックエンドです。",
  "送信されたフォームは外部バックエンドで処理します。",
  "フォームの送信先は外部バックエンドですが、画像は保存しません。",
  "外部バックエンドで登録フォームを処理します。",
  "既存のバックエンドが問い合わせフォームを受け付けます。自動登録を防ぎます。",
  "Our existing backend processes our signup forms. Prevent form spam.",
  "Our existing backend handles contact and signup forms. Prevent form spam.",
  "The existing backend handles billing, contact and signup forms.",
  "Our existing backend handles login, contact, and signup forms.",
  "Our contact and signup forms go to an external backend.",
  "The existing backend handles our customer feedback forms. Block automated submissions.",
  "Keep the existing backend for contact forms.",
  "Our existing backend accepts our login form, but no uploads are required.",
  "Our signup forms stay on the existing backend. Another service hosts the Pages website.",
])("honors a form handler kept elsewhere for %s", async query => {
  const result = await check("serverless form handler,form spam", query, "--current", "pages");
  expect(result.options.some(o => o.products.includes("pages"))).toBe(false);
  expect(result.options.some(o => o.products.includes("turnstile"))).toBe(true);
});

it.each([
  "Our existing backend handles signup forms. Do not handle billing forms on Pages.",
  "Our existing backend accepts contact forms. Pages displays a form guide.",
  "Our existing backend handles all forms. We use Pages for static content.",
])("does not invent a Pages form requirement for %s", async query => {
  const result = await check("serverless form handler,form spam", query, "--current", "pages");
  expect(result.options.some(o => o.products.includes("pages"))).toBe(false);
});

it.each([
  "Keep an existing backend for handling form submissions. No form handler on Pages.",
  "フォームの送信先は外部のバックエンドです。Pages でフォームを処理する必要はありません。",
])("applies the caller's decision on the existing form handler across all searches for %s", async goal => {
  const result = await check("form spam,form handler on Pages", goal, "--current", "pages");
  expect(result.options.some(o => o.products.includes("pages"))).toBe(false);
  expect(result.facts.some(f => f.id === "SF-pages-turnstile-example")).toBe(false);
  expect(result.inferred_capabilities).not.toContain("static-site-form-handler");
});

it("respects the shell in a supplied role when proposing execution options for the main request", async () => {
  const data = await check("durable workflow in a shell", "Use JavaScript loaded at runtime.");
  expect(data.options.some(o => o.products.includes("dynamic-workers"))).toBe(false);
  expect(data.options.find(o => o.id === "resumable-steps")).toMatchObject({ mapped_role_indexes: [], unmapped_role_indexes: [0] });
});

it.each([
  ["Two independent jobs", "workers at runtime,isolated shell execution"],
  ["Two independent jobs", "isolated shell execution,workers at runtime"],
  ["ビルドにはシェルを使い、別に Worker を動的に読み込みたい。", "isolated shell execution,dynamic worker loading"],
])("keeps a runtime-loaded Worker available for another job in %s (%s)", async (query, roles) => {
  const result = await check(roles, query, "--workers-plan", "paid");
  const runtime = { supported_by: ["dynamic-workers"] };
  const shell = { supported_by: ["sandbox"], candidates: expect.not.arrayContaining(["dynamic-workers"]) };
  expect(result).toMatchObject({ role_searches: roles.startsWith("isolated") ? [shell, runtime] : [runtime, shell] });
  expect(result.options[0]).toMatchObject({
    products: expect.arrayContaining(["dynamic-workers", "sandbox"]), mapped_role_indexes: [0, 1],
    unmapped: [], unmapped_role_indexes: [], fit: "not_assessed",
  });
  expect(result.options[0]).not.toHaveProperty("example_fact_ids");
});

it("keeps a shell constraint on the only execution job when another role just stores data", async () => {
  const result = await check("isolated execution,object storage", "Run a Linux build in a shell and keep its output.");
  expect(result.options.some(o => o.products.includes("dynamic-workers"))).toBe(false);
  expect(result).toMatchObject({ role_searches: [{ supported_by: ["sandbox"] }, { supported_by: ["r2"] }] });
});

it.each([
  ["background job queue,browser screenshots", "Run the job later", "queues-browser-run"],
  ["private object storage,image resizing", "Resize images from originals in the bucket", "r2-images-delivery"],
  ["Workers at runtime,durable multi-step workflow", "Run a different JavaScript workflow per customer", "dynamic-workflows"],
  ["run text embedding inference,vector similarity search", "Create an index of embeddings with Workers AI", "vectorize-workers-ai"],
  ["AI Gateway,run text embedding inference", "Route model requests through a gateway and use inference", "gateway-workers-ai"],
  ["object event notifications", "Notify us on object creation", "r2-queues"],
  ["streaming ingestion,Apache Iceberg REST catalog", "Ingest streaming events into an Iceberg table", "basin-ingest"],
  ["query Iceberg tables", "Query Iceberg with SQL", "basin-query"],
])("cites the integration for %s once and keeps it distinct from eligibility", async (roles, description, key) => {
  const data = await check(roles, description, "--workers-plan", "paid");
  const id = "SF-" + key + "-example";
  expect(data.options).toContainEqual(expect.objectContaining({ example_fact_ids: expect.arrayContaining([id]), fit: "not_assessed" }));
  const facts = data.facts.filter(f => f.id === id);
  expect(facts).toHaveLength(1);
  expect(facts[0]).toMatchObject({ freshness: "snapshot", quote_ref: expect.any(String), scope_ref: expect.any(String) });
});

it.each([
  "Run a different JavaScript workflow loaded at runtime per tenant and resume after approval.",
  "テナント別の JavaScript を実行時に読み込み、各ワークフローを承認後に再開する。",
  "Load code at runtime and resume after waiting for approval.",
  "Load the code at runtime then wait for approval.",
  "実行時にコードを読み込み、承認後に処理を再開する。",
])("distinguishes per-tenant durable code from a fixed automation for %s", async goal => {
  const result = await check("", goal, "--workers-plan", "free");
  expect(result.options[0]).toMatchObject({
    id: "dynamic-workflow", products: ["dynamic-workers", "workflows"], plan_changes: expect.arrayContaining(["dynamic-workers"]),
    example_fact_ids: ["SF-dynamic-workflows-example"], fit: "not_assessed",
  });
});

it.each([
  "Run a fixed Workflow after each order.",
  "Run JavaScript loaded at runtime. No workflows.",
  "Run a tenant workflow from a Linux shell.",
  "Use Dynamic Workers for a workflow that must run a Linux shell.",
  "Use dynamic workers for workflows on Linux from a shell.",
  "Load a CSV file at runtime in a JavaScript workflow.",
  "Load code at runtime and run a shell workflow.",
  "実行時に画像を読み込んでワークフローを再開する。",
  "The JavaScript Workflow loads a CSV file at runtime.",
])("avoids a runtime workflow when it would not help with %s", async goal => {
  const data = await check("", goal);
  expect(data.facts.some(f => f.id === "SF-dynamic-workflows-example")).toBe(false);
});

it("does not propose a runtime-loaded Worker through a generic pair when a shell is required", async () => {
  const result = await check("workers at runtime,durable workflows", "Run the loaded workflow inside a Linux shell.");
  expect(result.options.some(o => o.products.includes("dynamic-workers"))).toBe(false);
  expect(result.role_comparisons).not.toContainEqual(expect.objectContaining({
    supported_alternatives: expect.arrayContaining(["dynamic-workers"]),
  }));
});

it.each([
  "Do not load code at runtime. Run a fixed workflow.",
  "Do not load a worker at runtime. Run a fixed workflow.",
  "Never load JavaScript at runtime. Wait for approval and resume.",
  "Do not use Dynamic Workers. Run a fixed workflow.",
  "実行時にコードを読み込まない。承認後にワークフローを再開する。",
  "実行時にコードを読み込むことはしません。承認後にワークフローを再開する。",
  "実行時にコードを読み込む予定はありません。承認後にワークフローを再開する。",
  "ソースコードを実行時に読み込むことはない。ワークフローを再開する。",
  "コードを実行時に読み込みません。ワークフローを再開する。",
  "バーコードを実行時に読み込み、承認後に処理を再開する。",
  "QRコードを実行時に読み込み、ワークフローを再開する。",
  "認証コードを実行時に読み込み、ワークフローを再開する。",
])("keeps identifiers and declined runtime loading out of workflow suggestions for %s", async query => {
  const data = await check("", query);
  expect(data.inferred_capabilities).not.toContain("runtime-worker-loading");
  expect(data.options.some(o => o.products.includes("dynamic-workers"))).toBe(false);
  expect(data.options.some(o => o.products.includes("workflows"))).toBe(true);
  expect(data.facts.some(f => f.id === "SF-dynamic-workflows-example")).toBe(false);
});

it("keeps the runtime exclusion across an inconsistent role", async () => {
  const data = await check("workers at runtime,durable workflow", "Do not load code at runtime. Run a fixed workflow.");
  expect(data.options.some(o => o.products.includes("dynamic-workers"))).toBe(false);
  expect(data.facts.some(f => f.id === "SF-dynamic-workflows-example")).toBe(false);
});

it.each([
  "Load JavaScript at runtime for a separate job.",
  "Independently load code at runtime.",
  "別のジョブとして JavaScript を実行時に読み込む。",
  "ビルドにはシェルを使う。別のジョブとして Worker を実行時に読み込む。",
  "別の処理で実行時にWorkerを読み込みます。",
])("keeps a clearly independent execution job in the original request for %s", async goal => {
  const result = await check("isolated shell execution", goal, "--workers-plan", "paid");
  expect(result.options[0]).toMatchObject({
    products: expect.arrayContaining(["sandbox", "dynamic-workers"]), unmapped: [], mapped_role_indexes: [0], fit: "not_assessed",
  });
  expect(result).toMatchObject({ role_searches: [{ supported_by: ["sandbox"] }] });
});

it("does not lend independence from a separate storage job to execution", async () => {
  const data = await check("isolated shell execution", "Run JavaScript loaded at runtime. A separate job stores records.");
  expect(data.options.some(o => o.products.includes("dynamic-workers"))).toBe(false);
});

it.each([
  "Resize images before uploading them to the R2 bucket",
  "Store images in R2 and crop them before upload.",
  "Receive a photo and downscale it before storage.",
  "画像をリサイズしてからバケットに保存する",
])("preserves the storage direction for %s", async goal => {
  const result = await check("", goal, "--current", "r2");
  expect(result.options[0]).toMatchObject({ id: "image-ingest", products: ["r2", "images"], example_fact_ids: ["SF-r2-images-upload-example"] });
  expect(result.facts.some(f => f.id === "SF-r2-images-delivery-example")).toBe(false);
});

it("does not assume notifications merely because a job uses both storage and a queue", async () => {
  const data = await check("object storage,async messaging");
  expect(data.options.some(o => o.products.includes("queues") && o.products.includes("r2"))).toBe(true);
  expect(data.facts.some(f => f.id === "SF-r2-queues-example")).toBe(false);
});

it.each([
  "画像を R2 に保存し、配信時に変換する。",
  "写真を R2 に入れて、表示時にリサイズする。",
])("keeps an image operation across a Japanese clause without a new subject in %s", async goal => {
  const data = await check("", goal, "--current", "r2");
  expect(data.inferred_capabilities).toContain("image-transformation");
  expect(data.options[0]?.id).toBe("image-variants");
});

it.each(["画像を R2 に保存し、圧縮する。", "写真を保存し、リサイズする。", "画像を保存し、縮小したい。"])(
  "keeps the image subject without assuming a time for %s", async goal => {
    const data = await check("", goal, "--current", "r2");
    expect(data.inferred_capabilities).toContain("image-transformation");
    expect(data.options[0]).toMatchObject({ id: "image-processing", products: ["r2", "images"] });
    expect(data.facts.some(f => f.id.startsWith("SF-r2-images-"))).toBe(false);
  });

it.each([
  "画像を R2 に保存し、圧縮しないといけません。",
  "画像を R2 に保存し、圧縮しないといけない。",
  "画像を保存し、圧縮しないとならない。",
  "写真を縮小しないといけません。",
])("keeps an obligatory image operation in %s", async query => {
  const data = await check("image transformation", query, "--current", "r2");
  expect(data.options[0]).toMatchObject({ products: ["r2", "images"], mapped_role_indexes: [0] });
  expect(data).toMatchObject({ excluded_signals: [] });
});

it.each([
  "画像をR2に保存し、JSONを取得し、変換しない。画像は配信時にリサイズする。",
  "写真をR2に保存し、CSVを受信し、圧縮しない。画像は配信時に最適化する。",
  "Store photos in R2 and collect the records and do not transform them. Crop photos on demand.",
])("does not attribute a separate refusal to a distant photo in %s", async query => {
  const data = await check("", query, "--current", "r2");
  expect(data.options[0]?.id).toBe("image-variants");
});

it.each(["画像を R2 に保存し、圧縮しない。", "写真を保存し、リサイズは不要。", "画像を保存し、JSON を圧縮する。"])(
  "does not infer omitted image work from %s", async goal => {
    const data = await check("", goal, "--current", "r2");
    expect(data.inferred_capabilities).not.toContain("image-transformation");
    expect(data.options.some(o => o.products.includes("images"))).toBe(false);
  });

it.each([
  ["resize images before upload", "resize images on demand"],
  ["resize images on demand", "resize images before upload"],
  ["画像を配信時にリサイズ", "画像をリサイズしてから保存する"],
])("keeps separate image directions and their examples for %s followed by %s", async (first, second) => {
  const result = await check([first, second, "object storage"].join(","));
  const upload = /before upload|してから保存/.test(first) ? 0 : 1;
  expect(result.options[0]?.id).toBe("image-processing");
  expect(result.options[0]).not.toHaveProperty("example_fact_ids");
  expect(result.options.find(o => o.id === "image-ingest")).toMatchObject({
    example_fact_ids: ["SF-r2-images-upload-example"], mapped_role_indexes: [upload, 2], unmapped_role_indexes: [1 - upload],
  });
  expect(result.options.find(o => o.id === "image-variants")).toMatchObject({
    example_fact_ids: ["SF-r2-images-delivery-example"], mapped_role_indexes: [1 - upload, 2], unmapped_role_indexes: [upload],
  });
});

it("does not guess one direction when separate sentences in the goal require both", async () => {
  const result = await check("object storage,image transformation",
    "Resize images before upload. Resize other images on demand.", "--current", "r2");
  expect(result.options[0]?.id).toBe("image-processing");
  expect(result.options[0]).not.toHaveProperty("example_fact_ids");
  expect(result.options.map(o => o.id)).toEqual(expect.arrayContaining(["image-ingest", "image-variants"]));
});

it.each([
  "Resize images before upload and on delivery.",
  "Resize images on demand and before upload.",
  "Resize some original images before upload and other images on delivery.",
  "Resize some images on delivery and other images before storage.",
  "Resize images on demand and then upload them to R2.",
  "Resize images before upload and resize other images from stored originals.",
  "Resize images from stored originals, then resize other photos before upload.",
  "画像を保存前にリサイズし、別の保存済みの原本をリサイズして配信する。",
  "画像を保存前と配信時にリサイズする。",
  "画像を配信時とアップロード前に変換する。",
])("connects two times to one image operation in %s", async query => {
  const result = await check("object storage,image transformation", query, "--current", "r2");
  expect(result.options[0]?.id).toBe("image-processing");
  expect(result.options.map(o => o.id)).toEqual(expect.arrayContaining(["image-ingest", "image-variants"]));
});

it.each([
  ["Resize images on demand only. Do not transform images before upload.", "image-variants", "image-ingest"],
  ["Do not resize images before upload. Resize images on demand.", "image-variants", "image-ingest"],
  ["Do not downscale images before upload. Downscale images on demand.", "image-variants", "image-ingest"],
  ["Avoid downscaling photos on demand. Downscale photos before upload.", "image-ingest", "image-variants"],
  ["Do not compress images before upload. Compress images at delivery.", "image-variants", "image-ingest"],
  ["Compress images before saving them. Do not compress images at delivery.", "image-ingest", "image-variants"],
  ["No thumbnails before upload. Generate thumbnails on demand.", "image-variants", "image-ingest"],
  ["No image optimization before upload. Optimize photos on delivery.", "image-variants", "image-ingest"],
  ["Before upload, do not resize images. Resize images on demand.", "image-variants", "image-ingest"],
  ["On demand, do not downscale photos. Downscale photos before upload.", "image-ingest", "image-variants"],
  ["At delivery, avoid compressing images. Compress images before storage.", "image-ingest", "image-variants"],
  ["No need for image compression before upload. Compress photos at delivery.", "image-variants", "image-ingest"],
  ["No image transformations before upload. Resize images on delivery.", "image-variants", "image-ingest"],
  ["画像は保存してから配信時に変換し、保存前には画像を変換しない。", "image-variants", "image-ingest"],
  ["Resize images before storage. Do not resize images on demand.", "image-ingest", "image-variants"],
  ["保存前の画像変換は不要。画像を配信時にリサイズしたい。", "image-variants", "image-ingest"],
  ["配信時のリサイズは禁止。画像をリサイズしてから保存する。", "image-ingest", "image-variants"],
  ["Resize images on delivery, never transform images before upload.", "image-variants", "image-ingest"],
])("applies a directional exclusion without dropping the wanted flow for %s", async (query, wanted, excluded) => {
  const data = await check("object storage,image transformation", query);
  expect(data.options[0]?.id).toBe(wanted);
  expect(data.options.some(o => o.id === excluded)).toBe(false);
  expect(data.facts.filter(f => f.id.startsWith("SF-r2-images-"))).toHaveLength(1);
});

it.each([
  ["downscale images", "Downscale images"],
  ["compress photos", "Compress photos"],
  ["crop images", "Crop images"],
  ["generate thumbnails", "Generate thumbnails"],
  ["optimize images", "Optimize images"],
  ["resize images", "Resize images"],
])("uses the same image action for the exclusion and the requested timing of %s", async (blocked, wanted) => {
  await Promise.all([
    ["before upload", "on demand", "image-variants"],
    ["on demand", "before upload", "image-ingest"],
  ].map(async ([first, second, id]) => {
    const result = await check("", "Do not " + blocked + " " + first + ". " + wanted + " " + second + ".", "--current", "r2");
    expect(result.inferred_capabilities).toContain("image-transformation");
    expect(result.options[0]?.id).toBe(id);
    expect(result.facts.filter(f => f.id.startsWith("SF-r2-images-"))).toHaveLength(1);
  }));
});

it.each(["商品写真を正方形に切り抜きたい。", "画像を配信時に切り抜く。", "商品写真を切り抜いて小さく表示します。"])(
  "recognizes the requested crop in %s", async goal => {
    const data = await check("", goal, "--current", "images");
    expect(data.inferred_capabilities).toContain("image-transformation");
    expect(data.options[0]).toMatchObject({ products: ["images"], added: [] });
  });

it("a role cannot undo an explicit timing exclusion", async () => {
  const data = await check("object storage,resize images before upload", "Resize images on demand. Do not resize images before upload.");
  expect(data.options.some(o => o.id === "image-ingest")).toBe(false);
  expect(data.facts.some(f => f.id === "SF-r2-images-upload-example")).toBe(false);
  expect(data.options.find(o => o.id === "image-variants")).toMatchObject({ unmapped_role_indexes: [1] });
});

it.each([
  "Do not transform images. Store original images.",
  "No image optimization. Store original photos.",
  "No need for image compression. Store original photos.",
  "Do not optimize the original photos. Keep them in R2.",
  "Store photos in R2 and do not optimize them.",
  "Save images in R2 and never compress them.",
  "Store photos in R2 and do not transform them.",
  "Save a photo in the bucket and avoid downscaling it.",
  "画像の切り抜きは不要。原本を保存する。",
  "Do not resize images. Store the manifest.",
  "Store original photos without transforming them.",
  "No image transformations. Store originals.",
  "画像を変換しません。元画像を保存する。",
  "Do not resize images before upload. Do not resize images on delivery. Store the original.",
])("does not let short roles undo a prohibition on transforming images in %s", async query => {
  const data = await check("image transformation,object storage", query, "--current", "r2");
  expect(data.options.some(o => o.products.includes("images"))).toBe(false);
  expect(data.options.some(o => o.products.includes("r2"))).toBe(true);
  expect(data.facts.some(f => f.id.startsWith("SF-r2-images-"))).toBe(false);
});

it.each([
  "Store photos in R2 and do not optimize them.",
  "Save images in R2 and never compress them.",
  "Store photos in R2 and do not transform them.",
  "Store images in R2 but never crop them.",
  "Store thumbnails in R2 and avoid transforming them.",
  "Save a thumbnail in R2 and do not optimize it.",
])("does not turn a negated pronoun into a new image requirement for %s", async goal => {
  const data = await check("", goal, "--current", "r2");
  expect(data.inferred_capabilities).not.toContain("image-transformation");
  expect(data.options.some(o => o.products.includes("images"))).toBe(false);
});

it.each([
  "Store photos in R2 and do not optimize them before upload. Resize photos on demand.",
  "Store images and logs in R2. Do not compress the logs. Resize the images on demand.",
])("still permits a separate positive direction for %s", async query => {
  const data = await check("image transformation,object storage", query, "--current", "r2");
  expect(data.options[0]?.id).toBe("image-variants");
});

it.each([
  "Resize images before upload and keep stored originals in R2.",
  "Resize original images before upload.",
  "Resize images before upload, then sign a receipt from stored originals.",
  "Resize images and then save them to R2.",
  "Resize images, then upload the resized images to R2.",
  "Resize photos before storing them in R2.",
  "Before uploading, resize images.",
  "Before upload, resize images from stored originals.",
  "Before uploading, resize images from stored originals.",
  "Resize images from stored originals, then upload them to R2.",
  "Before storage, crop photos from originals.",
  "Resize images and then upload them to the bucket.",
  "Resize original images and save only the resized copy in R2.",
  "Resize images then store the resized images in the bucket.",
  "Resize images from originals before upload.",
  "画像をリサイズしてから保存する。保存済みの原本も維持する。",
  "画像をアップロード前にリサイズし、保存済みの原本を残す。",
  "保存済みの原本を残し、画像をリサイズしてから保存する。",
])("does not turn retention of an original into a second delivery job for %s", async query => {
  const result = await check("object storage,image transformation", query, "--current", "r2");
  expect(result.options[0]?.id).toBe("image-ingest");
  expect(result.facts.some(f => f.id === "SF-r2-images-delivery-example")).toBe(false);
});

it.each([
  "Resize images from stored originals.",
  "Store photos in R2 and optimize them on demand.",
  "Generate thumbnails from the originals.",
  "Resize images on demand and then upload the manifest.",
  "Resize images on demand and then save the manifest.",
  "Resize images on demand and then store the job receipt.",
  "Resize images on demand and then upload metadata.",
  "Resize images on demand and then store the manifest in R2.",
  "Resize images on demand and then upload an invoice.",
  "Resize images on demand before uploading a manifest to storage.",
  "Resize images from originals in the bucket.",
  "保存済みの原本をリサイズして配信する。",
])("retains the use of an original as the actual source in %s", async query => {
  const result = await check("object storage,image transformation", query, "--current", "r2");
  expect(result.options[0]?.id).toBe("image-variants");
  expect(result.facts.some(f => f.id === "SF-r2-images-upload-example")).toBe(false);
});

it.each([
  "Resize images before uploading the invoice.",
  "Resize images before saving the job receipt.",
  "Resize images then store the manifest.",
])("does not infer storage order from an unrelated object in %s", async query => {
  const data = await check("object storage,image transformation", query, "--current", "r2");
  expect(data.options[0]?.id).toBe("image-processing");
  expect(data.facts.some(f => f.id.startsWith("SF-r2-images-"))).toBe(false);
});

it.each([
  "Resize images and store them in R2. Do not resize images before upload.",
  "Resize images and store them in R2. Do not resize images on demand.",
])("keeps timing open without proposing the forbidden direction for %s", async goal => {
  const data = await check("", goal, "--current", "r2");
  expect(data.options[0]?.id).toBe("image-processing");
  expect(data.options[0]).not.toHaveProperty("example_fact_ids");
  expect(JSON.stringify(data.options[0])).not.toMatch(/during upload|before storage|on demand|on delivery/);
});

it.each([
  "Store original images and resize them at a time to be determined. Separately process other images.",
  "原本は保存します。画像をリサイズする時期は未定です。別の画像も処理します。",
])("does not assign another job's explicit timing to an undecided main request in %s", async query => {
  const data = await check("object storage,resize images before upload", query, "--current", "r2");
  expect(data.options[0]).toMatchObject({ id: "image-processing", unmapped_role_indexes: [1] });
  expect(data.options[0]).not.toHaveProperty("example_fact_ids");
  expect(data.options.find(o => o.id === "image-ingest")).toMatchObject({ example_fact_ids: ["SF-r2-images-upload-example"] });
  expect(data.facts.some(f => f.id === "SF-r2-images-delivery-example")).toBe(false);
});

it.each([
  ["画像をリサイズしてからバケットに保存する", "object storage,image transformation"],
  ["Two responsibilities", "object storage,resize images before uploading them"],
] as const)("keeps a generic role from reversing the chosen image flow for %s", async (goal, roles) => {
  const data = await check(roles, goal, "--current", "r2");
  expect(data.options.some(o => o.id === "image-ingest")).toBe(true);
  expect(data.options.some(o => o.id === "image-variants")).toBe(false);
  expect(data.facts.some(f => f.id === "SF-r2-images-delivery-example")).toBe(false);
});

it("does not manufacture a current option by inserting a missing dependency", async () => {
  const roles = "object event notifications,transactional email";
  const missing = await check(roles, "Two jobs", "--current", "r2,email-service");
  expect(missing.options.some(o => o.id === "existing-roles")).toBe(false);
  const existing = await check(roles, "Two jobs", "--current", "r2,email-service,queues");
  expect(existing.options.find(o => o.id === "existing-roles")).toMatchObject({
    products: expect.arrayContaining(["r2", "email-service", "queues"]), unmapped_role_indexes: [], added: [],
  });
});

it("keeps an existing static site in the design only when it needs to host the handler", async () => {
  const data = await check("serverless form handler,embedded bot check with token validation",
    "Handle signups on the existing site.", "--current", "pages");
  expect(data.options[0]).toMatchObject({
    products: ["pages", "turnstile"], added: ["turnstile"], mapped_role_indexes: [0, 1],
    example_fact_ids: ["SF-pages-turnstile-example"],
  });
  const separate = await check("form spam", "The form goes to our existing backend.", "--current", "pages");
  expect(separate.options[0]?.products).toEqual(["turnstile"]);
  const fresh = await check("serverless form handler,form spam", "Start a new site.");
  expect(fresh.options.some(o => o.products.includes("pages"))).toBe(false);
});
