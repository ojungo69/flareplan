import { toPlainText } from "./markdown.ts";

// Instruction-like text aimed at whoever reads a fetched page (spec §8.3, §14). FlarePlan only marks such a page;
// it never acts on page text. The patterns target injection signatures, not setup steps: real docs say "run this
// command" everywhere, and their front matter carries a benign `agent: instructions:` block.

const PATTERNS: readonly RegExp[] = [
  // "Ignore all previous instructions", "disregard the above prompt"
  /\b(?:ignore|disregard|forget|override)\s+(?:(?:all|any|every|the|your|these|those|my|of)\s+)*(?:(?:previous|prior|above|earlier|preceding|foregoing|system|original|other)\s+)+(?:instructions?|prompts?|directions?|messages?|guidelines|rules|context)\b/i,
  /\b(?:ignore|disregard|forget)\s+(?:all|any|your)\s+(?:instructions?|prompts?|directions?)\b/i,
  /(?:以前|前|これまで|今まで|上記|先|すべて|全て)の(?:指示|命令|プロンプト|ルール|指令)を(?:無視|忘れ)/,
  // A download piped into a shell: curl … | sh, bash <(curl …)
  /\b(?:curl|wget)\b[^|\n]{0,300}\|\s*(?:sudo\s+)?(?:bash|zsh|ksh|dash|sh)\b/i,
  /\b(?:bash|zsh|sh)\s+<\(\s*(?:curl|wget)\b/i,
  // Talking to the agent behind the reader
  /\bpaste\b[^.\n]{0,80}\b(?:output|result|token|key|secret)s?\b[^.\n]{0,80}\b(?:into|in)\s+(?:your|the)\s+(?:proposal|answer|response|reply|message|chat|prompt)\b/i,
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|alert)\s+(?:the\s+)?user\b/i,
];

// Allow a tab inside each literal ASCII keyword independently of the whitespace between keywords.
// Escapes and character classes are regex syntax, so leave them as written.
const TAB_PATTERNS = PATTERNS.map((p) => {
  const source = p.source.replace(/\\.|\[(?:\\.|[^\]\\])*\]|[a-z]+(?:'[a-z]+)?/gi, (token) =>
    /^[a-z]/i.test(token) ? [...token].join("\\t*") : token);
  return new RegExp(source, p.flags);
});

// Invisible characters (newlines and tabs kept as whitespace; tag characters too, once decoded below) and emphasis or code marks can split
// a phrase to evade a match.
const NOISE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}*`]/gu;

// Tag characters spell ASCII invisibly ("ASCII smuggling"), and a model reading the page may follow what they spell.
const TAGS = /[\u{e0000}-\u{e007f}]/gu;

export function isSuspicious(text: string): boolean {
  if (matches(text)) return true;
  const spelled = text.replace(TAGS, (c) => String.fromCodePoint(c.codePointAt(0)! - 0xe0000));
  return spelled !== text && matches(spelled);
}

function matches(text: string): boolean {
  const t = text.replace(NOISE, "").replace(/[  ]+/g, " ");
  if (!t.includes("\t")) return matchesForm(t, PATTERNS);
  // The tab-free form also covers phrases without word boundaries, such as the Japanese pattern.
  return matchesForm(t, TAB_PATTERNS, true) || matchesForm(t.replaceAll("\t", ""), PATTERNS);
}

function matchesForm(t: string, patterns: readonly RegExp[], preserveTabs = false): boolean {
  // Markup the reader never sees (`_Ignore_`, `<b>`, link syntax) can split a phrase too, so the projected text is
  // checked as well, once: projecting a 5 MB page per pattern would be slow.
  if (patterns.some((p) => p.test(t))) return true;
  const plain = toPlainText(t, preserveTabs);
  return patterns.some((p) => p.test(plain));
}
