import { localQuery } from "./product-search.ts";
import { guessCapabilities } from "./lexicon.ts";
import { imageFlow, imageLimits, maskImageExclusions, requestsImageWork } from "./image-flow.ts";
import {
  type Assignments, assignedOnly, assignedRoles, createVector, embeddingPolicy, entirelyDeclined,
  maskExistingOperations, modelWork, operations, requestedOperations,
} from "./model-work.ts";
import { formPolicy, wantsFormHandler } from "./form-roles.ts";
import { checkImplementations } from "./implementation-questions.ts";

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
const signals = [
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
const en = new RegExp(String.raw`\b(?:${signals.map(([, english]) => "(" + english + ")").join("|")})\b`, "g");
const ja = new RegExp("(?:メッセージ[をの](?=要約|翻訳|分類))?(?:" + signals.map(([, , japanese]) => "(" + japanese + ")").join("|") +
  ")[はがをも]?(?:不要|禁止|不可|いらない|要らない|必要(?:ない|ありません|なし)|使わない|なしで|しない(?!といけ|となら)|しません)", "g");

function negated(before: string) {
  const prefix = before.replace(/(?: (?:(?:need|want)(?: to)?|require|use|using|add|adding|any|a|new|another)){1,4} $/, " ");
  return /\b(?:no|never|without|avoid|not|don't|doesn't|cannot|can't) $/.test(prefix);
}

function exclude(text: string) {
  const excluded = new Set<string>();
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
  return { goal, excluded: [...excluded], assigned: assignedOnly(goal, assigned) };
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
  const line = /visitors?|来客|訪問者/.test(text) && /place in line|estimated wait|admission|待ち時間|入場/.test(text);
  if (line || /virtual queue|queue visitors|waiting (?:room|page)|順番待ち|待合室|待機ページ/.test(text)) caps.add("visitor-admission");
  if (caps.has("visitor-admission") && !/jobs?|messages?|background|メッセージ|非同期処理/.test(text)) caps.delete("async-messaging");
  if (caps.has("visitor-admission") && !/cron|scheduled (?:worker|job)|ジョブ|定期実行/.test(text)) {
    caps.delete("scheduled-execution");
  }
}

function deliveryRoles(caps: Set<string>, text: string) {
  if (/video|動画/.test(text) && /playback|bitrate|transcod|字幕|画質|再生/.test(text)) caps.add("video-streaming");
  if (requestsImageWork(text)) caps.add("image-transformation");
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
  if (/\b(?:ai|language) model routing\b|\broute (?:language )?model requests\b|(?:言語|ai *)モデル[^。！？.]{0,45}(?:ルーティング|振り分け)/.test(text)) {
    caps.add("model-gateway");
  }
  if (!/agents?|エージェント/.test(text) || !/search|検索/.test(text)) return;
  if (/discover|well-known|自動発見|自動検出/.test(text)) caps.add("search-for-agents");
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
}
const gaEnglish = /\b(?:ga only|only ga|generally available only|no (?:public )?(?:betas?|previews?))\b/;
const gaJapanese = /(?:ga|正式版|一般提供)のみ|(?:プレビュー|ベータ|β版)(?:は)?(?:不可|禁止|対象外)/;

interface Context {
  requireShell?: boolean;
  existingPages?: boolean;
  existingKV?: boolean;
  keepObjects?: boolean;
  handlesOnPages?: boolean;
  externalHandler?: boolean;
  formConflict?: boolean;
  embeddings?: ReturnType<typeof embeddingPolicy>;
}

function requestPart(text: string, declined: string[] = []) {
  const original = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  const part = exclude(original);
  const goal = requestedOperations(part.goal, declined);
  const restricted = goal !== part.goal || !!part.assigned.length || operations.some(([name]) => part.excluded.includes(name));
  const onlyDeclined = restricted && entirelyDeclined(original, [...declined, ...part.excluded, ...part.assigned.map(a => a.name)]);
  return { original, ...part, goal, restricted, onlyDeclined };
}

function parsePart(part: ReturnType<typeof requestPart>, context: Context) {
  const { goal, excluded, original } = part;
  const shell = !excluded.includes("shell") && (context.requireShell || shellCommand(goal));
  const embeddings = context.embeddings ?? embeddingPolicy([part]);
  const externalHandler = !!context.externalHandler || excluded.includes("pages-handler");
  let comparison = new Set<string>();
  const terms = localQuery(goal, (caps, phrase) => {
    specificRoles(caps, phrase, shell);
    modelWork(caps, phrase, part.restricted);
    embeddings.refine(caps, phrase);
    if (excluded.includes("image-transformation")) caps.delete("image-transformation");
    if (context.keepObjects) caps.delete("object-lifecycle");
    comparison = checkImplementations(caps, phrase, !!context.existingKV);
    if (externalHandler) caps.delete("static-site-form-handler");
    else if (context.handlesOnPages || (context.existingPages && wantsFormHandler(phrase))) {
      caps.add("static-site-form-handler");
    }
  });
  const ga = gaEnglish.test(goal) || gaJapanese.test(original) ||
    /no [^.。]{0,55}(?:previews|experimental features)|ベータ(?:機能)?[はを]避け/.test(goal);
  const services = new Map([["queue", "queues"], ["workflow", "workflows"], ["shell", "sandbox"], ["preview-deployments", "pages"],
    ["model-inference", "workers-ai"],
    ["video-streaming", "stream"], ["image-transformation", "images"], ["git", "artifacts"], ["runtime-worker-loading", "dynamic-workers"]]);
  const omit = new Set(excluded.flatMap(signal => {
    const product = services.get(signal);
    if (!product) return [];
    return [product, product === "sandbox" ? "product:sandboxes" : "product:" + product];
  }));
  const database = /\b(postgres(?:ql)?|mysql)\b/.test(goal) || terms.capabilities.has("external-db-acceleration");
  const external = database && /existing|keep|authorit|no migration|移行せず|移行しない|既存|正本/.test(goal);
  const overlaps = /overlapping intervals|任意の時間|時間帯の重複/.test(goal);
  return { ...terms, excluded, ga, omit, external, overlaps, shell, comparison, imageFlow: imageFlow(goal),
    suppliedVectors: embeddings.suppliedVectors, declinedEmbedding: embeddings.declined(goal),
    declinedModel: !terms.capabilities.size && (part.onlyDeclined || embeddings.onlyDeclined(goal)),
    formConflict: !!context.formConflict, externalHandler };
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

/** Carry constraints across roles, but never combine isolated words into a new requirement. */
export function splitGoal(query: string, phrases: string[], ga?: boolean, current: string[] = []) {
  const existingPages = current.includes("pages");
  const existingKV = current.includes("kv");
  const original = requestPart(query);
  const duties = phrases.map(text => requestPart(text, [...original.excluded, ...assignedRoles(text, original.assigned)]));
  const [originalForms, ...roleForms] = formPolicy([original, ...duties].map(part => part.original));
  const embeddings = embeddingPolicy([original, ...duties]);
  const goal = parsePart(original, { ...originalForms, existingKV, existingPages, embeddings });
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
  const capabilities = new Set(parts.flatMap(p => [...p.capabilities]));
  const comparison = new Set(parts.flatMap(p => [...p.comparison]));
  const excludeImages = (omit: Set<string>) => new Set([...omit, "images", "product:images"]);
  return {
    terms: { ...goal, ...shared, capabilities, comparison, omit: images.prohibited ? excludeImages(limits.combined) : limits.combined, imageFlow: images.combined },
    roles: roles.map(role => {
      const flow = images.role(role.imageFlow);
      const omit = limits.role(role.shell);
      const denied = images.prohibited || (role.imageFlow.directions.length > 0 && !flow.directions.length);
      return { ...role, ...shared, omit: denied ? excludeImages(omit) : omit, imageFlow: flow };
    }),
  };
}
