export type Direction = "upload" | "delivery";
interface Timing { directions: Direction[]; undecided: boolean }

const denial = "(?:do not|don't|never|avoid|without|no(?: need (?:to|for))?|not)";
const verb = "(?:(?:resiz|optimi[sz]|downscal)(?:e|ing)|(?:transform|compress)(?:ing)?|crop(?:ping)?)";
const photo = "(?:(?:the|some|all) )?(?:(?:original|other|incoming|stored|uploaded) )?(?:images?|photos?|thumbnails?)";
const target = "(?:" + photo + "|them|it)";
const job = "(?:image (?:transformations?|resizing|cropping|downscaling|compression|optimi[sz]ation)|(?:generat(?:e|ing) )?thumbnails?)";
const operation = `(?:${job}|${verb}(?: ${target})?)`;
const action = "(?:リサイズ|画像変換|変換|トリミング|切り抜[きくい]|縮小|圧縮|最適化|サムネイル)";
const englishOperation = new RegExp(String.raw`\b${operation}\b`);
const japaneseOperation = new RegExp(action);

function imageOperation(text: string) {
  return englishOperation.test(text) || japaneseOperation.test(text);
}

const visual = /images?|photos?|thumbnails?|jpeg|画像|写真|サムネイル/;
const pronoun = new RegExp(String.raw`\b${verb} (?:them|it)\b`);
const deniedPronoun = new RegExp(String.raw`\b${denial} ${verb} (?:them|it)\b`, "g");
const sentences = /[.!?;。！？；]/;
const connector = / (?:and|but) |、/;
const implicitJapanese = new RegExp("^ *(?:(?:保存前|アップロード前|配信時|表示時|リクエスト時)(?:には?|の)?)?" + action);

function imageAntecedent(prefix: string) {
  const clauses = prefix.split(sentences).at(-1)!.split(connector);
  // English conjunctions can leave an empty last fragment immediately before the verb.
  const subject = clauses.at(-1)!.trim() || clauses.at(-2) || "";
  return visual.test(subject);
}

/** Generic operations such as optimizing SQL belong to their own clause.
 * Only resolve a pronoun against the immediately preceding clause in the sentence. */
export function requestsImageWork(text: string) {
  return text.split(sentences).some(sentence => {
    if (visual.test(sentence) && /(?:正方形|円形)[のに]切り抜/.test(sentence)) return true;
    return sentence.split(connector).some((clause, i, clauses) => {
      if (visual.test(clauses[i - 1] ?? "") && (pronoun.test(clause) || implicitJapanese.test(clause))) return true;
      return visual.test(clause) && (imageOperation(clause) || /\bcrop(?:s|ped)\b|webp|watermark|透かし/.test(clause));
    });
  });
}

const decline = "[はがをも]?(?:不要|禁止|不可|しない(?!といけ|となら)|しません|せず|する必要はありません)";
// A second verb may take an unrelated object, such as a receipt or a manifest.
const transferred = "(?:them|it|(?:the )?(?:(?:resized|processed|converted|transformed) )?(?:images?|photos?|thumbnails?|copies|copy|results?|versions?))";
const sameTarget = String.raw`(?=$|[,;:]| (?:${transferred}|to|in|into|on|at|and)\b)`;
const storageTime = "(?:before|during|on|at) (?:upload|storage|ingest|(?:uploading|storing|saving|writing)" + sameTarget + ")";
const directions = [
  ["upload", storageTime, "(?:保存前|アップロード前|アップロード時)"],
  ["delivery", "(?:on demand|(?:at|on|during) delivery)", "(?:配信時|表示時|リクエスト時)"],
] as const;
const rejected = denial + " " + operation;
const exclusions = directions.map(([flow, english, japanese]) => ({
  signal: "image-" + flow,
  english: new RegExp(String.raw`\b(?:${rejected} ${english}|${english},? ${rejected})\b`, "g"),
  japanese: new RegExp(japanese + "(?:には?|の)?(?:画像を)?" + action + decline, "g"),
}));
const wholeTransform = new RegExp(String.raw`\b${denial} (?:${job}|${verb} ${photo})\b`, "g");
const japaneseTransform = new RegExp("(?:画像|写真)[をの]" + action + decline, "g");
const deniedImplicit = new RegExp("、 *" + action + decline, "g");
// Keep timing adjacent to the transformation. Another verb in the sentence can have its own order.
function englishOrder(timing: string, other: string) {
  const transform = operation + "(?: from (?:the )?(?:stored )?originals?)?";
  // A second timing phrase may share the verb, but a new action starts its own clause.
  const coordinated = `${other},? and (?:${target} )?${timing}`;
  return new RegExp(String.raw`(?:\b${transform},? (?:${timing}|${coordinated})|^ *${timing},? ${operation})\b`);
}
const transfer = "(?:and )?then (?:upload|store|save)" + sameTarget;
const beforeUpload = englishOrder("(?:" + directions[0][1] + "|" + transfer + ")", directions[1][1]);
const atDelivery = englishOrder(directions[1][1], directions[0][1]);
const japaneseOrder = (first: string, other: string) => new RegExp(first + "(?:と" + other + ")?(?:には?|の)?(?:画像を)?" + action);
const beforeUploadJa = japaneseOrder(directions[0][2], directions[1][2]);
const atDeliveryJa = japaneseOrder(directions[1][2], directions[0][2]);

/** Rejecting one order does not exclude a transform in the opposite order. */
export function maskImageExclusions(text: string, excluded: Set<string>) {
  for (const { signal, english, japanese } of exclusions) {
    const mask = () => { excluded.add(signal); return " "; };
    text = text.replace(english, mask).replace(japanese, mask);
  }
  const maskAll = () => { excluded.add("image-transformation"); return " "; };
  const explicit = text.replace(wholeTransform, maskAll).replace(japaneseTransform, maskAll);
  const masked = explicit.replace(deniedImplicit,
    (term: string, i: number) => imageAntecedent(explicit.slice(0, i)) ? "、" + maskAll() : term);
  return masked.replace(deniedPronoun, (term: string, i: number) => imageAntecedent(masked.slice(0, i)) ? maskAll() : term);
}

const usingOriginal = new RegExp(String.raw`\b(?:${operation}|thumbnails?) from (?:the )?(?:stored )?originals?\b`);
const usingOriginalJa = /(?:保存済みの?(?:原本|画像|写真)(?:を|から)|原本から)(?:直接|取得して|読み込んで)?(?:リサイズ|変換|縮小|圧縮|サムネイル)/;
const nextTransform = new RegExp(String.raw`[,;、]| (?:and|then|also|while|but) (?=${verb}\b)`);

// Commas can separate a timing modifier from its operation. Start a new step only at
// another transformation, keeping a following upload attached to the image it moves.
function transformations(sentence: string) {
  const steps: string[] = [];
  for (const part of sentence.split(nextTransform)) {
    const previous = steps.at(-1);
    if (!previous || (imageOperation(previous) && imageOperation(part))) steps.push(part.trim());
    else steps[steps.length - 1] = previous + ", " + part.trim();
  }
  return steps;
}

function deliveryStep(sentence: string) {
  if (atDelivery.test(sentence) || atDeliveryJa.test(sentence)) return true;
  // An original may be the input to a separate transform. Retention alone is not a delivery step.
  return transformations(sentence).some(step =>
    (usingOriginal.test(step) || usingOriginalJa.test(step)) && !uploadStep(step));
}

function uploadStep(sentence: string) {
  return beforeUpload.test(sentence) || beforeUploadJa.test(sentence) ||
    /(?:save|store) only the (?:resized|processed|converted)|(?:resized|transformed) images? (?:are )?then (?:stored|uploaded)/.test(sentence) ||
    /(?:リサイズ|変換|縮小|圧縮|トリミング)してから[^。を、]{0,15}(?:保存|アップロード)|(?:縮小|変換|圧縮)版だけを保存/.test(sentence);
}

export function imageFlow(text: string): Timing {
  const flows = new Set<Direction>();
  let undecided = false;
  for (const sentence of text.split(/[.!?。！？]/)) {
    if (!/images?|photos?|jpeg|webp|thumbnails?|画像|写真|リサイズ|サムネイル/.test(sentence)) continue;
    if (!imageOperation(sentence)) continue;
    if (/time to be determined|timing.{0,18}(?:open|unknown|undecided|tbd)|(?:時期|タイミング|処理順).{0,8}(?:未定|未確定|未決定)/.test(sentence)) undecided = true;
    if (uploadStep(sentence)) flows.add("upload");
    if (deliveryStep(sentence)) flows.add("delivery");
  }
  return { directions: [...flows], undecided };
}

export function imageLimits(parts: { imageFlow: Timing; excluded: string[] }[]) {
  const excluded = new Set(parts.flatMap(p => p.excluded));
  const allowed = (d: Direction) => !excluded.has("image-" + d);
  const combined = {
    directions: [...new Set(parts.flatMap(p => p.imageFlow.directions).filter(allowed))],
    undecided: parts.some(p => p.imageFlow.undecided),
  };
  const inherited = !combined.undecided && combined.directions.length === 1 ? combined.directions : [];
  function role(timing: Timing): Timing {
    if (timing.undecided || timing.directions.length) return { ...timing, directions: timing.directions.filter(allowed) };
    return { directions: inherited, undecided: false };
  }
  return { combined, role, prohibited: !allowed("upload") && !allowed("delivery") };
}
