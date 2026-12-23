import { localQuery } from "./product-search.ts";
import { capabilityId, englishKeyword, guessCapabilities, loadLexicon } from "./lexicon.ts";
import { escapeRe } from "../core/redact.ts";
import { imageFlow, imageLimits, maskImageExclusions, requestsImageWork } from "./image-flow.ts";
import {
  type Assignments, assignedOnly, assignedRoles, createVector, embeddingPolicy, entirelyDeclined,
  maskExistingOperations, modelWork, operations, requestedOperations,
} from "./model-work.ts";
import { formPolicy, wantsFormHandler } from "./form-roles.ts";
import { checkImplementations } from "./implementation-questions.ts";
import { eventOutputs, eventRefusal, eventSignals, storageQualifier } from "./event-output.ts";

// Mask only explicit exclusions, leaving goals such as "never lose messages" and "prevent duplicate writes" intact.
const code = "(?:javascript|typescript|js|script|code|workflow|worker)";
const runtime = `(?:${code} loaded|load (?:the |a )?${code}) at runtime`;
const loadedAtRuntime = new RegExp(String.raw`\b${runtime}\b`);
// A Japanese identifier can end in コード. Require a boundary, a particle or an explicit source-code term.
const program = String.raw`(?:javascript|typescript|\bworkers?\b|スクリプト|ソースコード|(?:^|(?<=[\s。、にのをがでは]))コード)`;
const runtimeJa = `(?:${program} ?を実行時に|実行時に ?${program} ?を)読み込`;
const loadedProgram = new RegExp(runtimeJa);
const declineNoun = "む(?:こと|予定|計画|つもり|方針|必要)[はがも]?(?:しない|しません|ない|ありません|ございません)";
const declinedRuntime = new RegExp(runtimeJa + "(?:まない(?!といけ)|まず|みません|" + declineNoun + ")", "g");
const scoped = new Set(["public-web-search", "custom-tcp-proxy", "public-http-tunnel", "browser-automation",
  "model-gateway", "identity-aware-access", "transactional-email", "inbound-email", "search-for-agents",
  "signed-object-download", "signed-object-upload", "video-storage", "web-search-routing", "managed-retrieval",
  "streaming-ingestion", "iceberg-analytics", ...eventSignals.map(([id]) => id)]);
const temporaryDownload = "(?:temporary|expiring|short[- ]lived) (?:s3[- ]compatible )?download (?:links?|urls?)";
const downloadRequest = new RegExp(String.raw`\b${temporaryDownload}\b`);
// Match the result verb too, so "do not get ..." reaches the same refusal check as "no ...".
const lookupVerb = "(?:(?:get(?:ting)?|fetch(?:ing)?|retriev(?:e|ing)|request(?:ing)?|return(?:ing)?|provid(?:e|ing)|obtain(?:ing)?) )?";
const webResults = new RegExp(String.raw`\b${lookupVerb}(?:current |live |up-to-date )?(?:search )?results? from (?:the )?(?:open|public) web\b`);
const collectionName = "(?:doc(?:ument)?s?|manuals?|handbooks?|collection|wiki|knowledge base)";
const collection = new RegExp(String.raw`\b(?:our (?:own )?(?:(?:private|internal) )?|(?:private|internal) )${collectionName}\b`);
const materials = /(?:社内|自社|非公開|内部)の?(?:文書|資料|マニュアル|ドキュメント|手順書)/;
const searchWithin = "(?:search|look)(?: only)?(?: (?:within|in|through|across|inside))?";
const privateLookup = new RegExp(String.raw`\b(?:${lookupVerb}answers? from|${searchWithin}) (?:the |a )?${collection.source}`);
const lookupJa = new RegExp(materials.source + "(?:だけ|のみ)?(?:を|も|から)?検索");
const searchTarget = new RegExp(String.raw`\b${searchWithin} (?:our |the |this )?(?:own )?(?:web)?site\b`);
const tableSubject = storageQualifier + "(?:apache )?iceberg (?:tables?|datasets?|data|lake)";
const tableQueries = "(?:run |execute )?(?:analytical |sql )?(?<!search )queries (?:on|against|over)";
const tableVerb = "(?:query|read|analyze|" + tableQueries + ")";
const readTable = new RegExp(String.raw`\b${tableVerb} ${tableSubject}\b`);
const tableReference = "(?:the |our )?(?:existing |those |these )?tables?";
const indirectRead = new RegExp(String.raw`\b${tableVerb} ${tableReference}\b`);
const usingSql = " (?:with|using|in) sql";
const sqlModifier = "(?:" + usingSql + ")?";
const namedRead = indirectRead.source + sqlModifier + "|(?:query|read|analyze) (?:it|them)" + usingSql;
const readTableJa = /iceberg ?(?:テーブル)?[をで](?:集計|分析|クエリ)/;
const store = "(?:sqlite|d1|postgres(?:ql)?|mysql|sql (?:database|server))";
const storeName = new RegExp(String.raw`\b${store}\b`);
function queryTarget(operation: string) {
  const name = storeName.exec(operation)?.[0];
  return name === "postgresql" ? "postgres" : name;
}
const sqlOperation = "(?:(?:run|execute) )?sql (?:queries|analytics|analysis)";
const namedStore = storageQualifier + store;
const storeQuery = "(?:" + sqlOperation + "|" + namedRead + ") (?:on|in|from|against|using) " + namedStore + "|" + store + " " + sqlOperation +
  "|query " + namedStore + " (?:using|with) sql";
const sqlOperationJa = "sql ?(?:での?)?(?:集計|分析|クエリ)";
const signals = [
  ["web-search-routing", "web search gateway|route web search requests", "ウェブ検索用のゲートウェイ|web ?検索のリクエストを中継"],
  ["public-web-search", webResults.source + "|(?:(?:public|live|open) )?web search(?:es| api)?|search (?:the )?(?:(?:open|public) web|internet|web)|external search providers?", "(?:公開)?(?:web|ウェブ) ?(?:検索|を検索)|インターネット(?:全体)?(?:を|の)検索|外部検索(?:プロバイダ[ー]?)?"],
  ["managed-retrieval", privateLookup.source + "|managed retrieval|semantic search", lookupJa.source + "|意味検索|セマンティック検索"],
  ...eventSignals,
  ["streaming-ingestion", "event ingestion", "イベントの取り込み"],
  // Consume the named database with its own operation before matching an unqualified SQL refusal.
  ["sql-relational", storeQuery, store + " ?(?:での|の|で) ?" + sqlOperationJa],
  ["iceberg-analytics", [readTable.source, namedRead, sqlOperation].join("|"), readTableJa.source + "|" + sqlOperationJa],
  ["model-gateway", "(?:cloudflare )?ai gateway", "ai *(?:gateway|ゲートウェイ) *(?:[はを]?(?:使用|利用))?"],
  ["identity-aware-access", "sign[ -]?in|log[ -]?in|identity[- ]aware (?:access|proxy)|identity provider|sso", "認証(?:プロキシ|プロバイダー?)?|サインイン|ログイン|sso"],
  ["search-for-agents", "(?:web)?site search|search for agents|agent-discoverable search", "サイト内検索|エージェント向けの検索"],
  ["inbound-email", "inbound emails?|incoming emails?|receive emails?|email forwarding", "受信メール|メール受信|メール転送"],
  ["transactional-email", "(?:send(?:ing)? )?(?:transactional |outbound )(?:emails?|mail)|send(?:ing)? (?:emails?|mail)", "(?:トランザクション)?メール(?:の送信|送信|を送信)"],
  ["signed-object-download", "(?:pre[- ]?)?signed (?:get|download)(?: urls?| links?)?|" + temporaryDownload, "(?:署名|期限)付き(?:の| )?(?:ダウンロード|ゲット|get)(?: ?url|リンク)?"],
  ["signed-object-upload", "(?:pre[- ]?)?signed (?:put|uploads?)(?: urls?)?", "署名付き ?(?:アップロード|put)(?: ?url)?"],
  ["video-storage", "(?:video )?recordings?|recorded(?: videos?)?|video storage|storage of video|video on demand", "録画|動画の保存"],
  ["browser-automation", "browser automation|automate (?:a |the )?browser|run (?:playwright|puppeteer)", "ブラウザー?[をの]自動操作"],
  ["custom-tcp-proxy", "(?:(?:custom|public) )?tcp (?:reverse )?prox(?:y|ies)|spectrum", "(?:独自)?tcp ?(?:プロキシ|リバースプロキシ)|spectrum"],
  ["public-http-tunnel", "(?:cloudflare |outbound )?(?:https? )?tunnel|(?:install|run|operate) (?:an? )?(?:(?:tunnel|outbound) )?connector|outbound connections?", "(?:cloudflare )?tunnel|トンネル|コネクタ(?:を運用|の設置)?|外向き接続"],
  ["runtime-worker-loading", runtime + "|dynamic workers?|dynamic worker loading", "動的な ?worker|コードの実行時読み込み"],
  ["queue", "queues?|queuing", "キュー|非同期キュー"],
  ["object-lifecycle", "expire (?:stored |old )?objects?|object expiration|bucket lifecycle", "(?:オブジェクト[のを]|バケットの)?自動削除"],
  ["shell", "shells?|terminals?|native binaries|file ?systems?", "シェル|ターミナル|ネイティブバイナリ"],
  ["video-streaming", "video streaming|streaming video|video playback|transcoding|transcode", "動画配信|動画の配信|トランスコード"],
  ["image-transformation", "(?:image )?(?:resiz(?:e|ing)|crop(?:ping)?|downscal(?:e|ing))|image transformations?|(?:generating )?thumbnails?", "リサイズ|サムネイル|画像変換|トリミング|縮小"],
  ["document-embedding-generation", createVector + "document embeddings?", "(?:文書|ドキュメント)(?:側)?の埋め込み(?:の生成|を生成)"],
  ["query-embedding-generation", createVector + "query embeddings?", "(?:クエリ|検索文)(?:側)?の埋め込み(?:の生成|を生成)"],
  ["embedding-generation", createVector + "(?:text )?embeddings?|(?:text )?embedding (?:model )?inference", "埋め込み(?:の生成|を生成)|ベクトルの生成"],
  ...operations,
  ["pages-handler", "form handler on pages|pages functions form handler|handle form submissions on pages", "pages ?(?:functions ?)?でフォームを処理(?:する)?"],
  ["git", "git(?: repositories)?", "リポジトリ|git"],
  ["workflow", "workflows?", "ワークフロー"],
  ["preview-deployments", "(?:branch|pull request|pr) previews?|preview (?:deployments?|urls?|links?|sites?)", "(?:ブランチ)?プレビュー(?:用の?url|url|リンク)?"],
] as const;
// Keep explicit refusals in sync with the reviewed vocabulary. Only the outer group selects an operation.
function signalGroup(id: string, language: "en" | "ja", pattern: string) {
  const terms = scoped.has(id) ? loadLexicon()[id]?.[language] ?? [] : [];
  const aliases = terms.map(s => s.normalize("NFKC").toLowerCase()).sort((a, b) => b.length - a.length)
    .map(s => language === "en" ? englishKeyword(s).source : [...s.replaceAll(" ", "")].map(escapeRe).join(" ?"));
  const group = "(" + [...aliases, pattern].join("|") + ")";
  // A trailing "with SQL" belongs to the same read, so it cannot independently suggest a database.
  if (language === "en" && (id === "sql-relational" || id === "iceberg-analytics")) return group + sqlModifier;
  return group;
}
const groups = signals.map(([id, e, j]) => ({ id, en: signalGroup(id, "en", e), ja: signalGroup(id, "ja", j) }));
const en = new RegExp(String.raw`\b(?:${groups.map(g => g.en).join("|")})\b`, "g");
const ja = new RegExp("(?:メッセージ[をの](?=要約|翻訳|分類))?(?:" + groups.map(g => g.ja).join("|") +
  ") ?[はがをも]? ?(?:不要|禁止|不可|いらない|要らない|(?:する)?必要[はがも]?(?:ない|ありません|なし)|使わない|なしで|" +
  eventRefusal + "|しない(?!といけ|となら)|しません)", "g");

// A refused role can imply a second capability. Remove its words before inferring any jobs from it.
const repeated = new Map<string, RegExp>(groups.filter(g => scoped.has(g.id) || g.id === "sql-relational")
  .map(g => [g.id, new RegExp(String.raw`\b${g.en}\b|${g.ja}`, "g")]));
function withoutRepeated(text: string, declined: string[]) {
  for (const id of declined) {
    if (id === "sql-relational") continue; // Match the actual database across all roles in restrictStores.
    const pattern = repeated.get(id);
    if (pattern) text = text.replace(pattern, " ");
  }
  return text;
}

function negated(before: string) {
  const prefix = before.replace(/\b(need|want) (?:to|for) /g, "$1 ")
    .replace(/(?: (?:need|want|require|use|using|add|adding|allow|establish|send|issue|any|a|new|another)){1,4} $/, " ");
  return /\b(?:no|never|without|avoid|not|don't|doesn't|cannot|can't) $/.test(prefix);
}

function exclude(text: string) {
  const excluded = new Set<string>();
  const excludedStores = new Set<string>();
  function refuse(id: string, word: string) {
    excluded.add(id);
    const target = id === "sql-relational" && queryTarget(word);
    if (target) excludedStores.add(target);
    return " ";
  }
  const assigned: Assignments = new Map();
  text = maskExistingOperations(text, assigned);
  text = maskImageExclusions(text, excluded).replace(declinedRuntime, () => {
    excluded.add("runtime-worker-loading");
    return " ";
  });
  let end = -1;
  const english = text.replace(en, (word: string, ...args: (string | undefined | number)[]) => {
    const offset = args[signals.length] as number;
    const before = text.slice(Math.max(0, offset - 60), offset);
    const after = text.slice(offset + word.length);
    const joined = end >= 0 && /^ *(?:,|and|or|nor) *$/.test(text.slice(end, offset)) && !/^ +instead\b/.test(after);
    const trailing = /^ (?:is|are) (?:not (?:needed|required|allowed)|unnecessary|prohibited|forbidden)\b/.test(after);
    if (!trailing && !joined && !negated(before)) return word;
    end = offset + word.length;
    return refuse(signals[args.findIndex(arg => typeof arg === "string")]![0], word);
  });
  const goal = english.replace(ja, (word: string, ...groups: (string | undefined)[]) =>
    refuse(signals[groups.findIndex(Boolean)]![0], word));
  return { goal, excluded: [...excluded], excludedStores, assigned: assignedOnly(goal, assigned) };
}

function storesInR2(text: string) {
  const store = /\b(?:store|save|keep) (?:[a-z-]+ ){0,4}(?:in|to|on) (?:cloudflare )?r2\b/g;
  for (const mention of text.matchAll(store)) {
    if (!negated(text.slice(Math.max(0, mention.index - 60), mention.index))) return true;
  }
  const destination = /\br2\b *[にへ] *(?:保存|保管)/g;
  for (const mention of text.matchAll(destination)) {
    const after = text.slice(mention.index + mention[0].length).trimStart();
    if (!/^(?:[はがも]?(?:不要|禁止)|しない(?!といけ|となら)|せず|しなく|しません|する必要[はがも]?(?:ない|ありません))/.test(after)) return true;
  }
  return false;
}

function storageRoles(caps: Set<string>, text: string) {
  if (/\bgit (?:remote|server|hosting|history)|gitリポジトリ/.test(text)) caps.add("git-compatible-repositories");
  if (/\bsqlite\b|\bsql joins?\b|リレーショナル/.test(text)) caps.add("sql-relational");
  if (/\bs3 (?:put|get|api)|object store|オブジェクトストレージ|バケット/.test(text) || storesInR2(text)) caps.add("object-storage");
  if (downloadRequest.test(text)) caps.add("signed-object-download");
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
  const expiry = /expir(?:ation|e after|e stored objects?)|aged?[ -]based|auto.{0,10}delet|自動削除|ライフサイクル/.test(text) ||
    /\d{1,6}日(?:経過|たった|を過ぎ)[^。！？]{0,30}(?:消したい|削除したい)/.test(text);
  if (storage && expiry && !caps.has("signed-object-upload")) caps.add("object-lifecycle");
}

function onlyMessageContent(caps: Set<string>, text: string) {
  if (!caps.has("async-messaging") || caps.has("object-event-notifications")) return false;
  const rest = text.replace(/メッセージ(?=[をの](?:要約|翻訳|分類))/g, " ");
  return rest !== text && !guessCapabilities(rest).some(hit => hit.capability === "async-messaging");
}

function eventRoles(caps: Set<string>, text: string) {
  if (onlyMessageContent(caps, text)) caps.delete("async-messaging");
  if (/\basync messaging\b/.test(text)) caps.add("async-messaging");
  const wait = /approval|approve|承認|校了/.test(text) && /resume|pause|wait|待|再開/.test(text);
  if (wait) caps.add("durable-multistep-execution");
  if (/websockets?|同時編集/.test(text) && /coordinat|serializ|order|room|同じ部屋|順序/.test(text)) caps.add("per-entity-serialization");
  const events = /\bevents?\b|messages?|consumers?|イベント|メッセージ/.test(text);
  const history = /retained|replay|catch up|from the beginning|履歴|最初から|読み直|遡って/.test(text);
  const readers = /readers?|consumers?|subscri|own pace|チーム|購読|複数の読み手|別のペース/.test(text);
  if (events && history && readers) caps.add("durable-event-replay");
  const line = /visitors?|来客|訪問者|閲覧者|参加者/.test(text) && /place in line|estimated wait|admission|待ち時間|入場/.test(text);
  if (line || /virtual queue|queue visitors|waiting (?:room|page)|順番待ち|待合室|待機ページ/.test(text)) caps.add("visitor-admission");
  if (caps.has("visitor-admission") && !/jobs?|messages?|background|メッセージ|非同期処理/.test(text)) caps.delete("async-messaging");
  if (caps.has("visitor-admission") && !/cron|scheduled (?:worker|job)|ジョブ|定期実行/.test(text)) {
    caps.delete("scheduled-execution");
  }
}

function operationalRoles(caps: Set<string>, text: string) {
  if (/再試行|リトライ/.test(text) && /失敗.{0,18}別の.{1,12}(?:残|保管|移|送)/.test(text)) {
    caps.add("async-messaging");
    caps.add("dead-letter");
  }
  const rollout = /再?デプロイ(?:なし|せず|不要)|without (?:a )?redeploy/.test(text);
  const cohort = /\d ?% ?(?:だけ|のみ|に|の(?:利用者|ユーザー|店舗)|of (?:the )?(?:users|customers))/.test(text);
  if (rollout && cohort && /対象|店舗|加盟店|利用者|ユーザー|users?|customers?/.test(text)) caps.add("feature-rollout");
}

function requestsStorage(text: string) {
  return sentences(text).some(s => /recorded|録画|収録済み/.test(s) && /video|動画|映像|stream recorded/.test(s));
}

function deliveryRoles(caps: Set<string>, text: string) {
  if (/video|動画/.test(text) && /playback|bitrate|transcod|字幕|画質|再生/.test(text)) caps.add("video-streaming");
  if (requestsStorage(text)) caps.add("video-storage");
  if (requestsImageWork(text)) caps.add("image-transformation");
  if (/\bforms?\b|フォーム/.test(text) && /spam|bots?|captcha|automated junk|自動投稿|ボット/.test(text)) caps.add("form-bot-check");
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

function wantsWeb(text: string) {
  return webResults.test(text) || /^(?:web search|(?:web|ウェブ) ?検索)[.!?。]?$/.test(text) ||
    /\bsearch the web(?=$|[,.!?]| (?:for|using|to|and)\b)/.test(text) ||
    /(?:^|[、。！？\s])(?:web|ウェブ) ?を?検索(?:が?したい|が必要|を利用|を使)/.test(text);
}

function searchRoles(caps: Set<string>, text: string) {
  if (privateLookup.test(text) || lookupJa.test(text)) caps.add("managed-retrieval");
  if (wantsWeb(text)) caps.add("public-web-search");
  if (caps.delete("web-search-routing")) caps.add("public-web-search");
  if (/\b(?:ai|language) model routing\b|\broute (?:language )?model requests\b|(?:言語|ai *)モデル[^。！？.]{0,45}(?:ルーティング|振り分け)/.test(text)) {
    caps.add("model-gateway");
  }
  // A public web search for agents is not a site's "Search for Agents" endpoint.
  const separate = text.replace(/\bweb search for agents\b/g, "");
  if (caps.has("public-web-search") && !/search for agents|site search|search endpoint|well-known|サイト内|検索エンドポイント/.test(separate)) {
    caps.delete("search-for-agents");
    return;
  }
  if (!/agents?|エージェント/.test(text) || !/search|検索/.test(text)) return;
  if (/discover|well-known|自動発見|自動検出/.test(text)) caps.add("search-for-agents");
}


const transport = /\b(?:tcp|mqtt)\b|独自 ?tcp/;
const sentences = (text: string) => text.split(/[.!?。！？;]| and (?:a |an )?(?:independent|separate) /);
const operationClauses = (text: string) => text.split(/[.!?。！？;、]|,? (?:and|but|plus|while|then) /).map(s => s.trim());

function originRoles(caps: Set<string>, text: string) {
  const proxy = /reverse proxy|behind cloudflare|hide (?:its|the) origin|protect (?:an?|the|our) (?:public )?(?:mqtt|tcp)/;
  const parts = sentences(text);
  const implied = /\breverse proxy (?:in front of|for) (?:it|that service)\b/.test(text) ||
    (/\bmqtt broker\b/.test(text) && /\bin front of (?:the|that|our) broker\b/.test(text));
  if (parts.some(s => transport.test(s) && (proxy.test(s) || implied))) caps.add("custom-tcp-proxy");
  const http = parts.filter(s => !transport.test(s)).join(" ");
  if (http) tunnelRole(caps, http);
}

function tunnelRole(caps: Set<string>, text: string) {
  const published = /publish|public (?:host(?:name)?|domain)|expose (?:the|a|our)|公開/.test(text);
  const local = /behind (?:carrier )?nat|no public ip|outbound(?:[- ]only)? (?:connection|connector|traffic|tunnel)|without opening inbound|外向き|グローバル ?ip/.test(text);
  const httpTunnel = /\btunnel\b/.test(text) && /\b(?:https?|web (?:apps?|applications?|services?))\b/.test(text);
  if ((published || httpTunnel) && local) caps.add("public-http-tunnel");
}

function shellCommand(text: string) {
  return /\b(?:shells?|terminals?|command line|file ?systems?|binaries|linux)\b/.test(text) ||
    /シェル|ターミナル|ネイティブバイナリ|ファイルシステム/.test(text);
}

export function executionSignals(text: string, has: (id: string) => boolean) {
  const script = has("runtime-worker-loading") || /\b(js|javascript|typescript|isolates?)\b|スクリプト/.test(text);
  const isolated = has("isolated-code-execution") || has("isolated-linux-commands") || (script && /tenant|generated|ephemeral|ユーザー提供|生成/.test(text)) || /untrusted|\bisolat(?:e|ed|ion)\b|sandbox|coding agent|信頼できない|隔離|サンドボックス|コーディングエージェント/.test(text);
  return { script, isolated };
}

function executionRoles(caps: Set<string>, text: string, shell: boolean) {
  const { script, isolated } = executionSignals(text, id => caps.has(id));
  if (loadedAtRuntime.test(text) || loadedProgram.test(text)) caps.add("runtime-worker-loading");
  if (shellCommand(text) && caps.has("durable-multistep-execution")) caps.add("isolated-linux-commands");
  if (caps.has("isolated-linux-commands") || (isolated && (script || shell))) caps.add("isolated-code-execution");
  if (shell && caps.has("isolated-code-execution")) caps.add("isolated-linux-commands");
}

export function withoutOptionalReader(text: string) {
  return text.replace(/\boptional (?:sql )?queries\b|sql ?での(?:集計|分析)[はが](?:任意|オプション)/g, " ");
}

const otherStore = new RegExp(String.raw`\b(?:${store}|relational)\b|リレーショナル`);
function readsIceberg(text: string, namedBeforeExclusion: boolean) {
  // A declined writer can be the only place the user named the format of the existing tables.
  let known = namedBeforeExclusion;
  for (const part of operationClauses(text)) {
    if (readTable.test(part) || readTableJa.test(part)) return true;
    if (otherStore.test(part)) {
      known = false;
      continue;
    }
    const namesTable = /\biceberg\b/.test(part);
    const referencesTable = /\btables?\b|\b(?:their|that|this|the) data\b|テーブル|そのデータ/.test(part) ||
      /\bsql quer(?:y|ies)\b|sql ?(?:クエリ|で(?:集計|分析|照会))/.test(part);
    if (namesTable || (known && referencesTable)) {
      if (/\bsql\b|\btable queries\b/.test(part) || indirectRead.test(part)) return true;
    }
    if (namesTable) known = true;
  }
  return false;
}

function icebergRoles(caps: Set<string>, text: string, namedBeforeExclusion: boolean) {
  if (!/\biceberg\b/.test(text) && !namedBeforeExclusion) return;
  // An optional SQL reader remains an alternative. A separate site's search queries do not require it.
  const primary = withoutOptionalReader(text);
  if (readsIceberg(primary, namedBeforeExclusion)) caps.add("iceberg-analytics");
  if ((primary !== text || caps.has("iceberg-analytics")) && !otherStore.test(primary) && !/transactions?|トランザクション/.test(primary)) {
    caps.delete("sql-relational");
  }
  if (/rest catalog|catalog api|spark|カタログ/.test(text)) caps.add("iceberg-catalog");
}

// An overloaded word alone is not evidence that a second storage or delivery layer is needed.
function specificRoles(capabilities: Set<string>, text: string, requireShell: boolean) {
  if (/\bdaily job\b|毎日の定期処理/.test(text)) capabilities.add("scheduled-execution");
  executionRoles(capabilities, text, requireShell);
  storageRoles(capabilities, text);
  eventRoles(capabilities, text);
  operationalRoles(capabilities, text);
  searchRoles(capabilities, text);
  originRoles(capabilities, text);
  accessRoles(capabilities, text);
  deliveryRoles(capabilities, text);
  if (capabilities.has("external-db-acceleration") && !/new database|another database|新規データベース/.test(text)) capabilities.delete("sql-relational");
}
const gaEnglish = /\b(?:ga only|only ga|generally available only|no (?:public )?(?:betas?|previews?))\b/;
const gaJapanese = /(?:ga|正式版|一般提供)のみ|(?:プレビュー|ベータ|β版)(?:は)?(?:不可|禁止|対象外)/;

interface Context {
  /** The request itself. A capability ID names a job only as a role. */
  words?: boolean;
  requireShell?: boolean;
  existingPages?: boolean;
  existingKV?: boolean;
  keepObjects?: boolean;
  handlesOnPages?: boolean;
  externalHandler?: boolean;
  formConflict?: boolean;
  embeddings?: ReturnType<typeof embeddingPolicy>;
}

function otherTransport(text: string) {
  const worker = /\b(?:workers? origins?|workers? as (?:the )?origin|to a worker)\b/.test(text) || /workers? ?(?:を)?オリジン/.test(text);
  return worker || /\b(?:ssh|rdp|minecraft|outbound tcp)\b/.test(text);
}

const sourceOnly = new RegExp("^(?:please )?(?:use only |only use |only |use )?(?:(?:from|within|in|on) )?(?:the |a )?" +
  "(?:site|knowledge base|" + collection.source + ")(?: only)?$");
const localSiteJa = /(?:自社|当社|社内|自分)の?(?:web|ウェブ)?サイト内?|サイト内/;
const sourceOnlyJa = new RegExp("^(?:" + materials.source + "|" + localSiteJa.source + "|ナレッジベース)" +
  "(?:だけ|のみ)?(?:です|で|利用|に限定(?:する|します|したい|してください)?)?$");
const restriction = /\b(?:restrict|limit)(?:ed)? (?:it )?to /;
const permission = / (?:is|are|(?:may|can|must|should) be) (?:allowed|permitted|approved|authori[sz]ed|used|available)$/;
const permissionJa = /[がを]?(?:許可(?:されている|されています|する|します)?|(?:利用|使用)可能(?:です)?)$/;

function qualifiesLookup(site: string) {
  // Strip only a terminal permission. "Allowed for backups" belongs to a different operation.
  if (sourceOnly.test(site.replace(permission, "")) || sourceOnlyJa.test(site.replace(permissionJa, ""))) return true;
  const verb = restriction.exec(site);
  if (!verb) return false;
  const subject = site.slice(0, verb.index).trim().replace(/ (?:(?:must|should|can|will|to) )?(?:be|is|are|remain|stay)$/, "");
  if (subject && subject !== "please" && !/\b(?:it|this|that|them)$/.test(subject)) return false;
  return sourceOnly.test(site.slice(verb.index + verb[0].length));
}

function lookupLimit(part: string) {
  if (!restriction.test(part) && !/\bonly\b|だけ|のみ|限定/.test(part)) return;
  const site = part.replace(/\b(?:our |this |the )(?:own )?(?:web)?site\b/g, "site");
  if (!collection.test(site) && !materials.test(site) && !localSiteJa.test(site) && !/\b(?:site|knowledge base)\b|ナレッジベース/.test(site)) return;
  if (privateLookup.test(part) || lookupJa.test(part) || searchTarget.test(part) ||
    /\b(?:search|query|index) (?:our|the|a|this|private|internal)\b|[内を]検索/.test(part) ||
    /\b(?:site search|search endpoint|search for agents)\b|検索エンドポイント/.test(part)) return "job";
  // A fragment can restrict the preceding search. A separate storage or translation job cannot.
  if (qualifiesLookup(site) ||
    /\b(?:search|lookup|retrieve|retrieval|results?|sources?|answers?)\b/.test(part) ||
    /検索|回答|情報源|^対象は/.test(part)) return "qualifier";
}

function restrictsWeb(text: string) {
  const clauses = operationClauses(text).map(part => ({ part, limit: lookupLimit(part) }));
  if (clauses.some(c => c.limit === "qualifier")) return true;
  if (!clauses.some(c => c.limit === "job")) return false;
  return !clauses.some(({ part, limit }) => !limit &&
    (wantsWeb(part) || /\b(?:web search|public web|the internet)\b|公開(?:ウェブ|web)|インターネット全体/.test(part)));
}

function outsideScope(text: string) {
  const parts = sentences(text);
  const blocked: string[] = [];
  const tcp = parts.filter(s => transport.test(s));
  if (tcp.length ? tcp.every(otherTransport) : otherTransport(text)) blocked.push("custom-tcp-proxy");
  if (/connector (?:cannot|can't) be (?:run|installed)|コネクタ(?:の設置|[はをが]運用)(?:できない|できません)/.test(text)) blocked.push("public-http-tunnel");
  if (restrictsWeb(text)) blocked.push("public-web-search");
  return blocked;
}

function blockedFeatures(terms: string[]) {
  const blocked = new Set(terms.filter(id => scoped.has(id)));
  if (blocked.has("web-search-routing")) blocked.add("public-web-search");
  if (blocked.has("public-web-search") || blocked.has("model-gateway")) blocked.add("web-search-routing");
  return blocked;
}

function requestPart(text: string, declined: string[] = []) {
  const original = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  const part = exclude(original);
  const goal = requestedOperations(withoutRepeated(part.goal, declined), declined);
  const restricted = goal !== part.goal || !!part.assigned.length || operations.some(([name]) => part.excluded.includes(name));
  const onlyDeclined = restricted && entirelyDeclined(original, [...declined, ...part.excluded, ...part.assigned.map(a => a.name)]);
  const blocked = blockedFeatures([...declined, ...part.excluded, ...outsideScope(goal)]);
  const writes = eventOutputs(goal);
  // A separate recorded-video job can coexist with a live stream that must not be recorded.
  if (!declined.includes("video-storage") && requestsStorage(goal)) blocked.delete("video-storage");
  return { original, ...part, declined, goal, restricted, onlyDeclined, blocked, writes };
}

function restrictStores(parts: ReturnType<typeof requestPart>[]) {
  const denied = new Set(parts.flatMap(part => [...part.excludedStores]));
  if (!denied.size) return;
  const reads = repeated.get("sql-relational")!;
  for (const part of parts) {
    part.excludedStores = denied;
    part.goal = part.goal.replace(reads, word => {
      const target = queryTarget(word);
      return target && denied.has(target) ? " " : word;
    });
  }
}

function restrictWriters(parts: ReturnType<typeof requestPart>[]) {
  // A refusal may come after the role it constrains. Remove that target before combining jobs.
  const all = parts.some(part => part.blocked.has("streaming-ingestion"));
  const denied = eventSignals.map(([id]) => id).filter(id => all || parts.some(part => part.blocked.has(id)));
  if (!denied.length) return;
  for (const part of parts) {
    part.goal = withoutRepeated(part.goal, denied);
    for (const id of denied) {
      part.blocked.add(id);
      part.writes.delete(id);
    }
  }
  // A generic ingestion role cannot resolve a declined destination. A different named target can.
  if (!all && parts.some(part => part.writes.size)) return;
  for (const part of parts) part.blocked.add("streaming-ingestion");
}

// Listings of one product that do not share a name. Basin is the family its three services belong to.
const basin = ["basin", "product:data-platform", "basin-pipelines", "basin-catalog", "basin-sql"];
const access = ["cloudflare-one/access-controls/policies", "product:access"];
const sandbox = ["sandbox", "product:sandboxes"];
const relatedListings = new Map([["basin", basin], ["product:data-platform", basin],
  ...access.map(id => [id, access] as const), ...sandbox.map(id => [id, sandbox] as const)]);

/** The documentation and commercial listings of a product, from the ID of either. */
export function listingsOf(id: string) {
  const name = id.replace(/^product:/, "");
  return relatedListings.get(id) ?? [name, "product:" + name];
}

function parsePart(part: ReturnType<typeof requestPart>, context: Context) {
  const { goal, excluded, original } = part;
  const shell = !excluded.includes("shell") && (context.requireShell || shellCommand(goal));
  const embeddings = context.embeddings ?? embeddingPolicy([part]);
  const externalHandler = !!context.externalHandler || excluded.includes("pages-handler");
  let comparison = new Set<string>();
  let declinedFeature = !goal.trim() && part.blocked.size > 0;
  const job = context.words ? undefined : capabilityId(original);
  const read = localQuery(goal, (caps, phrase) => {
    if (job) {
      caps.clear();
      // What the request refuses in words covers the job's ID too. Refusing one database leaves the SQL job open for another.
      if (job === "sql-relational" || !part.declined.includes(job)) caps.add(job);
    } else {
      specificRoles(caps, phrase, shell);
      if (part.writes.size) caps.add("streaming-ingestion");
      icebergRoles(caps, phrase, excluded.includes("iceberg-write"));
      modelWork(caps, phrase, part.restricted);
    }
    embeddings.refine(caps, phrase);
    for (const id of part.blocked) if (caps.delete(id)) declinedFeature = true;
    if (excluded.includes("image-transformation")) caps.delete("image-transformation");
    if (context.keepObjects) caps.delete("object-lifecycle");
    comparison = checkImplementations(caps, phrase, !!context.existingKV);
    if (externalHandler) caps.delete("static-site-form-handler");
    else if (!job && (context.handlesOnPages || (context.existingPages && wantsFormHandler(phrase)))) {
      caps.add("static-site-form-handler");
    }
  });
  // A refused job is not looked up either.
  const refused = !!job && !read.capabilities.size;
  const terms = refused ? localQuery(undefined) : read;
  if (refused) declinedFeature = true;
  const ga = gaEnglish.test(goal) || gaJapanese.test(original) ||
    /no [^.。]{0,55}(?:previews|experimental features)|ベータ(?:機能)?[はを]避け/.test(goal);
  const services = new Map([["queue", "queues"], ["workflow", "workflows"], ["shell", "sandbox"], ["preview-deployments", "pages"],
    ["public-web-search", "web-search"], ["streaming-ingestion", "basin-pipelines"], ["iceberg-analytics", "basin-sql"],
    ["custom-tcp-proxy", "spectrum"], ["public-http-tunnel", "tunnel"],
    ["model-gateway", "ai-gateway"], ["model-inference", "workers-ai"],
    ["video-streaming", "stream"], ["image-transformation", "images"], ["git", "artifacts"], ["runtime-worker-loading", "dynamic-workers"]]);
  const omit = new Set([...excluded, ...part.blocked].flatMap(signal => {
    const product = services.get(signal);
    return product ? listingsOf(product) : [];
  }));
  const database = /\b(postgres(?:ql)?|mysql)\b/.test(goal) || terms.capabilities.has("external-db-acceleration");
  const external = database && /existing|keep|authorit|no migration|移行せず|移行しない|既存|正本/.test(goal);
  const overlaps = /overlapping intervals|任意の時間|時間帯の重複/.test(goal);
  // Keep the independent SQL requirement visible but never use D1 to cover it if that target was declined.
  const blocked = part.excludedStores.has("d1") ? new Set([...part.blocked, "sql-relational"]) : part.blocked;
  return { ...terms, wording: job ? "" : terms.phrase, excluded, blocked, writes: part.writes, ga, omit, refused: omit, external, overlaps, shell, comparison, declinedFeature, imageFlow: imageFlow(goal),
    suppliedVectors: embeddings.suppliedVectors, declinedEmbedding: embeddings.declined(goal),
    declinedModel: !terms.capabilities.size && (part.onlyDeclined || embeddings.onlyDeclined(goal)),
    formConflict: !!context.formConflict, externalHandler };
}

export function goalQuery(text: string) {
  const part = requestPart(text);
  restrictStores([part]);
  restrictWriters([part]);
  return parsePart(part, {});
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

/** Carry constraints across roles, but never combine isolated words into a new requirement. */
export function splitGoal(query: string, phrases: string[], ga?: boolean, current: string[] = [], ruledOut: string[] = []) {
  const existingPages = current.includes("pages");
  const existingKV = current.includes("kv");
  const original = requestPart(query);
  const inherited = [...original.excluded.filter(id => !scoped.has(id)), ...original.blocked];
  const duties = phrases.map(text => requestPart(text, [...inherited, ...assignedRoles(text, original.assigned)]));
  restrictStores([original, ...duties]);
  restrictWriters([original, ...duties]);
  const [originalForms, ...roleForms] = formPolicy([original, ...duties].map(part => part.original));
  const embeddings = embeddingPolicy([original, ...duties]);
  const goal = parsePart(original, { ...originalForms, words: true, existingKV, existingPages, embeddings });
  // If a job identifies where the shell runs, a different job can load a Worker independently.
  const requireShell = goal.shell && !duties.some(d => shellCommand(d.goal));
  const keepObjects = goal.excluded.includes("object-lifecycle") && !goal.capabilities.has("object-lifecycle");
  const roles = duties.map((part, i) => parsePart(part, {
    existingKV, existingPages, requireShell, keepObjects, embeddings, ...roleForms[i],
    externalHandler: original.excluded.includes("pages-handler") || roleForms[i]!.externalHandler,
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
  // An agent that names a job by its capability has read the request. The wording still says how that job has to be done.
  // What it also suggests is a question for that agent: "SQL queries over a year of logs" does not ask for a relational
  // database, and "our existing Postgres app sends mail" needs no design for the database.
  const described = phrases.flatMap((text, i) => capabilityId(text) ? [] : roles[i]!.phrase);
  const named = described.length < phrases.length;
  const capabilities = new Set((named ? roles : parts).flatMap(p => [...p.capabilities]));
  const work = named ? { wording: described.join(". "), hints: new Map(roles.flatMap(r => [...r.hints])) } : {};
  const writes = new Set(parts.flatMap(p => [...p.writes]));
  const comparison = new Set(parts.flatMap(p => [...p.comparison]));
  const excludeImages = (omit: Set<string>) => new Set([...omit, "images", "product:images"]);
  // A job whose usual product is ruled out needs another one. A job the request refuses needs none.
  const without = (refused: Set<string>) => ({ refused, omit: new Set([...refused, ...ruledOut]) });
  return {
    terms: { ...goal, ...work, ...shared, named, capabilities, suggested: goal.capabilities, comparison, writes, imageFlow: images.combined,
      ...without(images.prohibited ? excludeImages(limits.combined) : limits.combined) },
    roles: roles.map(role => {
      const flow = images.role(role.imageFlow);
      const omit = limits.role(role.shell);
      const denied = images.prohibited || (role.imageFlow.directions.length > 0 && !flow.directions.length);
      return { ...role, ...shared, ...without(denied ? excludeImages(omit) : omit), imageFlow: flow };
    }),
  };
}
