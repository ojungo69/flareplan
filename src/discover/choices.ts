import type { RequirementInput } from "../core/schema/inputs.ts";
import { loadCatalog } from "./catalog.ts";
import { dependencies } from "./dependencies.ts";
import { requestedText } from "./lexicon.ts";
import { executionSignals, type goalQuery, withoutOptionalReader } from "./goal.ts";
import type { Direction } from "./image-flow.ts";

interface Design {
  id: string;
  products: string[];
  when: string;
  benefit: string;
  tradeoff: string;
  skip_when: string;
}
interface Need {
  /** The words that may add a job. */
  text: string;
  /** All the words of the request and its roles, which may say how a job has to be done. */
  request: string;
  noShell: boolean;
  shell: boolean;
  imageFlow: ReturnType<typeof goalQuery>["imageFlow"];
  suppliedVectors: boolean;
  omit: Set<string>;
  blocked: ReadonlySet<string>;
  writes: ReturnType<typeof goalQuery>["writes"];
  external: boolean;
  overlaps: boolean;
  has: (id: string) => boolean;
  current: string[];
  semantics?: RequirementInput["semantics"];
}

// An example can explain a connection without making either component depend on it for unrelated work.
export const designExamples = [
  { products: ["sandbox", "artifacts"], id: "SF-sandbox-artifacts-example" },
  { products: ["dynamic-workers", "workflows"], id: "SF-dynamic-workflows-example" },
  { products: ["queues", "browser-run"], id: "SF-queues-browser-run-example" },
  { products: ["basin-pipelines", "basin-catalog", "r2"], id: "SF-basin-ingest-example", design: "managed-tables" },
  { products: ["basin-catalog", "basin-sql", "r2"], id: "SF-basin-query-example" },
  { products: ["vectorize", "workers-ai"], id: "SF-vectorize-workers-ai-example", generatesEmbeddings: true },
  { products: ["ai-gateway", "workers-ai"], id: "SF-gateway-workers-ai-example" },
  { products: ["r2", "queues"], id: "SF-r2-queues-example", capability: "object-event-notifications" },
  { products: ["r2", "images"], id: "SF-r2-images-delivery-example", design: "image-variants" },
  { products: ["r2", "images"], id: "SF-r2-images-upload-example", design: "image-ingest" },
  { products: ["pages", "turnstile"], id: "SF-pages-turnstile-example", capability: "static-site-form-handler" },
  { products: ["web-search", "ai-gateway"], id: "SF-search-through-gateway", capability: "public-web-search" },
];

export function examplesFor(option: Design, required: Set<string>, suppliedVectors = false) {
  return designExamples.filter(e => !(suppliedVectors && e.generatesEmbeddings) &&
    (!e.design || e.design === option.id) && (!e.capability || required.has(e.capability)) &&
    e.products.every(id => option.products.includes(id))).map(e => e.id);
}

// Drafts describe architectural roles. The caller checks individual product facts and access separately.
function design(id: string, products: string[], when: string, benefit: string, tradeoff: string, skip_when: string): Design {
  return { id, products, when, benefit, tradeoff, skip_when };
}

// "Build a service that ..." asks for no build job. Among all the words of a request, look for builds that something runs.
const buildJob = /\b(?:run|running|execute|untrusted|isolated|shell|code|javascript|typescript|project|ci) builds?\b|\bbuild (?:jobs?|steps?|scripts?|commands?)\b|ビルド(?:を実行|ジョブ|環境)/;

function execution({ text, request, has, noShell, shell: required }: Need): Design[] {
  const shell = !noShell && (required || has("isolated-linux-commands") || /\bbuilds?\b|ビルド/.test(text) || buildJob.test(request));
  const { isolated } = executionSignals(text, has);
  const { script } = executionSignals(request, has);
  const git = has("git-compatible-repositories") || /\bgit\b|リポジトリ/.test(text);
  const out = [];
  if (!shell && has("runtime-worker-loading") && has("durable-multistep-execution")) {
    out.push(design("dynamic-workflow", ["dynamic-workers", "workflows"],
      "Different jobs load Workers-compatible logic at runtime and must resume after a wait or failure.",
      "Run a Workflow inside the loaded Worker and persist progress across steps.",
      "Check the loader library, bindings, step limits, replay behavior and versioning of in-flight code.",
      "A fixed workflow handles all jobs, no durable steps are needed or the job requires a shell."));
  }
  if (git && !shell && /git remote|git server|git hosting|gitホスティング/.test(text)) out.push(design("git-remote", ["artifacts"],
    "Each user or job needs a Git-compatible repository managed from the application.",
    "Keep versioned files in Artifacts and test the required Git client operations.",
    "Check write isolation, fork history, storage and operation limits before provisioning.",
    "The existing remote already fits or a required repository feature is missing."));
  if (isolated && shell && git) out.push(design("isolated-repository", ["sandbox", "artifacts"],
    "Each job changes a Git checkout and needs a shell.", "Run builds in Sandbox and keep versioned work across sessions in Artifacts.",
    "Check the SDK version, repository permissions, runtime limits, scheduling policy and cleanup.", "A hosted repository already meets the need, or each job is disposable."));
  if (script && !shell && (isolated || has("runtime-worker-loading"))) out.push(design("runtime-script", ["dynamic-workers"],
    "Generated code fits the Workers runtime.", "Load a per-task Worker and grant only required capabilities.",
    "Validate runtime APIs, subrequests and isolation boundaries.", "The task needs a shell, native binaries or a persistent filesystem."));
  if (isolated && (shell || (!script && !git))) out.push(design("isolated-session", ["sandbox"],
    "A job needs an isolated working directory and commands.", "Keep the repository external and isolate the working session.",
    "Check startup, egress, secrets and storage lifetime.", "Only short Worker-compatible functions run."));
  if (has("container-image-runtime") && !isolated) out.push(design("packaged-runtime", ["containers"],
    "A trusted application already ships a container image.", "Reuse the existing runtime and native dependencies.",
    "Maintain the image and budget for startup and running resources.", "The requirement is to isolate mutually untrusted user sessions."));
  return out;
}

function coordination({ text, request, has, current, semantics, external: retain, overlaps }: Need): Design[] {
  const win = has("single-winner") || has("atomic-conditional-write") || /double[ -]book|二重予約|重複予約|同じ枠/.test(text);
  const live = has("per-entity-serialization") || /websockets?|リアルタイム|live updates|同時編集/.test(text);
  const db = has("external-db-acceleration") || /\b(postgres(?:ql)?|mysql)\b/.test(text);
  const external = retain || semantics?.source_of_truth === "external" || !!semantics?.external_writers?.length;
  const out = [];
  if (external && win) out.push(design("existing-authority", [],
    "An external authority or another writer can still commit a change.", "Enforce the invariant in the transaction shared by every writer.",
    "Verify constraints, failure behavior and concurrency in that system.", "Every writer has moved to a single replacement authority."));
  if (db) out.push(design("external-database", ["hyperdrive"],
    "Workers access a supported external database and connection setup is material.", "Reuse connections while keeping the database authoritative.",
    "Measure latency and check session behavior and cache freshness.", "The missing guarantee is write correctness alone."));
  if (external || !(win || live)) return out;
  const entity = design("serialized-entity", ["durable-objects"],
    "One key can own the entire invariant or live session.", "Serialize state changes for that entity and keep connected clients close to it.",
    "Route every writer through that key and test hot entities and retries.", "A constraint spans multiple independent keys.");
  const sql = design("guarded-write", ["d1"],
    "The invariant fits a single database constraint or guarded statement.", "Keep one SQL authority and verify which write actually won.",
    "Prove the affected rows, retry handling and schema under concurrent requests.", "A fixed-slot uniqueness constraint cannot represent arbitrary overlaps.");
  const complex = overlaps || semantics?.slot_model === "arbitrary-overlap";
  if (live && !win && has("sql-relational") && /report|shared|joins?|集計|横断/.test(request)) out.push(design("live-and-report", ["durable-objects", "d1"],
    "Each room owns live updates and a separate database serves cross-room reports.",
    "Order changes within one Durable Object per room and project committed results to shared SQL tables in D1.",
    "Make the projection idempotent, handle missed updates and measure reporting lag.",
    "The report must commit atomically with the room or no cross-room queries are needed."));
  if (win && live && !complex) out.push(design("write-and-notify", ["d1", "durable-objects"],
    "SQL owns the booking and a room needs live fan-out.", "Commit once in D1 and distribute committed changes through a room object.",
    "Reconcile missed notifications. The two stores do not share a transaction.", "A guarded write alone satisfies the task."));
  if (live || complex || current.includes("durable-objects") || semantics?.source_of_truth === "durable-object") out.push(entity);
  if (win && !complex) out.push(sql);
  if (win && !out.includes(entity)) out.push(entity);
  return out;
}

function storage({ has, current, text }: Need): Design[] {
  const out = [];
  if (has("database-time-travel")) out.push(design("recover-database", ["d1"],
    "A whole production D1 database can be restored to a time within its retention window.",
    "Check Time Travel before adding a periodic backup job.",
    "Check the plan window, pause writes and account for valid writes made after the restore point.",
    "Individual rows must be recovered without rolling back other changes, or the required history exceeds the window."));
  if (has("signed-object-upload")) out.push(design("direct-upload", ["r2"],
    "A trusted backend can authenticate a caller and scope a short-lived PUT to one object.",
    "Upload directly to R2 with a presigned URL, keeping the file bytes off the application server.",
    "Configure browser CORS, constrain the key and headers, and account for URL reuse before expiry.",
    "The application must inspect all bytes before storage or enforce strict single use."));
  if (has("object-event-notifications")) out.push(design("object-arrival", ["r2", "queues"],
    "New or completed multipart uploads should initiate processing.",
    "Send R2 notifications for the intended object events and prefix to a queue instead of polling.",
    "Handle duplicate delivery with a stable idempotency key, retries and a monitored dead-letter queue.",
    "The producer can invoke the consumer directly and failures need no buffering."));
  if (has("object-lifecycle")) out.push(design("expire-objects", ["r2"],
    "Stored objects expire by age and the exact deletion time can vary.",
    "Configure a lifecycle policy on the existing bucket and constrain it to the intended prefix.",
    "Check retention obligations and test scope before any destructive change.",
    "Deletion must be immediate or the policy would also affect retained originals."));
  const cache = current.includes("kv") && !has("sql-relational") && (has("key-value") ||
    /reads? .{0,28}key|read.heavy|occasional|stale|eventual|読み取り|古い|反映/.test(text));
  if (cache && !has("single-winner") && !has("strong-consistency")) out.push(design("reuse-kv", ["kv"],
    "The values are read often and readers can tolerate older values.",
    "Keep the existing distributed key-value store if the freshness requirement permits.",
    "Verify staleness tolerance, hot-key writes, value size, usage and account limits.",
    "A write must be immediately visible globally or concurrent claims must have one winner."));
  return out;
}

function analytics({ text, request, has, writes }: Need): Design[] {
  if (!(has("streaming-ingestion") || has("iceberg-analytics") || /iceberg|parquet|data lake|データレイク/.test(text))) return [];
  const out = [];
  const ingest = has("streaming-ingestion") || /\bingest(?:ing)?\b|streaming (?:data|events?|records?) (?:in)?to\b|取り込(?:みたい|む|んで)/.test(text);
  const catalog = has("iceberg-catalog") || has("iceberg-analytics") || /iceberg/.test(request);
  if (ingest && (writes.size ? writes.has("iceberg-write") : catalog)) out.push(design("managed-tables", ["basin-pipelines", "r2", "basin-catalog"],
    "Streaming events should become open tables readable by an external engine.",
    "Use Basin Pipelines to transform records and write Iceberg tables in R2 through Basin Catalog.",
    "Check the writer, delivery lag, schema evolution, storage and catalog access from the intended reader.",
    "Plain files without table metadata are enough, or the existing ingestion path already manages these tables."));
  if (ingest && (writes.size ? writes.has("parquet-write") : !catalog)) out.push(design("analytical-storage", ["basin-pipelines", "r2"],
    "Events should land in open analytical files.", "Transform and batch events into R2 with Basin Pipelines.",
    "Model delivery latency, file sizes, schema changes and storage charges.", "Interactive per-event processing is the only goal."));
  if (catalog && (has("iceberg-analytics") || withoutOptionalReader(text) !== text)) out.push(design("query-tables", ["basin-catalog", "basin-sql", "r2"],
    "The data is or will be in compatible Iceberg tables on R2.", "Manage table metadata in Basin Catalog and query it with Basin SQL.",
    "Validate the writer, schema, query cost and freshness.", "An existing reader handles every query or the workload needs transactional writes."));
  return out;
}

function processing(need: Need): Design[] {
  const { text, has, semantics } = need;
  const steps = has("durable-multistep-execution") || /multi[- ]step|wait for approval|複数ステップ|承認待ち|承認を待/.test(text);
  const buffer = has("async-messaging") || (/webhooks?|ウェブフック/.test(text) && /retr(?:y|ies)|idempoten|再試行|リトライ/.test(text)) || has("dead-letter") || /backpressure|burst|backlog|バースト|バックログ|流量制御/.test(text);
  const replay = has("durable-event-replay") || /replay|re-read|再生可能|再読|再処理|リプレイ/.test(text) && /events?|log|stream|consumers?|イベント|ログ|ストリーム|消費者/.test(text);
  const out = [];
  if (replay) out.push(design("event-history", ["k2"],
    "Independent readers need retained events and replay.", "Test a durable log with separate consumer positions.",
    "Check beta access, subscription offsets and retention. Handle duplicates and leave time to catch up before records expire.", "Only one successful delivery per job is needed or previews are forbidden."));
  out.push(...analytics(need));
  if (steps && buffer) out.push(design("admit-and-resume", ["queues", "workflows"],
    "Bursty arrivals start independent, long-running processes.", "Buffer ingress with Queues and resume each process in Workflows.",
    "Deduplicate workflow starts and handle poison messages and replayed steps.", "The producer can start each workflow directly at the expected peak."));
  if (steps) out.push(design("resumable-steps", ["workflows"],
    "Steps must survive retries or long waits.", "Start a workflow directly and checkpoint progress.",
    "Make external effects idempotent and check duration and state limits.", "One independent short job is sufficient."));
  if (buffer && !steps && !replay && !has("visitor-admission") && !has("object-event-notifications")) out.push(design("buffer-jobs", ["queues"],
    "Independent tasks can drain asynchronously.", "Move work off the request path and retry failures.",
    semantics?.no_message_loss ? "Require a monitored dead-letter path and a tested recovery procedure." : "Allow for repeated delivery, idempotency and eventual exhaustion of retries.",
    "The requirement is replay by multiple independent consumers."));
  return out;
}

function retrieval({ has, text, suppliedVectors, blocked }: Need): Design[] {
  const managed = !blocked.has("managed-retrieval") &&
    (has("managed-retrieval") || /\brag\b|semantic search|意味検索|セマンティック検索|社内文書/.test(text));
  const custom = has("vector-similarity-search") || (!has("ai-inference") && /custom embedding|own embedding|独自の埋め込み|ベクトル/.test(text));
  const out = [];
  if (has("public-web-search") || has("web-search-routing")) out.push(design("public-web-results", ["web-search", "ai-gateway"],
    "The application needs current results from a public web search provider.",
    "Route a search through AI Gateway and return source links to the caller.",
    "Check the beta scope, provider terms, query privacy, result quality and billing arrangement.",
    "Only a private collection or the project's own website should be searched."));
  if (has("search-for-agents")) out.push(design("discoverable-search", ["ai-search"],
    "External agents need a discoverable entry point for a public website.",
    "Evaluate Search for Agents on the zone before building and maintaining a custom endpoint.",
    "Check the feature's beta status, indexed scope, domain ownership, ingestion volume and query costs.",
    "The content is private, the site cannot expose an index or experimental features are prohibited."));
  if (managed && !has("search-for-agents")) out.push(design("managed-index", ["ai-search"],
    "A supported source can be indexed with managed retrieval.", "Compare managed ingestion and retrieval with a custom vector pipeline.",
    "Check permissions, refresh lag, crawl volume and ingestion charges.", "A required index or embedding strategy is unsupported."));
  if ((managed || custom) && !suppliedVectors) out.push(design("custom-index", ["vectorize", "workers-ai"],
    "Embedding, filtering or chunking needs explicit control.", "Use Workers AI to embed and Vectorize for similarity queries.",
    "Own synchronization, deletion, access checks, model changes and reindexing.", "Managed retrieval fits or vectors are already supplied."));
  if (has("agent-memory")) out.push(design("session-memory", ["agent-memory"],
    "Personalized memory must persist across sessions.", "Test retrieval of relevant prior context separately from document search.",
    "Check preview eligibility, tenant separation, retention and erasure.", "Only static document search is required or preview access is unavailable."));
  if (has("model-gateway") || /\b(llm|inference|models?|ai gateway)\b|推論|生成ai|モデル/.test(text) && /rate limit|fallback|routing|observability|cost|レート制限|切り替|監視|コスト/.test(text)) {
    out.push(design("model-controls", ["ai-gateway"],
      "Model requests need shared visibility, limits or fallback.", "Add a policy and observability layer to the existing inference provider.",
      "Review logging of sensitive prompts, cache policy and provider charges.", "A single provider already meets the policy requirements."));
  }
  return out;
}

function imageDesign(flow?: Direction): Design {
  if (!flow) return design("image-processing", ["r2", "images"],
    "The workload needs both object storage and image processing.",
    "Store files in R2 and apply the required image operations at a permitted point in the application.",
    "Confirm the timing and whether originals must be retained before choosing the integration.",
    "An existing processing step already produces the required variants.");
  if (flow === "upload") return design("image-ingest", ["r2", "images"],
    "The upload handler should transform an incoming image before storing the result in R2.",
    "Process the input with the Images binding and write the result once.",
    "Check input sizes, failures, storage keys and whether to preserve an original for future edits.",
    "Delivery requires variable transformations from the original or existing processing already prepares the image.");
  return design("image-variants", ["r2", "images"],
    "Originals stay in R2 and sizes or formats vary by request.", "Transform on delivery with Images and keep one stored original.",
    "Restrict transformation parameters and check transformation and storage quotas.", "A fixed pre-generated set is cheaper or no variants are needed.");
}

function delivery({ has, text, current, imageFlow }: Need): Design[] {
  const image = has("image-transformation") || /resize|thumbnail|リサイズ|サムネイル/.test(text);
  const storage = has("object-storage") || /store original (?:images|files)|image storage|画像を.{0,8}保存したい/.test(text);
  const out = [];
  if (image && (storage || current.includes("r2"))) {
    if (imageFlow.undecided || imageFlow.directions.length !== 1) out.push(imageDesign());
    for (const step of imageFlow.directions) out.push(imageDesign(step));
  }
  const specific = ["object-lifecycle", "video-streaming", "object-event-notifications", "signed-object-upload", "signed-object-download"].some(has);
  if (storage && !image && !specific) out.push(design("store-originals", ["r2"],
    "The workload stores and retrieves objects.", "Keep original files without a separate processing service.",
    "Check operation volume, consistency scope, retention and access policy.", "The hard requirement is transcoding or adaptive playback."));
  if (has("video-streaming")) out.push(design("playback", ["stream"],
    "Delivery requires managed video processing and playback.", "Evaluate Stream for ingest and delivery together.",
    "Check live and stored minutes, access control and encoding constraints.", "Only archival storage is required."));
  if (has("signed-object-download")) out.push(design("direct-download", ["r2"],
    "An application can authorize each download and sign a GET for one private object.",
    "Give the caller temporary access without proxying the file through the application.",
    "Limit the expiry window. Anyone who obtains the URL can reuse it until expiry.",
    "The link must work on a custom domain, be bound to one user or support only one use."));
  return out;
}

function visitors({ has, text, request }: Need): Design[] {
  const out = [];
  const bot = has("form-bot-check") || /form spam|フォームスパム/.test(text);
  if (bot && has("static-site-form-handler")) out.push(design("pages-form-check", ["pages", "turnstile"],
    "An existing Pages project should handle form submissions in the same deployment.",
    "Use the Turnstile Pages plugin to verify submissions at a Pages Functions route.",
    "Check the route, token handling, runtime compatibility and failure behavior.",
    "The existing backend already handles submissions or a separate service must receive them."));
  const surge = has("visitor-admission") || /waiting room|virtual queue|admission control|待合室|入場制限|順番待ち/.test(text);
  if (bot && /rate limit|brute force|レート制限|連打/.test(request)) out.push(design("form-abuse", ["turnstile", "waf"],
    "A public form needs a human challenge and independent request limits.", "Validate Turnstile server-side and constrain repeated requests at the edge.",
    "Check zone entitlements, false positives and bypass paths.", "The existing server limits already cover the abuse pattern."));
  if (surge) out.push(design("visitor-admission", ["waiting-room"],
    "Visitors must wait before reaching a constrained origin.", "Test paced admission independently of application job queues.",
    "Verify zone entitlement, session behavior and thresholds.", "Only asynchronous background processing needs backpressure."));
  if (has("feature-rollout") || /feature flags?|percentage rollout|progressive rollout|段階的.{0,4}公開|機能フラグ|機能を有効化|フィーチャーフラグ/.test(text)) out.push(design("feature-exposure", ["flagship"],
    "A cohort needs independent feature exposure.", "Evaluate flags and percentage targeting without a redeploy.",
    "Verify rollout stability, client defaults, access and lifecycle stage.", "Deploying different Worker versions is the only goal."));
  return out;
}

function connectivity({ has }: Need): Design[] {
  const out = [];
  if (has("custom-tcp-proxy")) out.push(design("custom-tcp-origin", ["spectrum"],
    "An existing IP or DNS origin must serve a custom TCP protocol to public clients.",
    "Evaluate a managed transport proxy while preserving the application's protocol.",
    "Verify the origin type, protocol and both Enterprise and Spectrum access.",
    "The service uses HTTP, needs a Worker origin or lacks the required subscription."));
  if (has("public-http-tunnel")) {
    const identity = has("identity-aware-access");
    const products = identity ? ["tunnel", "cloudflare-one/access-controls/policies"] : ["tunnel"];
    out.push(design(identity ? "restricted-hostname" : "published-hostname", products,
      "A local HTTP application needs a published hostname and can run an outbound connector.",
      identity ? "Compare a published application route with a separate identity policy." : "Keep the application at the origin and use a public hostname route.",
      "Confirm the permitted audience, hostname, origin protocol and availability of the connector.",
      "The connector cannot be operated or the service should remain private without public routing."));
  }
  return out;
}

function edge({ has }: Need): Design[] {
  const out = [];
  if (has("browser-automation")) out.push(design("browser-control", ["browser-run"],
    "An authorized browser session needs several scripted interactions.",
    "Control a remote browser through a supported automation interface.",
    "Check the client version, session lifetime, limits and browser time.",
    "One stateless export or an existing browser test runner is sufficient."));
  if (has("origin-failover")) out.push(design("healthy-origins", ["load-balancing"],
    "Two or more origins can serve the same traffic and a health check can distinguish failure.",
    "Use monitored pools for failover and keep the application independent of manual DNS edits.",
    "Check subscription, probe locations, status and body criteria, thresholds and session state.",
    "The fallback origin cannot serve the workload, or the budget excludes the add-on."));
  if (has("identity-aware-access")) out.push(design("application-access", ["cloudflare-one/access-controls/policies"],
    "An existing identity provider controls membership for a protected application.",
    "Use an Access application and group-based policies before requests reach the app.",
    "Check identity integration, session lifetime and direct-origin bypasses.",
    "The origin remains reachable without the required identity check."));
  if (has("preview-deployments")) out.push(design("branch-preview", ["pages"],
    "A Git-connected Pages site needs review links without changing production.",
    "Use branch or pull request previews on the existing site.",
    "Check preview access, secrets, build quotas and branch rules.",
    "The current deployment method does not support the required preview workflow."));
  if (has("form-bot-check")) out.push(design("verify-form", ["turnstile"],
    "A web form needs a bot challenge with server-side enforcement.",
    "Verify the widget token before processing each submission on the existing backend.",
    "Plan for failures, replay and token expiry. Check allowed hostnames.",
    "The sender is an unattended service or the backend cannot validate the result."));
  return out;
}

export function designs(terms: ReturnType<typeof goalQuery>, current: string[], req?: RequirementInput) {
  const capabilities = new Set([...terms.capabilities, ...req?.capabilities ?? []]).difference(terms.blocked);
  const need = {
    text: requestedText(terms.wording).t, request: requestedText(terms.phrase + ". " + terms.wording).t, noShell: terms.excluded.includes("shell"), current, imageFlow: terms.imageFlow, suppliedVectors: terms.suppliedVectors, shell: terms.shell,
    omit: terms.omit, blocked: terms.blocked, writes: terms.writes, semantics: req?.semantics,
    external: terms.external, overlaps: terms.overlaps, has: (cap: string) => capabilities.has(cap),
  };
  const candidates = [coordination, execution, storage, processing, retrieval, delivery, visitors, connectivity, edge].flatMap(select => select(need))
    .filter(option => !option.products.some(slug => terms.omit.has(slug)));
  // Preserve a single-service alternative when a capability is mapped but no composition rule fires.
  for (const p of loadCatalog().products) {
    if (candidates.length || terms.omit.has(p.id)) continue;
    const needed = dependencies(capabilities).filter(d => p.capabilities.some(c => c.capability === d.feature)).map(d => d.product);
    if (needed.some(id => terms.omit.has(id))) continue;
    if (!p.capabilities.some(c => capabilities.has(c.capability))) continue;
    // Without a catalog the ingestion service cannot write the Iceberg tables the request names.
    if (p.id === "basin-pipelines" && (need.writes.has("iceberg-write") || /iceberg/.test(need.request))) continue;
    candidates.push(design("single-service", [p.id, ...needed], "The documented conditions for the requested capability apply.",
      needed.length ? "Evaluate the service together with the products it cannot run without." : "Evaluate the service alone before adding dependencies.",
      "Check the cited conditions and the project's limits.", "A hard requirement remains uncovered."));
  }
  return candidates.slice(0, 6);
}
