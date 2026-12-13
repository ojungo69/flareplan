export type Direction = "upload" | "delivery";
interface Timing { directions: Direction[]; undecided: boolean }

const denial = "(?:do not|don't|never|avoid|without|no(?: need to)?|not)";
const verb = "(?:resiz(?:e|ing)|transform(?:ing)?|optimiz(?:e|ing)|crop(?:ping)?)";
const operation = `(?:image (?:transformations?|resizing|cropping)|${verb}(?: (?:the |original )?(?:images?|photos?|thumbnails?|them))?)`;
const action = "(?:リサイズ|画像変換|変換|トリミング|縮小|圧縮)";
const decline = "[はがをも]?(?:不要|禁止|不可|しない|しません|せず|する必要はありません)";
const directions = [
  ["upload", "(?:before|during|on|at) (?:upload(?:ing)?|storage|saving|ingest)", "(?:保存前|アップロード前|アップロード時)"],
  ["delivery", "(?:on demand|(?:at|on|during) delivery)", "(?:配信時|表示時|リクエスト時)"],
] as const;
const exclusions = directions.map(([flow, english, japanese]) => ({
  signal: "image-" + flow,
  english: new RegExp(String.raw`\b${denial} ${operation} ${english}\b`, "g"),
  japanese: new RegExp(japanese + "(?:には?|の)?(?:画像を)?" + action + decline, "g"),
}));
const wholeTransform = new RegExp(String.raw`\b${denial} ${verb} (?:the |original )?(?:images?|photos?|thumbnails?)\b`, "g");
const japaneseTransform = new RegExp("(?:画像|写真)[をの]" + action + decline, "g");

/** Rejecting one order does not exclude a transform in the opposite order. */
export function maskImageExclusions(text: string, excluded: Set<string>) {
  for (const { signal, english, japanese } of exclusions) {
    const mask = () => { excluded.add(signal); return " "; };
    text = text.replace(english, mask).replace(japanese, mask);
  }
  const maskAll = () => { excluded.add("image-transformation"); return " "; };
  const masked = text.replace(wholeTransform, maskAll).replace(japaneseTransform, maskAll);
  if (!/images?|photos?|thumbnails?/i.test(text)) return masked;
  return masked.replace(/\b(?:without|avoid) transforming them\b/g, maskAll);
}

function deliveryStep(sentence: string, beforeStorage: boolean) {
  if (/on demand|(?:at|on|during) delivery|配信時|表示時/.test(sentence)) return true;
  if (beforeStorage) return false;
  // Keeping an original after processing an upload says nothing about transforming it again.
  return /\bfrom (?:the )?(?:stored )?originals?\b/.test(sentence) ||
    /(?:保存済みの?(?:原本|画像|写真)(?:を|から)|原本から)(?:直接|取得して|読み込んで)?(?:リサイズ|変換|縮小|圧縮|サムネイル)/.test(sentence);
}

export function imageFlow(text: string): Timing {
  const flows = new Set<Direction>();
  let undecided = false;
  for (const sentence of text.split(/[.!?。！？]/)) {
    if (!/images?|photos?|jpeg|webp|thumbnails?|画像|写真|リサイズ|サムネイル/.test(sentence)) continue;
    if (!/resiz|transform|optimiz|crop|thumbnail|リサイズ|変換|縮小|圧縮|サムネイル/.test(sentence)) continue;
    if (/time to be determined|timing.{0,18}(?:open|unknown|undecided|tbd)|(?:時期|タイミング|処理順).{0,8}(?:未定|未確定|未決定)/.test(sentence)) undecided = true;
    const beforeStorage = /(?:before|then) (?:upload|sav|stor|writ)|(?:save|store) only the (?:resized|processed|converted)/.test(sentence) ||
      /(?:リサイズ|変換|縮小|圧縮|トリミング)してから.{0,15}(?:保存|アップロード)|(?:保存|アップロード)前に|(?:縮小|変換|圧縮)版だけを保存/.test(sentence);
    if (beforeStorage) flows.add("upload");
    if (deliveryStep(sentence, beforeStorage)) flows.add("delivery");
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
