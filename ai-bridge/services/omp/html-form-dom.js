// ---- HTML, as OMP's parser reads it ----

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
// Opening the key closes an open element of one of the listed names.
const CLOSED_BY_OPENING = new Map([
  ['li', ['li']],
  ['dt', ['dt', 'dd']],
  ['dd', ['dt', 'dd']],
  ['tr', ['tr']],
  ['th', ['th', 'td']],
  ['td', ['th', 'td']],
  ['option', ['option']],
  ['thead', ['thead', 'tbody', 'tfoot']],
  ['tbody', ['thead', 'tbody', 'tfoot']],
  ['tfoot', ['thead', 'tbody', 'tfoot']],
]);
// Opening one of these closes an open `<p>`.
const CLOSES_PARAGRAPH = new Set([
  'address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'header', 'hr', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul',
]);
// Elements whose content is text up to their end tag. Only the second kind has character references.
const RAW_TEXT_END = new Map([['script', /<\/script\s*>/gi], ['style', /<\/style\s*>/gi]]);
const DECODED_TEXT_END = new Map([['textarea', /<\/textarea\s*>/gi], ['title', /<\/title\s*>/gi]]);

const TAG_NAME = /[^\s/>]+/y;
const ATTRIBUTE_NAME = /[^\s=/>]+/y;
const UNQUOTED_VALUE = /[^\s>]+/y;

// The named character references OMP decodes, as `name:code point (hex)`. Any other name stays as written.
const NAMED_ENTITIES = new Map((
  'AElig:c6 Aacute:c1 Acirc:c2 Agrave:c0 Aring:c5 Atilde:c3 Auml:c4 Ccedil:c7 ETH:d0 Eacute:c9 Ecirc:ca '
  + 'Egrave:c8 Euml:cb Iacute:cd Icirc:ce Igrave:cc Iuml:cf Ntilde:d1 Oacute:d3 Ocirc:d4 Ograve:d2 '
  + 'Oslash:d8 Otilde:d5 Ouml:d6 THORN:de Uacute:da Ucirc:db Ugrave:d9 Uuml:dc Yacute:dd aacute:e1 '
  + 'acirc:e2 aelig:e6 agrave:e0 aring:e5 atilde:e3 auml:e4 amp:26 apos:27 bull:2022 brvbar:a6 ccedil:e7 '
  + 'cedil:b8 cent:a2 copy:a9 deg:b0 curren:a4 divide:f7 emsp:2003 ensp:2002 euro:20ac eacute:e9 ecirc:ea '
  + 'egrave:e8 eth:f0 euml:eb frac12:bd frac14:bc frac34:be gt:3e iacute:ed icirc:ee iexcl:a1 igrave:ec '
  + 'iquest:bf iuml:ef hellip:2026 laquo:ab ldquo:201c lsquo:2018 lt:3c mdash:2014 macr:af micro:b5 '
  + 'middot:b7 nbsp:a0 ndash:2013 ntilde:f1 oacute:f3 ocirc:f4 ograve:f2 ordf:aa ordm:ba oslash:f8 '
  + 'otilde:f5 ouml:f6 para:b6 pound:a3 plusmn:b1 quot:22 raquo:bb rdquo:201d reg:ae rsquo:2019 sect:a7 '
  + 'shy:ad szlig:df thorn:fe sup1:b9 sup2:b2 sup3:b3 thinsp:2009 times:d7 trade:2122 uacute:fa ucirc:fb '
  + 'ugrave:f9 uml:a8 uuml:fc yacute:fd yuml:ff yen:a5'
).split(' ').map((entry) => {
  const [name, hex] = entry.split(':');
  return [name, String.fromCodePoint(Number.parseInt(hex, 16))];
}));
const CHARACTER_REFERENCE = /&(#(?:x[0-9a-f]+|\d+)|[a-z][a-z0-9]+);/gi;

function decodeEntities(text) {
  if (!text.includes('&')) return text;
  return text.replace(CHARACTER_REFERENCE, (whole, body) => {
    if (body[0] !== '#') return NAMED_ENTITIES.get(body) ?? NAMED_ENTITIES.get(body.toLowerCase()) ?? whole;
    const hex = body[1].toLowerCase() === 'x';
    const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\uFFFD';
    return String.fromCodePoint(code);
  });
}

/** Index of the `>` that ends a tag, searching from `from`; a quoted `>` does not count. */
function tagEnd(html, from) {
  let quote = '';
  for (let at = from; at < html.length; at += 1) {
    const char = html[at];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return at;
    }
  }
  return html.length - 1;
}

/** @param {string} source a start tag without its angle brackets */
function parseStartTag(source) {
  let at = 0;
  const skipSpace = () => {
    while (/\s/.test(source[at] ?? '')) at += 1;
  };
  skipSpace();
  TAG_NAME.lastIndex = at;
  const name = TAG_NAME.exec(source);
  if (!name) return null;
  at += name[0].length;
  const attributes = new Map();
  let selfClosing = false;
  while (at < source.length) {
    skipSpace();
    if (source[at] === '/') {
      selfClosing = true;
      break;
    }
    ATTRIBUTE_NAME.lastIndex = at;
    const attribute = ATTRIBUTE_NAME.exec(source);
    if (!attribute) break;
    at += attribute[0].length;
    skipSpace();
    let value = '';
    if (source[at] === '=') {
      at += 1;
      skipSpace();
      const quote = source[at];
      if (quote === '"' || quote === "'") {
        const end = source.indexOf(quote, at + 1);
        value = source.slice(at + 1, end < 0 ? source.length : end);
        at = end < 0 ? source.length : end + 1;
      } else {
        UNQUOTED_VALUE.lastIndex = at;
        value = UNQUOTED_VALUE.exec(source)?.[0] ?? '';
        at += value.length;
      }
    }
    // The first of two attributes with one name wins.
    const key = attribute[0].toLowerCase();
    if (!attributes.has(key)) attributes.set(key, decodeEntities(value));
  }
  return { name: name[0].toLowerCase(), attributes, selfClosing };
}

function readUntil(html, from, end) {
  end.lastIndex = from;
  const match = end.exec(html);
  return match ? [html.slice(from, match.index), end.lastIndex] : [html.slice(from), html.length];
}

/**
 * @typedef {{ name: string, attributes: Map<string, string>, parent: HtmlElement|null,
 *   children: (HtmlElement|string)[], svg: boolean }} HtmlElement  a string child is text
 * @returns {HtmlElement} the document
 */
function parseHtml(html) {
  const root = { name: '#document', attributes: new Map(), parent: null, children: [], svg: false };
  const open = [];
  let parent = root;
  let at = 0;
  while (at < html.length) {
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html[at] !== '<') {
      const end = html.indexOf('<', at);
      const stop = end < 0 ? html.length : end;
      parent.children.push(decodeEntities(html.slice(at, stop)));
      at = stop;
      continue;
    }
    if (html.startsWith('<![CDATA[', at)) {
      const end = html.indexOf(']]>', at + 9);
      parent.children.push(html.slice(at + 9, end < 0 ? html.length : end));
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html[at + 1] === '/') {
      const end = tagEnd(html, at + 2);
      const name = html.slice(at + 2, end).trim().split(/\s/, 1)[0].toLowerCase();
      // An end tag closes the nearest open element of its name and everything inside it.
      const index = open.findLastIndex((element) => element.name === name);
      if (index >= 0) open.length = index;
      parent = open.at(-1) ?? root;
      at = end + 1;
      continue;
    }
    if (html[at + 1] === '!' || html[at + 1] === '?') {
      const end = html.indexOf('>', at + 2);
      at = end < 0 ? html.length : end + 1;
      continue;
    }
    const end = tagEnd(html, at + 1);
    const tag = parseStartTag(html.slice(at + 1, end));
    if (!tag) {
      parent.children.push('<');
      at += 1;
      continue;
    }
    const top = open.at(-1);
    if (top && ((top.name === 'p' && CLOSES_PARAGRAPH.has(tag.name)) || CLOSED_BY_OPENING.get(tag.name)?.includes(top.name))) {
      open.pop();
    }
    parent = open.at(-1) ?? root;
    const element = {
      name: tag.name,
      attributes: tag.attributes,
      parent,
      children: [],
      svg: tag.name === 'svg' || parent.svg,
    };
    parent.children.push(element);
    at = end + 1;
    if (RAW_TEXT_END.has(tag.name) && !tag.selfClosing) {
      const [text, next] = readUntil(html, at, RAW_TEXT_END.get(tag.name));
      element.children.push(text);
      at = next;
      continue;
    }
    if (!element.svg && DECODED_TEXT_END.has(tag.name) && !tag.selfClosing) {
      const [text, next] = readUntil(html, at, DECODED_TEXT_END.get(tag.name));
      if (text) element.children.push(decodeEntities(text));
      at = next;
      continue;
    }
    if (!VOID_ELEMENTS.has(tag.name) && !(element.svg && tag.selfClosing)) {
      open.push(element);
      parent = element;
    }
  }
  return root;
}

const isElement = (node) => typeof node !== 'string';
const isControl = (element) => element.name === 'input' || element.name === 'select' || element.name === 'textarea';

/** The elements below `element` that `matches` accepts, in document order. */
function descendants(element, matches, found = []) {
  for (const child of element.children) {
    if (!isElement(child)) continue;
    if (matches(child)) found.push(child);
    descendants(child, matches, found);
  }
  return found;
}

const named = (name) => (element) => element.name === name;
const controlsIn = (element) => descendants(element, isControl);

/** `element` or its nearest ancestor called `name`. */
function closest(element, name) {
  for (let at = element; at; at = at.parent) {
    if (at.name === name) return at;
  }
  return null;
}

function contains(ancestor, element) {
  for (let at = element; at; at = at.parent) {
    if (at === ancestor) return true;
  }
  return false;
}

function textContent(node) {
  return isElement(node) ? node.children.map(textContent).join('') : node;
}

export { parseHtml, isElement, isControl, descendants, named, controlsIn, closest, contains, textContent };
