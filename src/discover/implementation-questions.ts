import { guessCapabilities } from "./lexicon.ts";

const migration = /\b(?:mov(?:e|ing)|migrat(?:e|ing|ion)|switch(?:ing)?)\b[^.?;]{0,50}\bto (?:an? )?(?:relational database|sql)\b/;
const japanese = /(?:sql|リレーショナル(?:データベース|db)?) *に(?:移行|変更|移す)/;

// A question about replacing a known lookup is not a requirement to keep two databases.
// Keep the wording for product discovery and remove only the proposed migration from the
// capabilities the design has to cover. Independent SQL work still counts.
function migrationIntent(text: string) {
  if (!migration.test(text) && !japanese.test(text)) return "none";
  const question = /\b(?:(?:should|could|would|do) (?:we|i)\b|(?:worth|benefit|advantage)\b|(?:would|could) $)/;
  const considering = /^(?:すべき|した方|べき|(?:する)?(?:利点|メリット|必要|価値))/;
  const clauses = text.split(/[.!?;。！？；]/);
  const rest = clauses.map(s => {
    const start = s.search(migration);
    if (start >= 0 && question.test(s.slice(0, start))) return s.replace(migration, "");
    return s.replace(japanese, (term: string, i: number) => considering.test(s.slice(i + term.length)) ? "" : term);
  });
  if (rest.every((s, i) => s === clauses[i])) return "move";
  const other = rest.join(" ");
  const separateSql = /\bjoins?\b|\bsqlite\b|結合/.test(other) ||
    guessCapabilities(other).some(hit => hit.capability === "sql-relational");
  return separateSql ? "independent" : "compare";
}

function checkFreshness(caps: Set<string>, text: string) {
  if (!caps.has("strong-consistency")) return;
  const explicit = text
    .replaceAll(/\b(?:can|may|will) (?:accept|allow|tolerate) stale reads?\b/g, " ")
    .replaceAll(/\bstale reads? (?:are|is) (?:acceptable|fine|allowed|ok)\b/g, " ")
    .replaceAll(/\b(?:no(?: need for)?|don't need|do not need) strong consistency\b/g, " ")
    .replaceAll(/\bstrong consistency is (?:unnecessary|not required|not needed)\b/g, " ")
    .replaceAll(/強い整合性[はが]?(?:不要|必要(?:ない|ありません))/g, " ")
    .replaceAll(/古い値を読んでも(?:よい|良い|いい|構わない|構いません|問題ない)/g, " ");
  if (explicit !== text && !guessCapabilities(explicit).some(c => c.capability === "strong-consistency")) {
    caps.delete("strong-consistency");
  }
}

const migrationEn = new RegExp(migration.source, "g");
const migrationJa = new RegExp(japanese.source, "g");
function withoutRefusals(text: string) {
  const english = text.replace(migrationEn, (term: string, i: number) => {
    const before = text.slice(Math.max(0, i - 40), i);
    return /\b(?:not|no|never|don't|avoid|without) (?:want to )?$/.test(before) ? " " : term;
  });
  return english.replace(migrationJa, (term: string, i: number) => {
    const after = english.slice(i + term.length);
    return /^(?:しない(?!といけ|となら)|しません|せず|は?不要|(?:する)?予定はありません)/.test(after) ? " " : term;
  });
}

function checkLookup(caps: Set<string>, text: string, compare: Set<string>) {
  if (!/\bkv\b/.test(text) && !caps.has("key-value")) return;
  const rest = withoutRefusals(text);
  if (rest !== text && !guessCapabilities(rest).some(hit => hit.capability === "sql-relational")) caps.delete("sql-relational");
  const intent = caps.has("sql-relational") ? migrationIntent(rest) : "none";
  if (intent === "none" && !/\b(?:reads?|lookups?|keys?)\b|読み取|キー/.test(text)) return;
  if (intent === "move") {
    // The existing lookup is the source of a migration. A separate role can still require it.
    caps.delete("key-value");
    return;
  }
  caps.add("key-value");
  if (intent === "compare") {
    caps.delete("sql-relational");
    compare.add("sql-relational");
  }
}

const scheduled = (s: string) => /\bdaily job\b|毎日の定期処理/.test(s) ||
  guessCapabilities(s).some(hit => hit.capability === "scheduled-execution");

function separatePurpose(clause: string, caps: Set<string>) {
  const purpose = /\b(?:scheduled (?:job|task)|cron job|nightly scan) (?:to|for) (.+)/.exec(clause)?.[1];
  if (!purpose) return /別[にの]|単独/.test(clause);
  if (caps.has("object-lifecycle") && /\b(?:expire|delet(?:e|ing)|remove|clean up|scan)\b/.test(purpose)) return false;
  return !/\bpoll(?:ing)?\b/.test(purpose);
}

function scheduleIntent(clause: string, caps: Set<string>) {
  const declined = /\b(?:no|avoid|without|stop|never|don't|do not) (?:(?:running|add|need|need for) )?(?:a )?(?:cron|daily|nightly|scheduled|periodic)/;
  const declinedJa = /(?:毎晩|定期)[^。！？]{0,24}(?:不要|せず|やめ|避け|なし|余裕がない|したくない)/;
  if (declined.test(clause) || declinedJa.test(clause)) return "declined";
  // A separate invoice or report still needs its own schedule. Only demote a generic
  // question about whether the other operation requires periodic work.
  if (separatePurpose(clause, caps)) return "required";
  if (/\b(?:do|would) (?:we|i) need\b|(?:必要|要ります)(?:ですか|でしょうか|か)/.test(clause)) return "compare";
  return "required";
}

function considerSchedule(caps: Set<string>, text: string, compare: Set<string>) {
  if (!caps.has("scheduled-execution")) return;
  const alternative = caps.has("object-lifecycle") || caps.has("object-event-notifications") ||
    caps.has("durable-multistep-execution") || caps.has("database-time-travel");
  const intents = text.split(/[.!?;。！？；、,]| (?:and|but|also) /).filter(scheduled).map(c => scheduleIntent(c, caps));
  if (!intents.length || intents.includes("required")) return;
  if (intents.includes("compare")) {
    if (!alternative) return;
    compare.add("scheduled-execution");
  }
  caps.delete("scheduled-execution");
}

function videoUploadOnly(caps: Set<string>, text: string) {
  if (!caps.has("video-streaming") || !caps.has("object-storage")) return false;
  const other = text.replaceAll(/動画を(?:\d+本)?(?:だけ)?アップロード/g, " ");
  if (other === text || /バケット|オブジェクト|原本.{0,10}保存|r2 *[にへ] *保存/.test(other)) return false;
  return !guessCapabilities(other).some(hit => hit.capability === "object-storage");
}

export function checkImplementations(caps: Set<string>, text: string, existingKV: boolean) {
  const compare = new Set<string>();
  checkFreshness(caps, text);
  considerSchedule(caps, text, compare);
  if (videoUploadOnly(caps, text)) caps.delete("object-storage");
  if (existingKV) checkLookup(caps, text, compare);
  return compare;
}
