import { guessCapabilities } from "./lexicon.ts";

export const createVector = "(?:generat|comput|creat)(?:e|ing) (?:new )?";
export const operations = [
  ["model-inference", "(?:(?:run|runs|perform|need for|new) )?(?:model )?inference", "推論"],
  ["summarization", "summari[sz](?:es?|ing|ation)", "要約"],
  ["translation", "translat(?:es?|ing|ion)", "翻訳"],
  ["classification", "classify(?:ing)?|classifies|classification", "分類"],
  ["text-generation", "generat(?:e|ing) text|text generation", "文章を生成"],
  ["image-generation", "generat(?:e|ing) images?|image generation", "画像を生成|画像生成"],
  ["transcription", "transcrib(?:e|ing)|transcription", "文字起こし"],
] as const;

const tasks = operations.map(([name, en, ja]) => ({
  name, pattern: new RegExp(String.raw`\b(?:${en})\b|(?:メッセージ[をの])?(?:${ja})`, "g"),
}));

// A service name is not a request to deploy that service. Only inspect the words next
// to this occurrence so an independent operation in the same sentence can still match.
function alreadyHandled(before: string, after: string) {
  const subject = before.replace(/\b(?:runs|handles|provides|for) $/, "");
  if (/\b(?:existing|current|our) (?:[a-z-]+ )?(?:provider|service|model) (?:already )?$|\bprovider already $/.test(subject)) return true;
  if (/^(?:済み|[はを]既存の?(?:サービス|モデル|プロバイダ)[でがに])/.test(after)) return true;
  if (!/(?:\b(?:our|existing|current) |既存の?)$/.test(before)) return false;
  return /^ (?:providers?|services?|endpoints?|apis?)\b/.test(after) ||
    /^の?(?:プロバイダ|サービス|提供元|事業者|api)/.test(after);
}

export function maskExistingOperations(text: string, excluded: Set<string>) {
  for (const { name, pattern } of tasks) {
    text = text.replace(pattern, (term: string, index: number) => {
      if (!alreadyHandled(text.slice(Math.max(0, index - 72), index), text.slice(index + term.length))) return term;
      excluded.add(name === "model-inference" ? "existing-inference" : name);
      return " ";
    });
  }
  return text;
}

// A role is a shorter restatement. It cannot require an operation explicitly declined by the user.
export function requestedOperations(text: string, declined: string[]) {
  for (const { name, pattern } of tasks) {
    if (declined.includes(name)) text = text.replace(pattern, " ");
  }
  return text;
}

// An existing destination for routed requests is not an additional model deployment.
function independentTask(text: string) {
  const rest = text
    .replaceAll(/\b(?:language models?|llms?)\b|言語モデル/g, " ")
    .replaceAll(/\b(?:chatbot|image generation|inference) (?:providers?|services?|endpoints?|apis?)\b/g, " ")
    .replaceAll(/(?:チャットボット|画像生成|推論)(?:の)?(?:事業者|プロバイダ|サービス|提供元|api)/g, " ");
  return /\binference\b|\bhost a model\b|推論/.test(rest) || tasks.some(t => rest.search(t.pattern) >= 0) ||
    guessCapabilities(rest).some(c => c.capability === "ai-inference");
}

export function modelWork(caps: Set<string>, text: string, restricted: boolean) {
  if (/(?:メッセージ|文章|テキスト|文書)[をの]分類/.test(text)) caps.add("ai-inference");
  if (!restricted && !caps.has("model-gateway")) return;
  if (independentTask(text)) caps.add("ai-inference");
  else caps.delete("ai-inference");
}

interface Part { goal: string; excluded: string[] }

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
export function embeddingPolicy(parts: Part[]) {
  const blocked = new Set(parts.flatMap(p => p.excluded));
  const noInference = blocked.has("model-inference");
  const requests = (text: string) => vectorRequests.filter(([, en, ja]) => en.test(text) || ja.test(text));
  const supplied = parts.some(p => suppliedEmbeddings(p.goal)) || vectorRequests.some(([key]) => blocked.has(key));
  const generic = "embedding-generation";
  const neither = noInference || blocked.has(generic) ||
    (blocked.has("query-embedding-generation") && blocked.has("document-embedding-generation"));
  // A generic role cannot reintroduce processing already done elsewhere. A request for one side can.
  const permitted = (text: string) => requests(text).filter(([key]) => !blocked.has(key));
  const specific = parts.some(p => permitted(p.goal).some(([key]) => key !== generic));
  const genericAllowed = !supplied || specific || permitted(parts[0]!.goal).length > 0;
  const allowed = (text: string) => !neither && permitted(text).some(([key]) => key !== generic || genericAllowed);
  const suppliedVectors = supplied && !parts.some(p => allowed(p.goal));
  function refine(caps: Set<string>, text: string) {
    if (noInference) caps.delete("ai-inference");
    if (!requests(text).length && !suppliedEmbeddings(text)) return;
    if (allowed(text)) caps.add("ai-inference");
    else if (requests(text).length) {
      // Remove the declined operation, including its model descriptor. A separate task may still run.
      const rest = text
        .replaceAll(/\bgenerate text embeddings?\b/g, " ")
        .replaceAll(/\bembeddings? (?:model )?inference\b/g, " ")
        .replaceAll(/(?:推論|モデル)[^。、]{0,18}(?:ベクトルに変換|埋め込みを(?:生成|作成))/g, " ");
      if (!independentTask(rest)) caps.delete("ai-inference");
    }
    if (!/similarity|search|nearest|\bindex|retrieval|索引|類似|検索|インデックス/.test(text)) caps.delete("vector-similarity-search");
  }
  return { suppliedVectors, refine, declined: (text: string) => requests(text).length > 0 && !allowed(text) };
}
