import { guessCapabilities } from "./lexicon.ts";

const moveTo = /\b(?:mov(?:e|ing)|migrat(?:e|ing|ion)|switch(?:ing)?)\b[^.!?;]{0,50}?\bto (?:an? )?(?:relational database|sql)\b/;
const migration = new RegExp(moveTo.source + String.raw`|\b(?:sql|relational database) migration\b`);
const japanese = /(?:sql|リレーショナル(?:データベース|db)?) *[にへ]の?(?:移行|変更|移す)/;
const migrationEn = new RegExp(migration.source, "g");
const migrationJa = new RegExp(japanese.source, "g");

// A question can coordinate several choices. New instructions in the same sentence
// have their own force, even when the earlier move was optional.
function confirmedMoves(sentence: string) {
  const question = /\b(?:(?:should|could|would|do|must) (?:we|i)\b|(?:whether|worth|benefit|advantage)\b|(?:would|could) $)/;
  const newClause = /\b(?:but|however)\b|(?:,|\b(?:and|given that|because|since)) (?:we|i) (?:must|shall|will|have to)\b/;
  const joined = /^[, ]*(?:(?:and|or) (?:then |also )?)?$/;
  let end = 0;
  let considering = false;
  return sentence.replace(migrationEn, (term: string, index: number) => {
    const before = sentence.slice(end, index);
    // "Whether we must move" asks a question. Only a new clause can establish a separate duty.
    const local = before.split(newClause).at(-1)!;
    considering = question.test(local) || /^ *is (?:an? |the )?$/.test(local) || (considering && joined.test(before));
    end = index + term.length;
    return considering ? "" : term;
  });
}

// A question about replacing a known lookup is not a requirement to keep two databases.
// Keep the wording for product discovery and remove only the proposed migration from the
// capabilities the design has to cover. Independent SQL work still counts.
function migrationIntent(text: string) {
  if (!migration.test(text) && !japanese.test(text)) return { kind: "none", text };
  const considering = /^(?:すべき|した方|べき|(?:する|は|が)?(?:利点|メリット|価値|必要(?:ですか|でしょうか|か)))/;
  const rest = text.split(/[.!?;。！？；]/).map(confirmedMoves).map(s =>
    s.replace(migrationJa, (term: string, i: number) => considering.test(s.slice(i + term.length)) ? "" : term));
  const other = rest.join(". ");
  if (rest.some(s => migration.test(s) || japanese.test(s))) return { kind: "move", text: other };
  const separateSql = /\bjoins?\b|\bsqlite\b|結合/.test(other) ||
    guessCapabilities(other).some(hit => hit.capability === "sql-relational");
  return { kind: separateSql ? "independent" : "compare", text: other };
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

function withoutRefusals(text: string) {
  const english = text.replace(migrationEn, (term: string, i: number) => {
    const before = text.slice(Math.max(0, i - 60), i).replace(/\b(?:an?|the) $/, "")
      .replace(/\b(?:want|plans?|planning|intend|need) (?:to|for) $/, "");
    return /\b(?:not|no|never|don't|avoid|without) $/.test(before) ? " " : term;
  });
  return english.replace(migrationJa, (term: string, i: number) => {
    const after = english.slice(i + term.length);
    return /^(?:しない(?!といけ|となら)|しません|せず|は?不要|(?:する)?予定はありません)/.test(after) ? " " : term;
  });
}

const store = /\b(?:kv|key[ -]value)\b/;
const statements = (text: string) => text.split(/[.,!?;。！？；、]| (?:and|but) /);

function scopeOf(text: string) {
  const caps = new Set(guessCapabilities(text).map(hit => hit.capability));
  checkFreshness(caps, text);
  const lookup = store.test(text) || /\b(?:cache|same key)\b|キャッシュ|同じキー/.test(text);
  const database = /\b(?:sql|d1|database)\b|データベース/.test(text);
  const distinctJob = /\b(?:independent|separate) (?:[a-z-]+ ){0,2}(?:jobs?|tasks?|cache|work|process|operation)\b/;
  const separate = distinctJob.test(text) || /\b(?:cache|kv) is independent\b/.test(text) ||
    /\b(?:independently|separately)\b|(?:別の|独立)[^。、]{0,16}(?:処理|ジョブ|キャッシュ)/.test(text);
  return { caps, lookup, database, separate };
}

const sharing = /\b(?:sync(?!hronous)[a-z]*|replicat[a-z]*|mirror[a-z]*)\b/;
const sharingDenial = /\b(?:not|never|don't|without|avoid|no) (?:need to )?/;
const sharedRecords = /(?:the )?same (?:keys?|data|records?)/;
const sharedTarget = "(?: (?:both stores|rows?|records?|data|" + sharedRecords.source + "))?";
const sharingDestination = /(?: (?:to|into) (?:kv|sql|d1)\b)?/;
const declinedSharing = new RegExp(sharingDenial.source + sharing.source + sharedTarget + sharingDestination.source, "g");

function requestedSharing(clause: string) {
  // Match only the declined operation. A later verb in the same clause may require shared state.
  return clause.replace(declinedSharing, " ")
    .replace(/(?<!非)同期[はを]?(?:しない(?!といけ|となら)|しません|不要|せず)/g, " ");
}

function sharedState(text: string) {
  const same = /\b(?:both stores|same (?:keys?|data|records?)|these reads)\b/.test(text);
  return sharing.test(text) || same || /(?<!非)同期|同じ(?:データ|キー|レコード)|両方のストア/.test(text);
}

// An unqualified guarantee might belong to the lookup. Only separate it when the
// independent jobs are identified and each conflicting requirement names the other store.
export function separateDatabaseWork(parts: string[], guarantees: string[]) {
  const positive = parts.flatMap(text => text.split(/[.;!?。！？；、]/)).map(requestedSharing);
  if (positive.some(sharedState)) return false;
  const scopes = positive.map(scopeOf);
  if (!scopes.some(s => s.separate && (s.lookup || s.database))) return false;
  return guarantees.every(id => {
    const mentions = scopes.filter(s => s.caps.has(id));
    return mentions.length > 0 && mentions.every(s => s.database && !s.lookup);
  });
}

function retainsStore(clause: string) {
  const requested = clause.replace(/\b(?:not|no longer|never|don't) (?:want to )?(?:keep|retain|continue using|stay on)\b/g, " ")
    .replace(/(?:維持|継続)(?:しない|しません|せず)|残さない/g, " ");
  return store.test(clause) && /\b(?:keep|retain|continue using|stay on)\b|残[すし]|維持|継続/.test(requested);
}

function includesLookup(move: string, source: string) {
  const object = move.slice(move.indexOf(" ") + 1, move.lastIndexOf(" to "))
    .replace(/(?:^| )from (?:(?:the|our|existing|workers) ){0,3}kv(?: store)?$/, "")
    .replace(/^(?:the|our) /, "");
  if (!object || store.test(object) || /\b(?:these|those|this|that|it|them|lookups?)\b/.test(object)) return true;
  return object.split(/, | and /).some(name => source.includes(name));
}

const allMoves = new RegExp(moveTo.source, "g");
function keptLookup(text: string) {
  const clauses = statements(text);
  if (clauses.some(retainsStore)) return true;
  // An explicit migration source outranks a previously mentioned store. A move of
  // different named records can coexist with an independently described lookup.
  const moves = Array.from(text.matchAll(allMoves), match => match[0]);
  if (!moves.length) return false;
  return clauses.some(s => !migration.test(s) && store.test(s) &&
    /\b(?:reads?|lookups?|by key|cache|store)\b/.test(s) && !moves.some(move => includesLookup(move, s)));
}

function checkLookup(caps: Set<string>, text: string, compare: Set<string>) {
  if (!/\bkv\b/.test(text) && !caps.has("key-value")) return;
  const rest = withoutRefusals(text);
  if (rest !== text && !guessCapabilities(rest).some(hit => hit.capability === "sql-relational")) caps.delete("sql-relational");
  const intent = caps.has("sql-relational") ? migrationIntent(rest) : { kind: "none", text: rest };
  if (intent.kind === "none") {
    const clauses = text.split(/[.!?;。！？；]/);
    const read = clauses.some(s => store.test(s) && /\b(?:reads?|lookups?|keys?)\b|読み取|キー/.test(s));
    if (!read && !(caps.has("sql-relational") && clauses.some(retainsStore))) return;
  }
  if (intent.kind === "move" && !keptLookup(intent.text)) {
    // The existing lookup is the source of a migration. A separate role can still require it.
    caps.delete("key-value");
    return;
  }
  caps.add("key-value");
  if (intent.kind === "compare") {
    caps.delete("sql-relational");
    compare.add("sql-relational");
  }
}

const scheduled = (s: string) => /\bdaily job\b|毎日の定期処理/.test(s) ||
  guessCapabilities(s).some(hit => hit.capability === "scheduled-execution");

const expiryModifiers = new Set(["the", "old", "expired", "temporary", "stored", "r2", "these", "those"]);
function handlesExpiry(purpose: string) {
  const verb = /^(?:expire|delet(?:e|ing)|remove|clean up|scan) /;
  if (!verb.test(purpose)) return false;
  const target = purpose.replace(verb, "")
    .replace(/ (?:in|from) (?:the |our )?(?:same |r2 )?bucket$/, "")
    .replace(/ by age$/, "");
  const words = target.split(" ");
  const noun = words.pop() ?? "";
  return /^(?:objects?|files?|blobs?|buckets?|them|it)$/.test(noun) && words.every(word => expiryModifiers.has(word));
}

function separatePurpose(clause: string, caps: Set<string>) {
  const purpose = /\b(?:scheduled (?:job|task)|cron job|nightly scan) (?:to|for) (.+)/.exec(clause)?.[1]?.trim();
  if (!purpose) return /別[にの]|単独/.test(clause);
  if (caps.has("object-lifecycle") && handlesExpiry(purpose)) return false;
  if (caps.has("object-event-notifications") && /^poll (?:the |our )?(?:r2 )?bucket$/.test(purpose)) return false;
  return !(caps.has("durable-multistep-execution") && /^poll for (?:an? )?approval$/.test(purpose));
}

// Preserve the whole purpose following a single schedule. Split only when another
// clause mentions its own timing, so one rejected schedule cannot mask another.
function schedules(sentence: string) {
  if (!scheduled(sentence)) return [];
  const parts = sentence.split(/[、,]| (?:and|but|also) | (?=without )/).filter(scheduled);
  return parts.length > 1 ? parts : [sentence];
}

function scheduleIntent(clause: string, caps: Set<string>) {
  const declined = /\b(?:no|avoid|without|stop|never|don't|do not) (?:(?:run|running|add|need|need for) )?(?:a )?(?:cron|daily|nightly|scheduled|periodic)/;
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
  const intents = text.split(/[.!?;。！？；]/).flatMap(schedules).map(c => scheduleIntent(c, caps));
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
