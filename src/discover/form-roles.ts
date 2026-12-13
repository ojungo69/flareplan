function sendsFormTo(before: string) {
  if (!/ (?:on|to|at|by|with)$/.test(before)) return false;
  const subject = before.slice(0, before.lastIndexOf(" "))
    .replace(/ (?:handled|processed|received|hosted)$/, "")
    .replace(/ (?:stays?|remains?|runs?|goes|go|is|are|be)$/, "")
    .replace(/ continue to$/, "")
    .replace(/ (?:must|should|will|still|already)$/, "");
  return /\b(?:forms?|submissions?)(?: handler)?$/.test(subject);
}

function declinesBackend(before: string, after: string) {
  const ending = after.replace(/^(?:では?|に)/, "").replace(/^(?:処理|受付|送信|受け付け)/, "");
  return /\b(?:no|without|not using|do not use|do not have)$/.test(before) ||
    /\b(?:not|never|don't|avoid|without) (?:send|keep|post|retain|use|handle|process|receive)\b[^,]{0,44}$/.test(before) ||
    /^(?:ない|なし|しない(?!といけ|となら)|しません|は?ありません)/.test(ending);
}

// A form name may contain modifiers. Stop at conjunctions so a billing backend does not
// become the handler of an unrelated form elsewhere in the sentence.
const subject = /^(?:(?!(?:and|or|but|with|for|on|by|to) )[a-z0-9+-]+ ){0,4}(?:forms?|submissions?)\b/;
const predicate = /^(?:handles?|receives?|process(?:es)?|accepts?) /;
const formVerb = "(?:受付|処理|受け付け)(?!しない(?!といけ|となら)|しません|ない|ません)";
// The object of 処理 must be the form or its submission. フォームのスパム処理 is a separate job.
const submission = "フォーム(?:の?(?:送信(?:内容|データ|先)?|入力(?:内容|データ)))?";
const japaneseHandler = new RegExp(submission + "[をのは]?" + formVerb);
const receives = new RegExp("^[でがは][^。、]{0,16}" + japaneseHandler.source);
const sentForm = new RegExp("(?:" + submission + "|送信先)[をはのが]?$");
const recipient = new RegExp("^(?:に送信|で" + formVerb + ")");

export function wantsFormHandler(text: string) {
  return /form handler|handle form submissions/.test(text) || japaneseHandler.test(text.replaceAll(" ", ""));
}

function handlesForms(before: string, after: string) {
  if (declinesBackend(before, after)) return false;
  const action = after.replace(/^(?:already|still|must|should|will) /, "").replace(/^continue to /, "");
  const handles = predicate.test(action) && subject.test(action.replace(predicate, ""));
  const keep = /\b(?:keep|use|retain)$/.test(before) && after.startsWith("for ") && subject.test(after.slice(4));
  return sendsFormTo(before) || handles || keep || receives.test(after.replaceAll(" ", "")) || /送信先[はを]$/.test(before) ||
    (sentForm.test(before.replaceAll(" ", "")) && recipient.test(after));
}

const generic = new Set([
  "our", "the", "a", "an", "all", "every", "any", "your", "web", "submitted", "serverless", "static", "existing", "for", "handling",
  "全", "全ての", "既存の", "送信された",
]);
function formName(clause: string) {
  const purpose = /\bforms? for ([a-z0-9-]+)/.exec(clause);
  if (purpose) return purpose[1]!;
  // The handler can precede the form with no spaces. Its name and particle are not part of the label.
  const subjectText = clause.replace(/(?:バックエンド|pages(?: functions)?) *[でがは]|既存の/g, " ");
  const ja = /([\p{Script=Han}ァ-ヶー][\p{Script=Han}ぁ-ゖァ-ヶー]{0,19})フォーム/u.exec(subjectText);
  if (ja) return generic.has(ja[1]!) ? "" : ja[1]!;
  const word = /\b([a-z0-9+-]+) forms?\b/.exec(clause)?.[1];
  if (!word || generic.has(word) || predicate.test(word + " ")) return "";
  return word;
}

const backend = /\b(?:external|existing|separate|our) (?:form )?backend\b|(?:外部|既存|別)の?バックエンド/g;
const pages = /\bpages(?: functions)?\b/g;

// Keep an enumeration like "contact and signup forms" in the same clause. The temporary
// grouping is local to this parser. Each name still gets an individual assignment.
function groupNames(text: string) {
  const list = /\b([a-z0-9-]+(?:, [a-z0-9-]+){0,7}),? (?:and|or) ([a-z0-9-]+)(?= forms?\b)/g;
  return text.replace(list, (match: string, first: string, last: string) => {
    const names = [...first.split(", "), last];
    if (names.some(word => generic.has(word) || predicate.test(word + " "))) return match;
    return names.join("+");
  });
}

function assignments(text: string, handler: RegExp) {
  const forms = new Set<string>();
  for (const clause of text.split(/[.,!?;。！？、；]| (?:and|but|while) /)) {
    for (const hit of clause.matchAll(handler)) {
      const before = clause.slice(0, hit.index).trimEnd().replace(/ (?:an?|the|our)$/, "");
      const after = clause.slice(hit.index + hit[0].length).trimStart();
      if (handlesForms(before, after)) {
        for (const name of formName(clause).split("+")) forms.add(name);
      }
    }
  }
  return forms;
}

/** A named Pages task can coexist with a different form handled elsewhere. An unnamed
 * external handler remains authoritative if the two jobs cannot be distinguished. */
export function formPolicy(parts: string[]) {
  const grouped = parts.map(groupNames);
  const external = assignments(grouped.join(". "), backend);
  const local = grouped.map(text => assignments(text, pages));
  const explicitRoles = new Set(local.slice(1).flatMap(names => [...names]));
  const distinct = new Set(local.flatMap(names => [...names]).filter(name => name && !external.has(name)));
  // An unnamed role may describe a single Pages job in the original request. Never
  // transfer an assignment that belongs to another explicitly named role.
  const unmatched = [...distinct].filter(name => !explicitRoles.has(name));
  return parts.map((text, index) => {
    const names = [...local[index]!];
    const label = formName(text);
    const inferred = !label && unmatched.length === 1 && wantsFormHandler(text);
    const eligible = (name: string) => !external.size || (!external.has("") && distinct.has(name));
    const assigned = names.map(name => name || (inferred ? unmatched[0]! : ""));
    const handlesOnPages = assigned.some(eligible) || (inferred && eligible(unmatched[0]!));
    const formConflict = assigned.some(name => !eligible(name));
    const ambiguous = external.has("") || !distinct.size;
    const different = label ? !distinct.has(label) : unmatched.length !== 1;
    const externalHandler = external.size > 0 && !handlesOnPages && (ambiguous || different);
    return { handlesOnPages, externalHandler, formConflict };
  });
}
