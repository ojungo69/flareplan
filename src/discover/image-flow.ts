type Direction = "upload" | "delivery";
type ImageFlow = Direction | "mixed";

const denial = "(?:do not|don't|never|avoid|without|no(?: need to)?|not)";
const verb = "(?:resiz(?:e|ing)|transform(?:ing)?|optimiz(?:e|ing)|crop(?:ping)?)";
const operation = `(?:image (?:transformations?|resizing|cropping)|${verb}(?: (?:the |original )?(?:images?|photos?|thumbnails?|them))?)`;
const action = "(?:リサイズ|画像変換|変換|トリミング|縮小|圧縮)";
const decline = "(?:は|が|を|も)?(?:不要|禁止|不可|しない|しません|せず|する必要はありません)";
const directions = [
  ["upload", "(?:before|during|on|at) (?:upload(?:ing)?|storage|saving|ingest)", "(?:保存前|アップロード前|アップロード時)"],
  ["delivery", "(?:on demand|(?:at|on|during) delivery)", "(?:配信時|表示時|リクエスト時)"],
] as const;
const exclusions = directions.map(([flow, english, japanese]) => ({
  signal: "image-" + flow,
  english: new RegExp(String.raw`\b${denial} ${operation} ${english}\b`, "g"),
  japanese: new RegExp(japanese + "(?:には?|の)?(?:画像を)?" + action + decline, "g"),
}));

/** Rejecting one order does not exclude a transform in the opposite order. */
export function maskImageExclusions(text: string, excluded: Set<string>) {
  for (const { signal, english, japanese } of exclusions) {
    const mask = () => { excluded.add(signal); return " "; };
    text = text.replace(english, mask).replace(japanese, mask);
  }
  return text;
}

function commonFlow(flows: Set<Direction>): ImageFlow | undefined {
  if (flows.size > 1) return "mixed";
  return flows.values().next().value;
}

export function imageFlow(text: string) {
  const flows = new Set<Direction>();
  for (const sentence of text.split(/[.!?。！？]/)) {
    if (!/images?|photos?|jpeg|webp|thumbnails?|画像|写真|リサイズ|サムネイル/.test(sentence)) continue;
    if (!/resiz|transform|optimiz|crop|thumbnail|リサイズ|変換|縮小|圧縮|サムネイル/.test(sentence)) continue;
    if (/(?:before|then) (?:upload|sav|stor|writ)|(?:save|store) only the (?:resized|processed|converted)/.test(sentence) ||
      /(?:リサイズ|変換|縮小|圧縮|トリミング)してから.{0,15}(?:保存|アップロード)|(?:保存|アップロード)前に|(?:縮小|変換|圧縮)版だけを保存/.test(sentence)) flows.add("upload");
    if (/on demand|on delivery|stored originals?|from originals?|配信時|保存済み/.test(sentence)) flows.add("delivery");
  }
  return commonFlow(flows);
}

export function imageLimits(parts: { imageFlow?: ImageFlow; excluded: string[] }[]) {
  const excluded = new Set(parts.flatMap(p => p.excluded));
  const blocked = (flow: Direction) => excluded.has("image-" + flow);
  const allowed = (flow: ImageFlow | undefined) => directions.map(([direction]) => direction)
    .filter(d => (d === flow || flow === "mixed") && !blocked(d));
  const combined = commonFlow(new Set(parts.flatMap(part => allowed(part.imageFlow))));
  const inherited = combined === "mixed" ? undefined : combined;
  const role = (flow?: ImageFlow) => flow ? commonFlow(new Set(allowed(flow))) : inherited;
  return { combined, role };
}
