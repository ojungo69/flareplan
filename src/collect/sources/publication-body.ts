import sax from "sax";
import { markdownLines, toPlainText } from "./markdown.ts";

export const BODY_LIMIT = 16_000;
export const BODY_INPUT_LIMIT = 128 * 1024;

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
  const plain = text.replace(/\s+/gu, " ").trimStart();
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

const footer = /^(?:Discuss Online|## Related tags|## Subscribe to receive notifications of new posts)$/;
const leadingLink = /^!?\[[^\]\n]{0,600}\]\(\S*\)$/;

function articleLines(input: string, title: string): { paragraphs: string[]; ended: boolean } {
  const lines = Array.from(markdownLines(input), ({ line, code }) => code ? "" : line.trim());
  const heading = lines.findIndex(line => line.startsWith("# ") && toPlainText(line.slice(2)).trim() === title.trim());
  const paragraphs: string[] = [];
  for (const line of lines.slice(heading + 1)) {
    if (footer.test(line)) return { paragraphs, ended: true };
    if (!line || (!paragraphs.length && leadingLink.test(line))) continue;
    paragraphs.push(line.replace(/^#{1,6}\s+/, ""));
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
