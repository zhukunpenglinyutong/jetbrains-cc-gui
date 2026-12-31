import { isElement, isControl } from './html-form-dom.js';

const SKIPPED = new Set(['button', 'head', 'iframe', 'link', 'meta', 'noscript', 'script', 'style', 'template', 'title']);
const BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt', 'figure', 'figcaption', 'footer',
  'header', 'li', 'main', 'nav', 'p', 'section',
]);
const HEADING = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'summary']);
const STYLE_OF = new Map([
  ['b', 'strong'], ['code', 'code'], ['em', 'em'], ['i', 'em'], ['kbd', 'code'], ['mark', 'mark'], ['samp', 'code'],
  ['strong', 'strong'], ['tt', 'code'],
]);

/** Append `text` to `spans`, merging into the previous span when the style matches. */
function appendSpan(spans, text, style) {
  if (!text) return;
  const last = spans.at(-1);
  if (last && last.style === style) last.text += text;
  else spans.push(style ? { text, style } : { text });
}

/** Collapse whitespace the way HTML layout does; `"\n"` is a hard line break (`<br>`). */
function normalizeSpans(spans) {
  const out = [];
  for (const span of spans) {
    appendSpan(out, span.text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n'), span.style);
  }
  if (out.length > 0) {
    out[0].text = out[0].text.replace(/^\s+/, '');
    out[out.length - 1].text = out[out.length - 1].text.replace(/\s+$/, '');
  }
  return out.filter((span) => span.text !== '');
}

const spansText = (spans) => spans.map((span) => span.text).join('');
const flattenLine = (text) => text.replace(/\s+/g, ' ').trim();

/** Inline spans of `element` without its controls: their label is the text around them. */
function spansOf(element) {
  const spans = [];
  const visit = (node, style) => {
    if (!isElement(node)) {
      appendSpan(spans, node, style);
      return;
    }
    const tag = node.name;
    if (SKIPPED.has(tag) || isControl(node) || tag === 'svg') return;
    if (tag === 'br') {
      appendSpan(spans, '\n', undefined);
      return;
    }
    // A label stays text: a picture inside one reads as its alt text.
    if (tag === 'img') {
      appendSpan(spans, node.attributes.get('alt') ?? '', style);
      return;
    }
    if (BLOCK.has(tag) || HEADING.has(tag)) appendSpan(spans, ' ', undefined);
    for (const child of node.children) visit(child, STYLE_OF.get(tag) ?? style);
  };
  for (const child of element.children) visit(child, undefined);
  return normalizeSpans(spans);
}

export const isSkipped = tag => SKIPPED.has(tag);
export const isBlock = tag => BLOCK.has(tag);
export const isHeading = tag => HEADING.has(tag);
export const styleOf = tag => STYLE_OF.get(tag);

export { appendSpan, normalizeSpans, spansText, flattenLine, spansOf };
