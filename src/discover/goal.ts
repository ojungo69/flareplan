import { localQuery } from "./product-search.ts";

// Mask only explicit exclusions, leaving goals such as "never lose messages" and "prevent duplicate writes" intact.
const signals = [
  ["queue", "queues?|queuing", "キュー|非同期キュー"],
  ["shell", "shells?|terminals?|native binaries|file ?systems?", "シェル|ターミナル|ネイティブバイナリ"],
  ["video-streaming", "video streaming|streaming video|video playback|transcoding|transcode", "動画配信|動画の配信|トランスコード"],
  ["image-transformation", "resiz(?:e|ing)|image transformations?|(?:generating )?thumbnails?", "リサイズ|サムネイル|画像変換"],
  ["git", "git(?: repositories)?", "リポジトリ|git"],
  ["workflow", "workflows?", "ワークフロー"],
  ["preview-deployments", "(?:branch|pull request|pr) previews?|preview (?:deployments?|urls?|links?|sites?)", "(?:ブランチ)?プレビュー(?:用の?url|url|リンク)?"],
] as const;
const en = new RegExp(String.raw`\b(?:${signals.map(([, english]) => "(" + english + ")").join("|")})\b`, "g");
const ja = new RegExp("(?:" + signals.map(([, , japanese]) => "(" + japanese + ")").join("|") +
  ")(?:は|が|を|も)?(?:不要|禁止|不可|いらない|要らない|必要(?:ない|ありません|なし)|使わない|なしで)", "g");

function exclude(text: string) {
  const excluded = new Set<string>();
  let end = -1;
  const english = text.replace(en, (word: string, ...args: (string | undefined | number)[]) => {
    const offset = args[signals.length] as number;
    const before = text.slice(Math.max(0, offset - 60), offset);
    const joined = end >= 0 && /^ *(?:,|and|or|nor) *$/.test(text.slice(end, offset));
    const trailing = /^ (?:is|are) (?:not (?:needed|required|allowed)|unnecessary)/.test(text.slice(offset + word.length));
    if (!trailing && !joined && !/\b(?:no|never|without|avoid|not|don't|doesn't|cannot|can't)(?: (?:need|want|require|use|using|add|adding|any|a|new|another)){0,4} $/.test(before)) return word;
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
  const recovery = /restore|recover|undo|roll(?:ing)? .{0,32}back|復旧|巻き戻|復元/.test(text);
  if (recovery && /\bd1\b|database|データベース/.test(text)) caps.add("database-time-travel");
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
  if (/images?|photos?|jpeg|画像|写真/.test(text) && /resize|webp|watermark|画像変換|透かし|縮小/.test(text)) caps.add("image-transformation");
  if (/forms?|フォーム/.test(text) && /spam|bots?|captcha|自動投稿|ボット/.test(text)) caps.add("form-bot-check");
  if (/ウィジェット|widget/.test(text) && !/vector|ベクトル|類似検索|embedding model/.test(text)) caps.delete("vector-similarity-search");
  const previewLink = text.split(/[.!?。！？]/).some(sentence =>
    /preview (?:url|link|site|build|deploy)|プレビュー/.test(sentence) &&
    /pull request|branch|ブランチ|プルリクエスト/.test(sentence));
  if (previewLink) caps.add("preview-deployments");
}

function accessRoles(caps: Set<string>, text: string) {
  const origin = /origins?|オリジン/.test(text);
  if (origin && /failover|fail over|health (?:probe|check)|ヘルスチェック|障害時/.test(text)) caps.add("origin-failover");
  const provider = /\bokta\b|identity provider|\bsso\b|認証プロバイダー/.test(text);
  if (provider && /group|sign.in|private app|サインイン|グループ|社内/.test(text)) caps.add("identity-aware-access");
}

function searchRoles(caps: Set<string>, text: string) {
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

export function goalQuery(text: string, requireShell = false) {
  const original = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  const { goal, excluded } = exclude(original);
  const shell = !excluded.includes("shell") && (requireShell || shellCommand(goal));
  const terms = localQuery(goal, (caps, phrase) => specificRoles(caps, phrase, shell));
  const ga = gaEnglish.test(goal) || gaJapanese.test(original) ||
    /no [^.。]{0,55}(?:previews|experimental features)|ベータ(?:機能)?[はを]避け/.test(goal);
  const services = new Map([["queue", "queues"], ["workflow", "workflows"], ["shell", "sandbox"], ["preview-deployments", "pages"],
    ["video-streaming", "stream"], ["image-transformation", "images"], ["git", "artifacts"]]);
  const omit = new Set(excluded.flatMap(signal => {
    const product = services.get(signal)!;
    return [product, product === "sandbox" ? "product:sandboxes" : "product:" + product];
  }));
  const database = /\b(postgres(?:ql)?|mysql)\b/.test(goal) || terms.capabilities.has("external-db-acceleration");
  const external = database && /existing|keep|authorit|no migration|移行せず|移行しない|既存|正本/.test(goal);
  const overlaps = /overlapping intervals|任意の時間|時間帯の重複/.test(goal);
  return { ...terms, excluded, ga, omit, external, overlaps, shell };
}


/** Carry constraints across roles, but never combine isolated words into a new requirement. */
export function splitGoal(query: string, phrases: string[], ga?: boolean) {
  const goal = goalQuery(query);
  const roles = phrases.map(phrase => goalQuery(phrase, goal.shell));
  const parts = [goal, ...roles];
  const shared = {
    ga: !!ga || parts.some(p => p.ga),
    omit: new Set(parts.flatMap(p => [...p.omit])),
    excluded: [...new Set(parts.flatMap(p => p.excluded))],
    external: parts.some(p => p.external),
    overlaps: parts.some(p => p.overlaps),
  };
  const capabilities = new Set(parts.flatMap(p => [...p.capabilities]));
  return { terms: { ...goal, ...shared, capabilities }, roles: roles.map(role => ({ ...role, ...shared })) };
}
