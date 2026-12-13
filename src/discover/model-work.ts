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
function handledByProvider(after: string) {
  const provider = /^(?:that|the same|(?:our|the) (?:existing|current)) (?:provider|service|model)\b/;
  const handled = /^ (?:is|was) (?:already )?(?:handled|performed|provided) by /;
  return handled.test(after) && provider.test(after.replace(handled, ""));
}

function alreadyHandled(before: string, after: string) {
  if (handledByProvider(after)) return true;
  const subject = before.replace(/\b(?:runs|handles|provides|for) $/, "");
  if (/\b(?:existing|current|our) (?:[a-z-]+ )?(?:provider|service|model) (?:already )?$|\bprovider already $/.test(subject)) return true;
  if (/^(?:済み|[はを]既存の?(?:サービス|モデル|プロバイダ)[でがに])/.test(after)) return true;
  if (!/(?:\b(?:our|existing|current) |既存の?)$/.test(before)) return false;
  return /^ (?:providers?|services?|endpoints?|apis?)\b/.test(after) ||
    /^の?(?:プロバイダ|サービス|提供元|事業者|api)/.test(after);
}

// Targets are only used inside the local query parser. An unmatched or additional target
// must not inherit the provider assigned to a different job.
export type Assignments = Map<string, Set<string>>;

function passiveObject(before: string) {
  const word = /\b([a-z-]+) $/.exec(before)?.[1];
  if (!word || /^(?:a|an|the|our|all|any|every|each|and|or|but|then|also)$/.test(word)) return [""];
  // A noun modifier is often singular even when the role names a collection of items.
  return word.endsWith("s") ? [word] : [word, word + "s"];
}

function operationTargets(text: string, term: string, index: number): string[] {
  const before = text.slice(0, index);
  const after = text.slice(index + term.length);
  if (handledByProvider(after)) return passiveObject(before);
  if (/^メッセージ[をの]/.test(term)) return ["メッセージ"];
  const ja = /([^。、！？\s]{1,30})[をの]$/.exec(before)?.[1];
  if (ja) return ja === "既存" ? [""] : ja.split("と");
  if (!/^[a-z]/.test(term)) return [""];
  const subject = after.split(/[.!?;]| (?:but|then|into|using|with) /, 1)[0]!.trim();
  if (/^(?:provider|service|endpoint|api)s?\b/.test(subject)) return [""];
  return subject.split(/,? (?:and|or) |, /).map(s => s.replace(/^(?:of|for) /, "").replace(/^(?:the|our|an?) /, ""));
}

// Parse before masking. A provider may own a list of tasks with a shared object,
// and the provider name can follow the list in Japanese.
function operationGroups(text: string) {
  const mentions = tasks.flatMap(({ name, pattern }) => [...text.matchAll(pattern)].map(hit =>
    ({ name, start: hit.index, end: hit.index + hit[0].length, term: hit[0] })));
  const groups: { start: number; end: number; names: string[] }[] = [];
  for (const item of mentions.sort((a, b) => a.start - b.start)) {
    const last = groups.at(-1);
    const predicate = /^ (?:is|are|will|would|must|should|needs?|requires?)\b/.test(text.slice(item.end));
    const parallel = !predicate && (/(?:ion|ence|ing|es)$/.test(item.term) || !/^[a-z]/.test(item.term));
    if (last && parallel && /^(?:,|and|or|, and|, or|と|および|及び|、)$/.test(text.slice(last.end, item.start).trim())) {
      last.end = item.end;
      last.names.push(item.name);
    } else groups.push({ start: item.start, end: item.end, names: [item.name] });
  }
  return groups;
}

export function maskExistingOperations(text: string, assigned: Assignments) {
  let result = "";
  let cursor = 0;
  for (const { start, end, names } of operationGroups(text)) {
    if (!alreadyHandled(text.slice(Math.max(0, start - 72), start), text.slice(end))) continue;
    const objects = operationTargets(text, text.slice(start, end), start);
    for (const name of names) {
      const targets = assigned.get(name) ?? new Set<string>();
      for (const target of objects) targets.add(target);
      assigned.set(name, targets);
    }
    result += text.slice(cursor, start) + " ";
    cursor = end;
  }
  return result + text.slice(cursor);
}

function targetsIn(text: string, pattern: RegExp) {
  return [...text.matchAll(pattern)].flatMap(hit => operationTargets(text, hit[0], hit.index));
}

export function assignedOnly(text: string, assigned: Assignments) {
  return tasks.flatMap(task => {
    const targets = new Set(assigned.get(task.name));
    if (!targets.size) return [];
    const requested = targetsIn(text, task.pattern);
    if (requested.length) targets.delete("");
    for (const target of requested) targets.delete(target);
    return targets.size ? [{ ...task, targets }] : [];
  });
}

export function assignedRoles(role: string, assignments: ReturnType<typeof assignedOnly>) {
  const text = role.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  return assignments.filter(({ pattern, targets }) => targets.has("") || targetsIn(text, pattern).every(t => targets.has(t)))
    .map(t => t.name);
}

function operationsIn(text: string) {
  const clauses = text.split(/[.!?;。！？；、&/+|]| (?:and|or|then|before|after|while|plus) |して|および|及び/);
  return clauses.map(part => part.trim()).filter(Boolean);
}

/** Keep an unknown conjunct in the search. An unmapped job may still be necessary. */
export function entirelyDeclined(text: string, declined: string[]) {
  const active = operationsIn(text);
  return active.length > 0 && active.every(part => tasks.some(t => declined.includes(t.name) && part.search(t.pattern) >= 0));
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
  const models = /\b(?:llms?|language models?|model providers?)\b|言語モデル/.test(text);
  const failover = /\b(?:backup|fallback) provider\b|fail over between (?:llm|model) providers|予備のプロバイダ.{0,8}切り替/;
  if (models && text.split(/[.!?;。！？；]/).some(sentence => failover.test(sentence) &&
      /\b(?:models?|llms?|token (?:counts?|usage))\b|言語モデル/.test(sentence))) caps.add("model-gateway");
  if (/(?:メッセージ|文章|テキスト|文書)[をの]分類/.test(text)) caps.add("ai-inference");
  if (!restricted && !caps.has("model-gateway")) return;
  if (independentTask(text)) caps.add("ai-inference");
  else caps.delete("ai-inference");
}

interface Part { goal: string; excluded: string[] }

const makeTextVectors = new RegExp(String.raw`\b(?:${createVector}|run )(?:text )?embeddings?\b`, "g");

// Once embedding generation has been declined, words like "model inference" in that
// same job only describe the refused method. Require a separate task for a second model.
function otherModelTask(text: string) {
  const rest = text
    .replaceAll(makeTextVectors, " ")
    .replaceAll(/\b(?:inference|host a model)\b|推論/g, " ");
  return independentTask(rest);
}

function suppliedEmbeddings(text: string) {
  const scope = text.replaceAll(/\b(?:query and document|document and query) /g, "");
  return /\b(?:existing|pre-?computed) (?:(?:text|query|document) )?(?:embeddings?|vectors?)\b/.test(scope) ||
    /(?:計算済み|既存)の?(?:埋め込み|ベクトル)|(?:埋め込み|ベクトル)[はが]?計算済み/.test(text);
}

const vectorRequests = [
  ["document-embedding-generation", new RegExp(String.raw`${createVector}document embeddings?\b`), /(?:文書|ドキュメント)の埋め込みを(?:生成|作成)/],
  ["query-embedding-generation", new RegExp(String.raw`${createVector}query embeddings?\b`), /(?:クエリ|検索文)の埋め込みを(?:生成|作成)/],
  ["embedding-generation", new RegExp(makeTextVectors.source + String.raw`|\bembeddings? (?:model )?(?:inference|generation)\b`),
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
    else if (requests(text).length && !otherModelTask(text)) caps.delete("ai-inference");
    if (!/similarity|search|nearest|\bindex|retrieval|索引|類似|検索|インデックス/.test(text)) caps.delete("vector-similarity-search");
  }
  const declined = (text: string) => requests(text).length > 0 && !allowed(text);
  const onlyDeclined = (text: string) => declined(text) && operationsIn(text).every(declined);
  return { suppliedVectors, refine, declined, onlyDeclined };
}
