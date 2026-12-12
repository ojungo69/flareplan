import { Lexer, type Token } from "marked";
import sax from "sax";
import { UNSAFE_CHARS } from "../../core/home-path.ts";
import { toPlainText } from "./markdown.ts";
import { redactSourceText } from "./public-text.ts";

export const BODY_LIMIT = 16_000;
export const BODY_INPUT_LIMIT = 128 * 1024;
const invisible = new RegExp(String.raw`(?![\t\n\r])[${UNSAFE_CHARS}]`, "gu");

export interface BodyText { text: string; truncated: boolean }

/** Preserve whole tokens so a clipped identifier or contact still reaches the privacy filter intact or is dropped. */
export function wholeTokenPrefix(text: string, limit: number, truncatedAtInput = false): string {
  let end = Math.min(limit, text.length);
  const cut = end < text.length ? !/\s/u.test(text[end]!) : truncatedAtInput;
  if (cut) {
    while (end > 0 && !/\s/u.test(text[end - 1]!)) end--;
  }
  return text.slice(0, end);
}

function bounded(text: string, truncated: boolean): BodyText {
  // A hidden separator can delimit a credential before removal. Search also checks the resulting visible text.
  const visible = text.search(invisible) < 0 ? text : redactSourceText(text).replace(invisible, "");
  const plain = visible.replace(/\s+/gu, " ").trimStart();
  return { text: wholeTokenPrefix(plain, BODY_LIMIT, truncated).trimEnd(), truncated: truncated || plain.length > BODY_LIMIT };
}

const hidden = new Set(["script", "style", "template", "noscript", "pre", "code", "svg", "nav", "footer", "form", "iframe", "head"]);
const voidElements = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const blocks = new Set(["p", "div", "section", "br", "li", "blockquote", "td", "tr", "figure", "h1", "h2", "h3", "h4", "h5", "h6"]);

/** RSS article content is HTML inside CDATA. Keep prose only, without interpreting markup or loading links. */
function htmlProse(markup: string): string {
  const chunks: string[] = [];
  const ignored: boolean[] = [];
  const parser = sax.parser(false, { lowercase: true, position: false });
  parser.onopentag = ({ name, attributes }) => {
    const style = typeof attributes.style === "string" ? attributes.style : "";
    const invisible = /(?:^|;)\s*(?:display\s*:\s*none|(?:content-)?visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)/i.test(style);
    const omit = ignored.at(-1) || hidden.has(name) || Object.hasOwn(attributes, "hidden") || attributes["aria-hidden"] === "true" || invisible;
    if (!voidElements.has(name)) ignored.push(omit);
    if (blocks.has(name) || omit) chunks.push(" ");
  };
  parser.onclosetag = name => {
    if (!voidElements.has(name)) ignored.pop();
    if (blocks.has(name)) chunks.push(" ");
  };
  parser.ontext = text => { if (!ignored.at(-1)) chunks.push(text); };
  parser.write("<article>" + markup + "</article>").close();
  return chunks.join("");
}

export function rssBody(markup: string, truncated: boolean): BodyText {
  return bounded(htmlProse(markup), truncated);
}

const footerHeading = /^(?:Related tags|Subscribe to receive notifications of new posts)$/;
const leadingLink = /^!?\[[^\]\n]{0,600}\]\(\S*\)$/;

/** Lists and quotes own their nested block structure. The raw HTML still goes through the RSS visibility filter. */
function* proseLines(block: Token): Generator<string> {
  switch (block.type) {
    case "list":
      for (const item of block.items) for (const child of item.tokens) yield* proseLines(child);
      break;
    case "blockquote":
      for (const child of block.tokens ?? []) yield* proseLines(child);
      break;
    case "heading": case "paragraph": case "text": case "html":
      yield* block.text.split("\n");
  }
}

function articleLines(input: string, title: string): { paragraphs: string[]; ended: boolean } {
  const blocks = new Lexer({ gfm: false }).blockTokens(input);
  const heading = blocks.findIndex(t => t.type === "heading" && t.depth === 1 && toPlainText(t.text).trim() === title.trim());
  const paragraphs: string[] = [];
  for (const block of blocks.slice(heading + 1)) {
    if (block.type === "heading" && block.depth === 2 && footerHeading.test(block.text)) return { paragraphs, ended: true };
    for (const raw of proseLines(block)) {
      const line = raw.trim();
      if (block.type === "paragraph" && line === "Discuss Online") return { paragraphs, ended: true };
      if (line && (paragraphs.length || !leadingLink.test(line))) paragraphs.push(line);
    }
  }
  return { paragraphs, ended: false };
}

/** Official Markdown sometimes places the title only in front matter and starts the body with navigation links. */
export function markdownBody(markdown: string, title: string): BodyText {
  let input = markdown.slice(0, BODY_INPUT_LIMIT).replaceAll("\r\n", "\n");
  if (input.startsWith("---\n")) {
    const end = input.indexOf("\n---\n", 3);
    if (end === -1) return { text: "", truncated: true };
    input = input.slice(end + 5);
  }
  const { paragraphs, ended } = articleLines(input, title);
  const prose = paragraphs.join("\n");
  const markup = /<\/?[a-z][\w-]*(?=[\s/>])/i.test(prose);
  const text = toPlainText(markup ? htmlProse(prose) : prose);
  return bounded(text, !ended && markdown.length > BODY_INPUT_LIMIT);
}
