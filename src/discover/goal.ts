import { localQuery } from "./product-search.ts";
import { guessCapabilities } from "./lexicon.ts";
import { imageFlow, imageLimits, maskImageExclusions } from "./image-flow.ts";

// Mask only explicit exclusions, leaving goals such as "never lose messages" and "prevent duplicate writes" intact.
const createVector = "(?:generat|comput|creat)(?:e|ing) (?:new )?";
const code = "(?:javascript|typescript|js|script|code|workflow|worker)";
const runtime = `(?:${code} loaded|load (?:the |a )?${code}) at runtime`;
const loadedAtRuntime = new RegExp(String.raw`\b${runtime}\b`);
// A Japanese identifier can end in コード. Require a boundary, a particle or an explicit source-code term.
const program = String.raw`(?:javascript|typescript|スクリプト|ソースコード|(?:^|(?<=[\s。、にのをがでは]))コード)`;
const runtimeJa = `(?:${program} ?を実行時に|実行時に ?${program} ?を)読み込`;
const loadedProgram = new RegExp(runtimeJa);
const declineNoun = "む(?:こと|予定|計画|つもり|方針|必要)[はがも]?(?:しない|しません|ない|ありません|ございません)";
const declinedRuntime = new RegExp(runtimeJa + "(?:まない(?!といけ)|まず|みません|" + declineNoun + ")", "g");
const signals = [
  ["runtime-worker-loading", runtime + "|dynamic workers?|dynamic worker loading", "動的な ?worker|コードの実行時読み込み"],
  ["queue", "queues?|queuing", "キュー|非同期キュー"],
  ["shell", "shells?|terminals?|native binaries|file ?systems?", "シェル|ターミナル|ネイティブバイナリ"],
  ["video-streaming", "video streaming|streaming video|video playback|transcoding|transcode", "動画配信|動画の配信|トランスコード"],
  ["image-transformation", "(?:image )?(?:resiz(?:e|ing)|crop(?:ping)?|downscal(?:e|ing))|image transformations?|(?:generating )?thumbnails?", "リサイズ|サムネイル|画像変換|トリミング|縮小"],
  ["document-embedding-generation", createVector + "document embeddings?", "(?:文書|ドキュメント)(?:側)?の埋め込み(?:の生成|を生成)"],
  ["query-embedding-generation", createVector + "query embeddings?", "(?:クエリ|検索文)(?:側)?の埋め込み(?:の生成|を生成)"],
  ["embedding-generation", createVector + "(?:text )?embeddings?|(?:text )?embedding (?:model )?inference", "埋め込み(?:の生成|を生成)|ベクトルの生成"],
  ["pages-handler", "form handler on pages|pages functions form handler|handle form submissions on pages", "pages ?(?:functions ?)?でフォームを処理(?:する)?"],
  ["git", "git(?: repositories)?", "リポジトリ|git"],
  ["workflow", "workflows?", "ワークフロー"],
  ["preview-deployments", "(?:branch|pull request|pr) previews?|preview (?:deployments?|urls?|links?|sites?)", "(?:ブランチ)?プレビュー(?:用の?url|url|リンク)?"],
] as const;
const en = new RegExp(String.raw`\b(?:${signals.map(([, english]) => "(" + english + ")").join("|")})\b`, "g");
const ja = new RegExp("(?:" + signals.map(([, , japanese]) => "(" + japanese + ")").join("|") +
  ")(?:は|が|を|も)?(?:不要|禁止|不可|いらない|要らない|必要(?:ない|ありません|なし)|使わない|なしで)", "g");

function negated(before: string) {
  const prefix = before.replace(/(?: (?:(?:need|want)(?: to)?|require|use|using|add|adding|any|a|new|another)){1,4} $/, " ");
  return /\b(?:no|never|without|avoid|not|don't|doesn't|cannot|can't) $/.test(prefix);
}

function exclude(text: string) {
  const excluded = new Set<string>();
  text = maskImageExclusions(text, excluded).replace(declinedRuntime, () => {
    excluded.add("runtime-worker-loading");
    return " ";
  });
  let end = -1;
  const english = text.replace(en, (word: string, ...args: (string | undefined | number)[]) => {
    const offset = args[signals.length] as number;
    const before = text.slice(Math.max(0, offset - 60), offset);
    const joined = end >= 0 && /^ *(?:,|and|or|nor) *$/.test(text.slice(end, offset));
    const trailing = /^ (?:is|are) (?:not (?:needed|required|allowed)|unnecessary)/.test(text.slice(offset + word.length));
    if (!trailing && !joined && !negated(before)) return word;
    end = offset + word.length;
    excluded.add(signals[args.findIndex(arg => typeof arg === "string")]![0]);
    return " ";
  });
  const goal = english.replace(ja, (_word: string, ...groups: (string | undefined)[]) => {
    excluded.add(signals[groups.findIndex(Boolean)]![0]);
    return " ";
  });
  return { goal, excluded: [...excluded] };
}

function storageRoles(caps: Set<string>, text: string) {
  if (/\bgit (?:remote|server|hosting|history)|gitリポジトリ/.test(text)) caps.add("git-compatible-repositories");
  if (/\bsqlite\b|\bsql joins?\b|リレーショナル/.test(text)) caps.add("sql-relational");
  if (/\bs3 (?:put|get|api)|object store|オブジェクトストレージ|バケット/.test(text)) caps.add("object-storage");
  const recovery = text.split(/[.!?。！？]/).some(sentence =>
    /\bd1\b|database|データベース/.test(sentence) && /restore|recover|undo|roll(?:ing)? .{0,32}back|復旧|巻き戻|復元/.test(sentence));
  if (recovery) caps.add("database-time-travel");
  const upload = /uploads?|アップロード|直接送信/.test(text);
  const storage = /\br2\b|bucket|storage|objects?|バケット|オブジェクト|ストレージ/.test(text);
  if (upload && storage && /direct|straight|bypass|browser|ブラウザ|直接/.test(text) &&
    /temporar|expir|permission|sign|single object|one object|期限|署名|権限/.test(text)) caps.add("signed-object-upload");
  const created = /object[ -]creat|file arrival|オブジェクト作成/.test(text);
  if (created || (upload && storage && /upon|trigger|notify|polling|on creation|when .{0,35}upload|完了|巡回|通知|トリガー/.test(text))) {
    caps.add("object-event-notifications");
    caps.add("async-messaging");
  }
  if (storage && /expir(?:ation|e after)|aged? based|auto.{0,10}delet|自動削除|ライフサイクル/.test(text) &&
    !caps.has("signed-object-upload")) caps.add("object-lifecycle");
}

function eventRoles(caps: Set<string>, text: string) {
  if (/\basync messaging\b/.test(text)) caps.add("async-messaging");
  const wait = /approval|approve|承認/.test(text) && /resume|pause|wait|待|再開/.test(text);
  if (wait) caps.add("durable-multistep-execution");
  if (/websockets?|同時編集/.test(text) && /coordinat|serializ|order|room|同じ部屋|順序/.test(text)) caps.add("per-entity-serialization");
  const events = /\bevents?\b|messages?|consumers?|イベント|メッセージ/.test(text);
  const history = /retained|replay|catch up|from the beginning|履歴|最初から|読み直|遡って/.test(text);
  const readers = /readers?|consumers?|subscri|own pace|チーム|購読|複数の読み手|別のペース/.test(text);
  if (events && history && readers) caps.add("durable-event-replay");
  const line = /visitors?|来客|訪問者/.test(text) && /place in line|estimated wait|admission|待ち時間|入場/.test(text);
  if (line || /virtual queue|queue visitors|waiting (?:room|page)|順番待ち|待合室|待機ページ/.test(text)) caps.add("visitor-admission");
  if (caps.has("visitor-admission") && !/jobs?|messages?|background|メッセージ|非同期処理/.test(text)) caps.delete("async-messaging");
  const rejectedPolling = /(?:avoid|stop|no|without) (?:regular )?polling|定期(?:的な)?巡回.{0,6}(?:不要|やめ|避け|なし)/.test(text);
  if ((rejectedPolling || caps.has("visitor-admission") || caps.has("object-lifecycle")) && !/cron|scheduled (?:worker|job)|ジョブ|定期実行/.test(text)) {
    caps.delete("scheduled-execution");
  }
}

function deliveryRoles(caps: Set<string>, text: string) {
  if (/video|動画/.test(text) && /playback|bitrate|transcod|字幕|画質|再生/.test(text)) caps.add("video-streaming");
  if (/images?|photos?|jpeg|画像|写真/.test(text) && /resiz|\bcrop(?:s|ped|ping)?\b|downscal|webp|watermark|画像変換|透かし|縮小|トリミング|リサイズ/.test(text)) {
    caps.add("image-transformation");
  }
  if (/forms?|フォーム/.test(text) && /spam|bots?|captcha|自動投稿|ボット/.test(text)) caps.add("form-bot-check");
  if (/embedded bot (?:check|detection|protection)/.test(text) && /token (?:verification|validation)/.test(text)) caps.add("form-bot-check");
  if (/ウィジェット|widget/.test(text) && !/vector|ベクトル|類似検索|embedding model/.test(text)) caps.delete("vector-similarity-search");
  const previewLink = text.split(/[.!?。！？]/).some(sentence =>
    /preview (?:url|link|site|build|deploy)|プレビュー/.test(sentence) &&
    /pull request|branch|ブランチ|プルリクエスト/.test(sentence));
  if (previewLink) caps.add("preview-deployments");
}

function separateSchedule(text: string) {
  const rest = text.replace(/定期(?:的[なに])? ?(?:https? ?)?(?:監視|ヘルスチェック|死活確認)/g, " ")
    .replace(/scheduled (?:https? )?health checks?|periodically (?:check|monitor)/g, " ");
  return /\bdaily job\b|毎日の定期処理/.test(rest) || guessCapabilities(rest).some(c => c.capability === "scheduled-execution");
}

function accessRoles(caps: Set<string>, text: string) {
  const origin = /origins?|オリジン/.test(text);
  if (origin && /failover|fail over|health (?:probe|check)|ヘルスチェック|障害時/.test(text)) caps.add("origin-failover");
  const monitor = /health (?:probe|check)|monitor|監視|ヘルスチェック|死活確認/.test(text);
  const switchHosts = /fail[ -]?(?:over|back)|フェ[イー]ルオーバー|予備.{0,12}切り替/.test(text);
  if (/\bhttps?\b/.test(text) && monitor && switchHosts) {
    caps.add("origin-failover");
    if (caps.has("scheduled-execution") && !separateSchedule(text)) caps.delete("scheduled-execution");
  }
  const provider = /\bokta\b|identity provider|\bsso\b|認証プロバイダー/.test(text);
  if (provider && /group|sign.in|private app|サインイン|グループ|社内/.test(text)) caps.add("identity-aware-access");
}

function searchRoles(caps: Set<string>, text: string) {
  if (/\b(?:ai|language) model routing\b|\broute (?:language )?model requests\b|(?:言語|ai\s*)モデル.{0,20}(?:ルーティング|振り分け)/.test(text)) {
    caps.add("model-gateway");
  }
  if (!/agents?|エージェント/.test(text) || !/search|検索/.test(text)) return;
  if (/discover|well-known|自動発見|自動検出/.test(text)) caps.add("search-for-agents");
}

function suppliedEmbeddings(text: string) {
  const scope = text.replaceAll(/\b(?:query and document|document and query) /g, "");
  return /\b(?:existing|pre-?computed) (?:(?:text|query|document) )?(?:embeddings?|vectors?)\b/.test(scope) ||
    /(?:計算済み|既存)の?(?:埋め込み|ベクトル)|(?:埋め込み|ベクトル)[はが]?計算済み/.test(text);
}

const vectorRequests = [
  ["document-embedding-generation", new RegExp(String.raw`${createVector}document embeddings?\b`), /(?:文書|ドキュメント)の埋め込みを(?:生成|作成)/],
  ["query-embedding-generation", new RegExp(String.raw`${createVector}query embeddings?\b`), /(?:クエリ|検索文)の埋め込みを(?:生成|作成)/],
  ["embedding-generation", /\bembeddings? (?:model )?inference\b|\b(?:generate|compute|run|create) (?:new )?(?:text )?embeddings?\b/,
    /(?:推論|モデル).{0,18}(?:ベクトルに変換|埋め込みを(?:生成|作成))/],
] as const;

/** An index can reuse document vectors while a new query still requires inference. */
function embeddingPolicy(parts: ReturnType<typeof exclude>[]) {
  const blocked = new Set(parts.flatMap(p => p.excluded));
  const requests = (text: string) => vectorRequests.filter(([, en, ja]) => en.test(text) || ja.test(text));
  const supplied = parts.some(p => suppliedEmbeddings(p.goal)) || vectorRequests.some(([key]) => blocked.has(key));
  const generic = "embedding-generation";
  const neither = blocked.has(generic) ||
    (blocked.has("query-embedding-generation") && blocked.has("document-embedding-generation"));
  // A generic role cannot reintroduce processing already done elsewhere. A request for one side can.
  const permitted = (text: string) => requests(text).filter(([key]) => !blocked.has(key));
  const specific = parts.some(p => permitted(p.goal).some(([key]) => key !== generic));
  const genericAllowed = !supplied || specific || permitted(parts[0]!.goal).length > 0;
  const allowed = (text: string) => !neither && permitted(text).some(([key]) => key !== generic || genericAllowed);
  const suppliedVectors = supplied && !parts.some(p => allowed(p.goal));
  function refine(caps: Set<string>, text: string) {
    if (!requests(text).length && !suppliedEmbeddings(text)) return;
    if (allowed(text)) caps.add("ai-inference");
    else if (text.includes("generate text embedding")) {
      // The general "generate text" term overlaps the declined operation. Preserve unrelated tasks.
      const rest = text.replaceAll(/\bgenerate text embeddings?\b/g, " ");
      if (!guessCapabilities(rest).some(c => c.capability === "ai-inference")) caps.delete("ai-inference");
    }
    if (!/similarity|search|nearest|\bindex|retrieval|索引|類似|検索|インデックス/.test(text)) caps.delete("vector-similarity-search");
  }
  return { suppliedVectors, refine, declined: (text: string) => requests(text).length > 0 && !allowed(text) };
}

function shellCommand(text: string) {
  return /\b(?:shells?|terminals?|command line|file ?systems?|binaries|linux)\b/.test(text) ||
    /シェル|ターミナル|ネイティブバイナリ|ファイルシステム/.test(text);
}

export function executionSignals(text: string, has: (id: string) => boolean) {
  const script = has("runtime-worker-loading") || /\b(js|javascript|typescript|isolates?)\b|スクリプト/.test(text);
  const isolated = has("isolated-code-execution") || (script && /tenant|generated|ephemeral|ユーザー提供|生成/.test(text)) || /untrusted|\bisolat(?:e|ed|ion)\b|sandbox|coding agent|信頼できない|隔離|サンドボックス|コーディングエージェント/.test(text);
  return { script, isolated };
}

function executionRoles(caps: Set<string>, text: string, shell: boolean) {
  const { script, isolated } = executionSignals(text, id => caps.has(id));
  if (loadedAtRuntime.test(text) || loadedProgram.test(text)) caps.add("runtime-worker-loading");
  if (shellCommand(text) && caps.has("durable-multistep-execution")) caps.add("isolated-linux-commands");
  if (caps.has("isolated-linux-commands") || (isolated && (script || shell))) caps.add("isolated-code-execution");
  if (shell && caps.has("isolated-code-execution")) caps.add("isolated-linux-commands");
}

// An overloaded word alone is not evidence that a second storage or delivery layer is needed.
function specificRoles(capabilities: Set<string>, text: string, requireShell: boolean) {
  if (/\bdaily job\b|毎日の定期処理/.test(text)) capabilities.add("scheduled-execution");
  executionRoles(capabilities, text, requireShell);
  storageRoles(capabilities, text);
  eventRoles(capabilities, text);
  searchRoles(capabilities, text);
  accessRoles(capabilities, text);
  deliveryRoles(capabilities, text);
  if (capabilities.has("external-db-acceleration") && !/new database|another database|新規データベース/.test(text)) capabilities.delete("sql-relational");
  if (/\biceberg\b/.test(text) && /\bsql\b|queries|クエリ/.test(text)) capabilities.add("iceberg-analytics");
  if (capabilities.has("iceberg-analytics") && !/relational|sql database|transactions?|リレーショナル|トランザクション/.test(text)) {
    capabilities.delete("sql-relational");
  }
  if (/iceberg/.test(text) && /rest catalog|catalog api|spark|カタログ/.test(text)) capabilities.add("iceberg-catalog");
  if (capabilities.has("model-gateway") && !/inference|host a model|推論/.test(text)) capabilities.delete("ai-inference");
}
const gaEnglish = /\b(?:ga only|only ga|generally available only|no (?:public )?(?:betas?|previews?))\b/;
const gaJapanese = /(?:ga|正式版|一般提供)のみ|(?:プレビュー|ベータ|β版)(?:は)?(?:不可|禁止|対象外)/;

interface Context {
  requireShell?: boolean;
  existingPages?: boolean;
  externalHandler?: boolean;
  embeddings?: ReturnType<typeof embeddingPolicy>;
}

function requestPart(text: string) {
  const original = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  return { original, ...exclude(original) };
}

function parsePart(part: ReturnType<typeof requestPart>, context: Context) {
  const { goal, excluded, original } = part;
  const shell = !excluded.includes("shell") && (context.requireShell || shellCommand(goal));
  const embeddings = context.embeddings ?? embeddingPolicy([part]);
  const externalHandler = !!context.externalHandler || excluded.includes("pages-handler");
  const terms = localQuery(goal, (caps, phrase) => {
    specificRoles(caps, phrase, shell);
    embeddings.refine(caps, phrase);
    if (externalHandler) caps.delete("static-site-form-handler");
    else if (context.existingPages && /form handler|handle form submissions|フォーム.{0,8}(?:受け付け|受付|処理)/.test(phrase)) {
      caps.add("static-site-form-handler");
    }
  });
  const ga = gaEnglish.test(goal) || gaJapanese.test(original) ||
    /no [^.。]{0,55}(?:previews|experimental features)|ベータ(?:機能)?[はを]避け/.test(goal);
  const services = new Map([["queue", "queues"], ["workflow", "workflows"], ["shell", "sandbox"], ["preview-deployments", "pages"],
    ["video-streaming", "stream"], ["image-transformation", "images"], ["git", "artifacts"], ["runtime-worker-loading", "dynamic-workers"]]);
  const omit = new Set(excluded.flatMap(signal => {
    const product = services.get(signal);
    if (!product) return [];
    return [product, product === "sandbox" ? "product:sandboxes" : "product:" + product];
  }));
  const database = /\b(postgres(?:ql)?|mysql)\b/.test(goal) || terms.capabilities.has("external-db-acceleration");
  const external = database && /existing|keep|authorit|no migration|移行せず|移行しない|既存|正本/.test(goal);
  const overlaps = /overlapping intervals|任意の時間|時間帯の重複/.test(goal);
  return { ...terms, excluded, ga, omit, external, overlaps, shell, imageFlow: imageFlow(goal),
    suppliedVectors: embeddings.suppliedVectors, declinedEmbedding: embeddings.declined(goal), externalHandler };
}

export function goalQuery(text: string) {
  return parsePart(requestPart(text), {});
}

function executionLimits(goal: ReturnType<typeof goalQuery>, roles: ReturnType<typeof goalQuery>[]) {
  const parts = [goal, ...roles];
  const omit = new Set(parts.flatMap(p => [...p.omit]));
  const shell = new Set([...omit, "dynamic-workers", "product:dynamic-workers"]);
  const separate = roles.some(r => r.shell) && (independentCode(goal.phrase) || roles.some(r => !r.shell &&
    (r.capabilities.has("runtime-worker-loading") || r.capabilities.has("isolated-code-execution"))));
  const restrictAll = parts.some(p => p.shell) && !separate && !parts.some(p => p.excluded.includes("shell"));
  return { combined: restrictAll ? shell : omit, role: (needsShell: boolean) => restrictAll || needsShell ? shell : omit };
}

function independentCode(text: string) {
  return text.split(/[.!?。！？]/).some(sentence =>
    /independently|(?:separate|independent) (?:job|task|process)|別の(?:ジョブ|処理|タスク)|独立し[たて]/.test(sentence) &&
    (loadedAtRuntime.test(sentence) || loadedProgram.test(sentence)) && !shellCommand(sentence));
}

function sendsFormTo(before: string) {
  if (!/ (?:on|to|at|by)$/.test(before)) return false;
  const subject = before.slice(0, before.lastIndexOf(" "))
    .replace(/ (?:handled|processed|received|hosted)$/, "")
    .replace(/ (?:stays?|remains?|runs?|goes|go|is|are|be)$/, "")
    .replace(/ continue to$/, "")
    .replace(/ (?:must|should|will|still|already)$/, "");
  return /\b(?:forms?|submissions?)(?: handler)?$/.test(subject);
}

function declinesBackend(before: string, after: string) {
  return /\b(?:no|without|not using|do not use|do not have)$/.test(before) ||
    /\b(?:not|never|don't|avoid|without) (?:send|keep|post|retain|use)\b[^,]{0,44}$/.test(before) ||
    /(?:ない|なし|しません|ありません)/.test(after);
}

function handlesForms(before: string, after: string) {
  if (declinesBackend(before, after)) return false;
  const predicate = after.replace(/^(?:already|still|must|should|will) /, "").replace(/^continue to /, "");
  const handles = /^(?:handles?|receives?|process(?:es)?|accepts?) (?:our |the )?(?:forms?|submissions?)\b/.test(predicate);
  const keep = /\b(?:keep|use|retain)$/.test(before) && /^for (?:handling )?(?:forms?|submissions?)\b/.test(after);
  return sendsFormTo(before) || handles || keep || /(?:フォームの)?送信先[はを]$/.test(before) ||
    (/フォーム|送信先/.test(before) && /^(?:に送信|で(?:受付|処理|受け付け))/.test(after));
}

function externalFormHandler(query: string) {
  const normalized = query.normalize("NFKC").toLowerCase().replaceAll(/\s+/g, " ");
  const backend = /\b(?:external|existing|separate) (?:form )?backend\b|(?:外部|既存|別)の?バックエンド/g;
  for (const sentence of normalized.split(/[.!?;。！？；]/)) {
    for (const hit of sentence.matchAll(backend)) {
      const before = sentence.slice(0, hit.index).trimEnd().replace(/ (?:an?|the|our)$/, "");
      const after = sentence.slice(hit.index + hit[0].length).trimStart();
      if (handlesForms(before, after)) return true;
    }
  }
  return false;
}

/** Carry constraints across roles, but never combine isolated words into a new requirement. */
export function splitGoal(query: string, phrases: string[], ga?: boolean, current: string[] = []) {
  const externalHandler = externalFormHandler(query);
  const existingPages = current.includes("pages");
  const original = requestPart(query);
  const duties = phrases.map(requestPart);
  const embeddings = embeddingPolicy([original, ...duties]);
  const goal = parsePart(original, { externalHandler, existingPages, embeddings });
  // If a job identifies where the shell runs, a different job can load a Worker independently.
  const requireShell = goal.shell && !duties.some(d => shellCommand(d.goal));
  const roles = duties.map(part => parsePart(part, {
    existingPages, externalHandler: goal.externalHandler, requireShell, embeddings,
  }));
  const parts = [goal, ...roles];
  const limits = executionLimits(goal, roles);
  const images = imageLimits(parts);
  const shared = {
    ga: !!ga || parts.some(p => p.ga),
    excluded: [...new Set(parts.flatMap(p => p.excluded))],
    external: parts.some(p => p.external),
    overlaps: parts.some(p => p.overlaps),
  };
  const capabilities = new Set(parts.flatMap(p => [...p.capabilities]));
  const excludeImages = (omit: Set<string>) => new Set([...omit, "images", "product:images"]);
  return {
    terms: { ...goal, ...shared, capabilities, omit: images.prohibited ? excludeImages(limits.combined) : limits.combined, imageFlow: images.combined },
    roles: roles.map(role => {
      const flow = images.role(role.imageFlow);
      const omit = limits.role(role.shell);
      const denied = images.prohibited || (role.imageFlow.directions.length > 0 && !flow.directions.length);
      return { ...role, ...shared, omit: denied ? excludeImages(omit) : omit, imageFlow: flow };
    }),
  };
}
