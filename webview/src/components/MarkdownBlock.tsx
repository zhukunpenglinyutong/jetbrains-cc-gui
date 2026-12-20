import { marked, type Token } from 'marked';
import DOMPurify from 'dompurify';
import { memo, useMemo, useState, useRef, useEffect, useLayoutEffect } from 'react';
import { useTranslation } from 'react-i18next';
import katex from 'katex';
import markedKatex from 'marked-katex-extension';
import {
  captureRangeOffsets,
  restoreRangeOffsets,
} from '../utils/selectionOffsets';
import { useMarkdownFileLinkTooltip } from '../hooks/useMarkdownFileLinkTooltip';
import {
  decorateExistingAnchors,
  linkifyHtml,
  normalizeFileLinkHref,
} from '../utils/linkify';
import {
  getLinkifyCapabilities,
  subscribeLinkifyCapabilities,
  type LinkifyCapabilities,
} from '../utils/linkifyCapabilities';
import { useMermaidDiagrams } from './MarkdownBlock/useMermaidDiagrams';
import { useMarkdownClickHandler } from './MarkdownBlock/useMarkdownClickHandler';
import { loadLocalImages, prepareLocalImages } from './MarkdownBlock/localImages';
import { ImagePreviewOverlay } from './ImagePreviewOverlay';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import dart from 'highlight.js/lib/languages/dart';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdown from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import 'katex/dist/katex.css';
import { markedHighlight } from 'marked-highlight';
import { copyToClipboard } from '../utils/copyUtils';

const SAFE_HREF_PROTOCOL_REGEX = /^(?:https?|mailto):/i;
const FILE_URI_SCHEME_REGEX = /^file:/i;
const WINDOWS_DRIVE_PATH_REGEX = /^[A-Za-z]:[\\/]/;
const URI_SCHEME_REGEX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
let hrefSanitizerHookInstalled = false;
const LATEX_CODE_LANGUAGES = new Set(['latex', 'tex', 'math']);

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) < 0x20) {
      return true;
    }
  }
  return false;
}

function isAllowedHrefValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }

  // Reject hrefs containing C0 control characters (Tab/LF/CR/etc.). They can
  // split the scheme checks below, yet a browser strips those characters from
  // the URL and then executes the underlying scheme (e.g. `java<Tab>script:`
  // resolves to `javascript:`). See MarkdownBlock.test.tsx regression guard.
  if (containsControlCharacter(trimmed)) {
    return false;
  }

  if (WINDOWS_DRIVE_PATH_REGEX.test(trimmed)) {
    return true;
  }

  if (FILE_URI_SCHEME_REGEX.test(trimmed)) {
    return true;
  }

  if (normalizeFileLinkHref(trimmed)) {
    return true;
  }

  if (!URI_SCHEME_REGEX.test(trimmed)) {
    return true;
  }

  return SAFE_HREF_PROTOCOL_REGEX.test(trimmed);
}

function ensureSafeHrefSanitizerHook(): void {
  if (hrefSanitizerHookInstalled) {
    return;
  }

  DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (data.attrName !== 'href' || typeof data.attrValue !== 'string') {
      return;
    }

    if (isAllowedHrefValue(data.attrValue)) {
      data.forceKeepAttr = true;
      return;
    }

    data.keepAttr = false;
  });

  hrefSanitizerHookInstalled = true;
}

ensureSafeHrefSanitizerHook();

const MARKDOWN_LINK_SANITIZE_OPTIONS = {
  ALLOW_UNKNOWN_PROTOCOLS: true,
} as const;

const highlightLanguages: Array<[string, Parameters<typeof hljs.registerLanguage>[1]]> = [
  ['bash', bash],
  ['css', css],
  ['dart', dart],
  ['diff', diff],
  ['dockerfile', dockerfile],
  ['go', go],
  ['java', java],
  ['javascript', javascript],
  ['json', json],
  ['kotlin', kotlin],
  ['markdown', markdown],
  ['plaintext', plaintext],
  ['python', python],
  ['rust', rust],
  ['shell', shell],
  ['sql', sql],
  ['typescript', typescript],
  ['xml', xml],
  ['yaml', yaml],
];

highlightLanguages.forEach(([name, language]) => {
  hljs.registerLanguage(name, language);
});

hljs.registerAliases(['js', 'jsx'], { languageName: 'javascript' });
hljs.registerAliases(['ts', 'tsx'], { languageName: 'typescript' });
hljs.registerAliases(['sh', 'zsh'], { languageName: 'bash' });
hljs.registerAliases(['html', 'xhtml', 'svg'], { languageName: 'xml' });
hljs.registerAliases(['yml'], { languageName: 'yaml' });
hljs.registerAliases(['flutter'], { languageName: 'dart' });

// Configure marked to use syntax highlighting
marked.use(
  markedKatex({
    throwOnError: false,
  }),
  markedHighlight({
    highlight(code: string, lang: string) {
      // Skip syntax highlighting for mermaid code blocks
      if (lang === 'mermaid') {
        return code;
      }
      if (lang && hljs.getLanguage(lang)) {
        try {
          return hljs.highlight(code, { language: lang }).value;
        } catch {
          // Silently fall through to plain-text rendering
        }
      }
      // highlightAuto misclassifies prose like commit messages (leading "- " lines
      // score as diff deletions), so unlabeled blocks render as plain text
      return hljs.highlight(code, { language: 'plaintext' }).value;
    },
  })
);

marked.setOptions({
  breaks: false,
  gfm: true,
});

interface MarkdownBlockProps {
  content?: unknown;
  isStreaming?: boolean;
}

function safeStringifyContent(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const text = safeStringifyContent(item);
      return text ? [text] : [];
    }).join('\n');
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.text === 'string') {
      return record.text;
    }
    if (typeof record.content === 'string') {
      return record.content;
    }
    try {
      return JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * Stream-safe processing: handle unclosed code blocks and other markdown structures.
 * During streaming, code blocks may be truncated, causing markdown parsing errors.
 * This function detects and temporarily closes incomplete code blocks.
 */
function makeStreamSafe(content: string): string {
  if (!content) return content;

  let result = content;

  // Handle code blocks: detect unclosed fenced code blocks (```)
  // Track code block state using a state machine approach
  const fence = getFenceState(result);

  // If still inside a code block, append a closing fence
  if (fence.open) {
    // Indent the temporary closer into the owning list item; at column 0 marked
    // ends the item there and opens a second, empty fence.
    result = result + '\n' + ' '.repeat(fence.container) + fence.marker;
  }

  // Handle inline code: detect unclosed inline code (`)
  // Only process the last line to avoid affecting multiline structures
  const lastNewlineIndex = result.lastIndexOf('\n');
  const lastLine = lastNewlineIndex >= 0 ? result.slice(lastNewlineIndex + 1) : result;

  // Count single backticks in the last line (excluding double and triple backticks)
  const singleBacktickMatches = lastLine.match(/(?<!`)`(?!`)/g);
  if (singleBacktickMatches && singleBacktickMatches.length % 2 !== 0) {
    result = result + '`';
  }

  return result;
}

/**
 * Split markdown into top-level blocks for block-memoized streaming rendering.
 * Blocks split on blank lines, but never inside fenced code blocks (``` / ~~~)
 * or display-math blocks ($$...$$ / \[...\]), whose contents may legitimately
 * contain blank lines. During streaming every block except the last is stable,
 * so each block's rendered HTML can be memoized by its source text — per-token
 * work drops from O(document) to O(last block).
 */
function splitMarkdownBlocks(content: string): string[] {
  if (!content) return [];

  const lines = content.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let scan = createFenceScan();
  let inDisplayMath = false;
  let mathCloser = '';

  const flush = () => {
    if (current.length > 0) {
      blocks.push(current.join('\n'));
      current = [];
    }
    scan = createFenceScan();
    inDisplayMath = false;
    mathCloser = '';
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const trimmed = line.trim();

    // Code blocks (fenced or indented) own their blank lines; never split them.
    if (scan.marker || scan.indentedCode) {
      current.push(line);
      scanLine(line, scan);
      continue;
    }

    if (inDisplayMath) {
      current.push(line);
      if (trimmed === mathCloser) {
        inDisplayMath = false;
      }
      continue;
    }

    if (scanLine(line, scan)) {
      current.push(line);
      continue;
    }

    if (trimmed === '$$' || trimmed === '\\[') {
      inDisplayMath = true;
      mathCloser = trimmed === '$$' ? '$$' : '\\]';
      current.push(line);
      continue;
    }

    if (trimmed === '') {
      // A blank line inside a list item does not end that item: the following
      // content still belongs to it when it reaches any open item, not only the
      // innermost one. Splitting here would turn a fence indented 4+ spaces into
      // a top-level indented code block, which renders the backticks literally
      // and escapes the code's generics as prose.
      if (scan.containers.length > 0 && nextLineColumn(lines, index + 1) >= scan.containers[0]) {
        current.push(line);
        continue;
      }
      flush();
      continue;
    }

    current.push(line);
  }

  flush();
  return blocks;
}

/**
 * Strip paired system-internal XML tags injected by the host prompt protocol.
 */
const SYSTEM_XML_TAGS_RE =
  /<(commit_analysis|context|function_analysis|pr_analysis)>[\s\S]*?<\/\1>\n?/g;

function stripSystemTags(content: string): string {
  const result = content.replace(SYSTEM_XML_TAGS_RE, '');
  return result !== content ? result.trim() : result;
}

/**
 * Escape XML/HTML-like tags in prose text so they are rendered as literal text
 * rather than being parsed as DOM elements by the browser.
 * Matches opening <tag>, closing </tag>, self-closing <tag/>, and <!-- comments -->.
 * Does NOT touch content inside code fences (caller responsibility).
 */
const XML_TAG_RE = /<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?\/?>/g;

function escapeXmlTags(text: string): string {
  return text.replace(XML_TAG_RE, (match) =>
    match.replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  );
}

/**
 * Strip system XML tags and escape remaining XML tags only in prose segments
 * (outside fenced code blocks and inline code). Preserves code content as-is
 * so marked can handle XML tags inside code naturally (auto-escape).
 */
function splitCodeFences(content: string, trackIndentedCode = true): string[] {
  const parts: string[] = [];
  const scan = createFenceScan(trackIndentedCode);
  let start = 0;
  let offset = 0;
  let previousCode = false;
  for (const line of content.split('\n')) {
    const isCode = scanLine(line, scan);
    if (isCode !== previousCode) {
      parts.push(content.slice(start, offset));
      start = offset;
      previousCode = isCode;
    }
    offset += line.length + 1;
  }
  parts.push(content.slice(start));
  return parts;
}
const INLINE_CODE_RE = /(`[^`\n]+`)/g;
const CODEX_BLOCK_OPEN_RE = /<(oai-mem-citation|proposed_plan)>/g;

/**
 * Resolve Codex protocol blocks before Markdown splits their paragraphs and code.
 * Only prose may open a block. A proposed plan loses just its tags: its body is the plan,
 * and history has no plan card to show it. A memory citation is hidden through its closer,
 * or through EOF while the snapshot is still streaming; a finished message keeps the text
 * after an unclosed tag, so a prose mention cannot swallow the rest of the reply.
 */
function stripCodexBlocks(content: string, isStreaming: boolean): string {
  if (!content.includes('<oai-mem-citation>') && !content.includes('<proposed_plan>')) {
    return content;
  }
  const cuts: Array<[number, number]> = [];
  let hiddenUntil = 0;
  let offset = 0;

  for (const [fenceIndex, fencePart] of splitCodeFences(content).entries()) {
    if (fenceIndex % 2 === 1) {
      offset += fencePart.length;
      continue;
    }
    for (const [inlineIndex, part] of fencePart.split(INLINE_CODE_RE).entries()) {
      if (inlineIndex % 2 === 0) {
        for (const match of part.matchAll(CODEX_BLOCK_OPEN_RE)) {
          const start = offset + match.index;
          if (start < hiddenUntil) continue;
          const closer = `</${match[1]}>`;
          const closeAt = content.indexOf(closer, start + match[0].length);
          if (match[1] === 'proposed_plan') {
            cuts.push([start, start + match[0].length]);
            if (closeAt !== -1) cuts.push([closeAt, closeAt + closer.length]);
          } else if (closeAt !== -1 || isStreaming) {
            hiddenUntil = closeAt === -1 ? content.length : closeAt + closer.length;
            cuts.push([start, hiddenUntil]);
          }
        }
      }
      offset += part.length;
    }
  }

  let visible = '';
  let keptFrom = 0;
  for (const [from, to] of cuts.sort((a, b) => a[0] - b[0])) {
    if (from >= keptFrom) visible += content.slice(keptFrom, from);
    keptFrom = Math.max(keptFrom, to);
  }
  return visible + content.slice(keptFrom);
}

const DISPLAY_MATH_DELIMITER_LINE_RE = /^([ \t]*)\$\$\s*$/;
const BRACKET_MATH_DELIMITER_RE = /(?<!\\)(\\\[|\\\]|\\\(|\\\))/g;
const BRACKET_MATH_DELIMITER_MAP: Record<string, string> = {
  '\\[': '$$',
  '\\]': '$$',
  '\\(': '$',
  '\\)': '$',
};

/**
 * Normalize bracket-style math delimiters (\[...\] and \(...\)) — which many
 * models emit instead of dollar delimiters — into the $$...$$ / $...$ forms
 * that marked-katex-extension understands. Only prose segments are rewritten;
 * fenced code blocks and inline code keep their literal backslash delimiters.
 */
function normalizeBracketMathDelimiters(content: string): string {
  return splitCodeFences(content, false)
    .map((fencePart, fenceIdx) => {
      if (fenceIdx % 2 === 1) return fencePart;

      return fencePart
        .split(INLINE_CODE_RE)
        .map((inlinePart, inlineIdx) => {
          if (inlineIdx % 2 === 1) return inlinePart;
          return inlinePart.replace(
            BRACKET_MATH_DELIMITER_RE,
            (match) => BRACKET_MATH_DELIMITER_MAP[match],
          );
        })
        .join('');
    })
    .join('');
}

function normalizeIndentedDisplayMath(content: string): string {
  return splitCodeFences(content, false)
    .map((part, partIndex) => {
      if (partIndex % 2 === 1) return part;

      const lines = part.split('\n');
      let mathIndent = '';
      let inDisplayMath = false;

      return lines
        .map((line) => {
          const delimiterMatch = DISPLAY_MATH_DELIMITER_LINE_RE.exec(line);
          if (delimiterMatch) {
            if (!inDisplayMath) {
              mathIndent = delimiterMatch[1];
              inDisplayMath = true;
            } else {
              inDisplayMath = false;
            }
            return '$$';
          }

          if (inDisplayMath && mathIndent && line.startsWith(mathIndent)) {
            return line.slice(mathIndent.length);
          }

          return line;
        })
        .join('\n');
    })
    .join('');
}

function stripAndEscapeOutsideCodeBlocks(content: string): string {
  // First split by fenced code blocks
  const fenceParts = splitCodeFences(content);

  return fenceParts
    .map((fencePart, fenceIdx) => {
      // Odd indices are code fence matches — leave untouched
      if (fenceIdx % 2 === 1) return fencePart;

      // Then split by inline code within prose segments
      const inlineParts = fencePart.split(INLINE_CODE_RE);
      return inlineParts
        .map((inlinePart, inlineIdx) => {
          // Odd indices are inline code matches — leave untouched for marked to handle
          if (inlineIdx % 2 === 1) return inlinePart;
          return escapeXmlTags(stripSystemTags(inlinePart));
        })
        .join('');
    })
    .join('');
}

/** The text marked parses: math delimiters normalized, prose tags stripped and escaped. */
function prepareMarkdown(content: string): string {
  return stripAndEscapeOutsideCodeBlocks(
    normalizeIndentedDisplayMath(normalizeBracketMathDelimiters(content)),
  );
}

function isLatexCodeLanguage(language: string | null): boolean {
  return language !== null && LATEX_CODE_LANGUAGES.has(language.toLowerCase());
}

function unwrapLatexCodeBlockSource(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) {
    return '';
  }

  const displayBlockMatch = trimmed.match(/^\$\$\s*([\s\S]*?)\s*\$\$$/);
  if (displayBlockMatch) {
    return (displayBlockMatch[1] ?? '').trim();
  }

  const bracketBlockMatch = trimmed.match(/^\\\[\s*([\s\S]*?)\s*\\\]$/);
  if (bracketBlockMatch) {
    return (bracketBlockMatch[1] ?? '').trim();
  }

  const inlineParenMatch = trimmed.match(/^\\\(\s*([\s\S]*?)\s*\\\)$/);
  if (inlineParenMatch) {
    return (inlineParenMatch[1] ?? '').trim();
  }

  return trimmed;
}

function renderLatexPreviewHtml(source: string): string | null {
  const latex = unwrapLatexCodeBlockSource(source);
  if (!latex) {
    return null;
  }

  try {
    const rendered = katex.renderToString(latex, {
      displayMode: true,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
    return rendered.includes('katex-error') ? null : rendered;
  } catch {
    return null;
  }
}

/**
 * Full markdown pipeline for a single top-level block: marked + DOMPurify +
 * LaTeX previews + copy buttons + linkify. This is the ONLY renderer — used
 * both during streaming (per memoized block) and after — so streaming output
 * and final output are identical by construction.
 */
function renderFullMarkdownHtml(
  content: string,
  linkifyCapabilities: LinkifyCapabilities,
  copySuccessText: string,
  copyCodeTitle: string,
): string {
  try {
    // Strip system-internal XML tags and escape remaining XML tags outside code blocks
    // (mirrors CLI's stripPromptXMLTags + html token discard)
    const parsed = marked.parse(prepareMarkdown(content));
    const sanitized = DOMPurify.sanitize(
      typeof parsed === 'string' ? parsed : String(parsed),
      {
        ...MARKDOWN_LINK_SANITIZE_OPTIONS,
        ADD_ATTR: ['class', 'data-lang', 'data-copy-success', 'data-copy-title'],
      }
    );
    const rawHtml = sanitized.trim();

    if (typeof window === 'undefined' || !rawHtml) {
      return rawHtml;
    }

    const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
    const pres = doc.querySelectorAll('pre');

    pres.forEach((pre) => {
      const code = pre.querySelector('code');
      const languageTag = code ? (code.className.match(/language-([\w-]+)/i)?.[1] ?? null) : null;
      if (!isLatexCodeLanguage(languageTag)) {
        return;
      }

      const previewHtml = renderLatexPreviewHtml(code?.textContent ?? '');
      if (!previewHtml) {
        return;
      }

      const wrapper = doc.createElement('div');
      wrapper.className = 'code-block-wrapper latex-code-block-wrapper';
      pre.parentNode?.insertBefore(wrapper, pre);

      const preview = doc.createElement('div');
      preview.className = 'latex-code-block-preview';
      preview.innerHTML = previewHtml;

      wrapper.appendChild(preview);
      wrapper.appendChild(pre);
      pre.style.display = 'none';
    });

    decorateExistingAnchors(doc.body);

    // Code and math stay LTR even inside an RTL block: operators, punctuation
    // and diff markers must not mirror. The attribute (not just CSS) also makes
    // the block's dir="auto" skip them, so a Persian sentence that opens with
    // `npm install` or $x$ is still detected as RTL.
    doc.querySelectorAll('pre, code, .katex').forEach((el) => el.setAttribute('dir', 'ltr'));

    pres.forEach((pre) => {
      const parent = pre.parentElement;
      if (parent && parent.classList.contains('code-block-wrapper')) {
        return;
      }

      const wrapper = doc.createElement('div');
      wrapper.className = 'code-block-wrapper';

      pre.parentNode?.insertBefore(wrapper, pre);
      wrapper.appendChild(pre);

      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'copy-code-btn';
      btn.title = copyCodeTitle;
      btn.setAttribute('aria-label', copyCodeTitle);

      const iconSpan = doc.createElement('span');
      iconSpan.className = 'copy-icon';
      iconSpan.innerHTML = copyIconSvg;

      const tooltipSpan = doc.createElement('span');
      tooltipSpan.className = 'copy-tooltip';
      tooltipSpan.textContent = copySuccessText;

      btn.appendChild(iconSpan);
      btn.appendChild(tooltipSpan);

      wrapper.appendChild(btn);
    });

    linkifyHtml(doc.body, linkifyCapabilities);
    // A path or URL can start an RTL sentence. Keep authored link labels in the prose.
    doc.querySelectorAll('a[data-linkify]').forEach((anchor) => {
      if (anchor.textContent === anchor.getAttribute('href')) anchor.setAttribute('dir', 'ltr');
    });

    // One streaming block can contain several independent Markdown elements.
    // Leave nested prose visible to dir=auto on its list item, quote or table
    // so markers, borders and columns follow the first text inside them.
    doc.body.querySelectorAll(':scope > :is(p, h1, h2, h3, h4, h5, h6), li, blockquote, table')
      .forEach((el) => el.setAttribute('dir', 'auto'));
    if (rawHtml.includes('<img')) prepareLocalImages(doc);

    return doc.body.innerHTML.trim();
  } catch (e) {
    // If marked/DOMPurify throws, never return raw `content` to
    // dangerouslySetInnerHTML — escape HTML special chars so any malicious
    // payload renders as literal text instead of executable markup.
    if (typeof console !== 'undefined' && console.error) {
      console.error('[MarkdownBlock] Render failed, falling back to escaped text:', e);
    }
    return content.replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case '&': return '&amp;';
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '"': return '&quot;';
        case "'": return '&#39;';
        default: return ch;
      }
    });
  }
}

interface BlockSectionProps {
  source: string;
  isStreamingTail: boolean;
  linkifyCapabilities: LinkifyCapabilities;
  copySuccessText: string;
  copyCodeTitle: string;
  containerRef: React.RefObject<HTMLDivElement | null>;
}

const TAB_WIDTH = 4;
const LIST_MARKER_RE = /^([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;
const FENCE_LINE_RE = /^(`{3,}|~{3,})(.*)$/;
/**
 * Heading, quote and rule lines end a list item instead of continuing it lazily,
 * as in marked. HTML starts are left out: tags are escaped before marked parses.
 */
const ITEM_END_RE = /^(?:#|>|([-*_])(?:[ \t]*\1){2,}[ \t]*$)/;

/** Visual column of a line's first non-whitespace character, tabs advancing to the next four-column stop. */
function leadingColumn(line: string): number {
  let column = 0;
  for (let index = 0; index < line.length; index++) {
    const ch = line[index];
    if (ch === ' ') {
      column += 1;
    } else if (ch === '\t') {
      column += TAB_WIDTH - (column % TAB_WIDTH);
    } else {
      break;
    }
  }
  return column;
}

/** Line text without its leading spaces and tabs. */
function lineContent(line: string): string {
  let index = 0;
  while (index < line.length && (line[index] === ' ' || line[index] === '\t')) {
    index += 1;
  }
  return line.slice(index);
}

/** Width in columns of a whitespace run that starts at `startColumn`, tabs included. */
function columnWidth(whitespace: string, startColumn: number): number {
  let column = startColumn;
  let width = 0;
  for (const ch of whitespace) {
    const advance = ch === '\t' ? TAB_WIDTH - (column % TAB_WIDTH) : 1;
    column += advance;
    width += advance;
  }
  return width;
}

/**
 * Column of the next non-blank line at or after `from`, or -1 when only blank
 * lines remain.
 */
function nextLineColumn(lines: string[], from: number): number {
  for (let index = from; index < lines.length; index++) {
    if (lines[index].trim() !== '') {
      return leadingColumn(lines[index]);
    }
  }
  return -1;
}

interface FenceScan {
  /** Open fence marker, '' when no fence is open. */
  marker: string;
  /** Content column of the list item that owns the open fence. */
  fenceContainer: number;
  /** Content columns of the active list items, outermost first. */
  containers: number[];
  /** Whether the innermost list item still has an open paragraph (lazy continuations). */
  paragraphOpen: boolean;
  /** Whether the previous lines belong to an indented code block. */
  indentedCode: boolean;
  /**
   * Whether indented code blocks are tracked as code. The escape pass needs them
   * protected, while the math normalizers must keep treating indented LaTeX as
   * prose (assistant history emits it that way).
   */
  trackIndentedCode: boolean;
}

/** Fresh scan state for one document or block. */
function createFenceScan(trackIndentedCode = true): FenceScan {
  return {
    marker: '',
    fenceContainer: 0,
    containers: [],
    paragraphOpen: false,
    indentedCode: false,
    trackIndentedCode,
  };
}

/** Content column the line is measured against: innermost list item, or the document. */
function containerColumn(scan: FenceScan): number {
  return scan.containers.length > 0 ? scan.containers[scan.containers.length - 1] : 0;
}

/** Fence marker opened by `content`, or '' when the text is not a fence opener. */
function fenceMarkerOf(content: string): string {
  const fence = FENCE_LINE_RE.exec(content);
  if (!fence) return '';
  // A backtick fence cannot carry a backtick in its info string.
  return fence[1][0] !== '`' || !fence[2].includes('`') ? fence[1] : '';
}

/**
 * Scan one line, updating fence and list-container state the way marked parses
 * containers.
 *
 * The scanner keeps a stack of list-item content columns instead of one indent,
 * so a fence nested to any depth is measured against the item that owns it.
 * Indentation is counted in columns with four-column tab stops, and a lazy
 * continuation line (paragraph text that is not indented into the item) keeps
 * the enclosing list alive instead of dropping it.
 *
 * @param line one markdown line
 * @param scan mutable scan state
 * @returns true when the line belongs to a code block (fenced or indented)
 */
function scanLine(line: string, scan: FenceScan): boolean {
  const content = lineContent(line);

  if (scan.marker) {
    // shortcut: an unindented line inside a list item's fence stays code even where
    // marked ends the item (its tags can then vanish); following marked would turn
    // the rest of the answer into one code block whenever the closer is unindented.
    const fence = FENCE_LINE_RE.exec(content);
    const indentation = leadingColumn(line) - scan.fenceContainer;
    if (
      fence
      && fence[1][0] === scan.marker[0]
      && fence[1].length >= scan.marker.length
      && !fence[2].trim()
      && indentation <= 3
    ) {
      scan.marker = '';
    }
    return true;
  }

  if (content === '') {
    // Blank lines close paragraphs but not list items or indented code blocks.
    scan.paragraphOpen = false;
    return scan.indentedCode;
  }

  const column = leadingColumn(line);

  if (scan.indentedCode) {
    if (column - containerColumn(scan) >= 4) {
      return true;
    }
    scan.indentedCode = false;
  }

  // Dedent out of list items this line is not indented into. A paragraph line
  // that continues the innermost item lazily keeps the stack alive.
  while (scan.containers.length > 0 && column < containerColumn(scan)) {
    const lazyContinuation = scan.paragraphOpen
      && !LIST_MARKER_RE.test(content)
      && !fenceMarkerOf(content)
      && !ITEM_END_RE.test(content);
    if (lazyContinuation) {
      break;
    }
    scan.containers.pop();
  }

  const base = containerColumn(scan);
  const relative = column - base;

  if (relative >= 0 && relative <= 3) {
    const marker = fenceMarkerOf(content);
    if (marker) {
      scan.marker = marker;
      scan.fenceContainer = base;
      scan.paragraphOpen = false;
      return true;
    }

    const listItem = LIST_MARKER_RE.exec(content);
    if (listItem) {
      const markerWidth = listItem[1].length;
      const gapWidth = columnWidth(listItem[2], column + markerWidth);
      // Five or more spaces leave the content one space past the marker; the
      // remaining spaces make a fence there an indented code block, not a fence.
      const contentColumn = column + markerWidth + (gapWidth > 4 ? 1 : gapWidth);
      scan.containers.push(contentColumn);
      const afterMarker = listItem[3];
      if (gapWidth > 4) {
        if (!scan.trackIndentedCode) {
          scan.paragraphOpen = false;
          return false;
        }
        scan.indentedCode = true;
        scan.paragraphOpen = false;
        return true;
      }
      const inlineFence = fenceMarkerOf(afterMarker);
      if (inlineFence) {
        scan.marker = inlineFence;
        scan.fenceContainer = contentColumn;
        scan.paragraphOpen = false;
        return true;
      }
      scan.paragraphOpen = afterMarker.trim() !== '';
      return false;
    }
  }

  if (relative >= 4 && !scan.paragraphOpen) {
    if (!scan.trackIndentedCode) {
      scan.paragraphOpen = true;
      return false;
    }
    scan.indentedCode = true;
    return true;
  }

  scan.paragraphOpen = true;
  return false;
}

function getFenceState(source: string) {
  const scan = createFenceScan();
  let closed = 0;
  for (const line of source.split('\n')) {
    const previous = scan.marker;
    scanLine(line, scan);
    if (previous && !scan.marker) closed++;
  }
  return { open: scan.marker !== '', marker: scan.marker, container: scan.fenceContainer, closed };
}

function useStreamingHighlightSource(source: string, isStreamingTail: boolean) {
  const [snapshot, setSnapshot] = useState(source);
  const committedSource = useRef(source);
  const highlightedAt = useRef(Date.now());
  const fence = useMemo(() => getFenceState(source), [source]);
  const snapshotFence = useMemo(() => getFenceState(snapshot), [snapshot]);
  const shouldWait = isStreamingTail && fence.open && source.startsWith(snapshot)
    && fence.closed === snapshotFence.closed;
  const renderedSource = shouldWait ? snapshot : source;

  useLayoutEffect(() => {
    if (committedSource.current !== renderedSource) {
      committedSource.current = renderedSource;
      highlightedAt.current = Date.now();
    }
    if (!shouldWait && snapshot !== source) setSnapshot(source);
  }, [renderedSource, shouldWait, snapshot, source]);

  useEffect(() => {
    if (!shouldWait || snapshot === source) return;
    const timer = window.setTimeout(
      () => setSnapshot(source),
      Math.max(0, 150 - (Date.now() - highlightedAt.current)),
    );
    return () => window.clearTimeout(timer);
  }, [shouldWait, snapshot, source]);

  return renderedSource;
}

/**
 * One top-level markdown block, memoized by source text. During streaming only
 * the tail block's source changes; every earlier block skips re-parsing, and
 * because its `__html` string is unchanged React never touches its DOM.
 */
const BlockSection = memo(function BlockSection({
  source,
  isStreamingTail,
  linkifyCapabilities,
  copySuccessText,
  copyCodeTitle,
  containerRef,
}: BlockSectionProps) {
  const renderedSource = useStreamingHighlightSource(source, isStreamingTail);
  const sectionRef = useRef<HTMLDivElement>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
  }, []);
  const html = useMemo(
    () =>
      renderFullMarkdownHtml(
        // The tail block may end mid-fence or mid-backtick while tokens are
        // still arriving — temporarily close the structure so marked can parse
        // it. Once the real closing token arrives the source itself contains
        // it, makeStreamSafe becomes a no-op, and the HTML string is unchanged.
        isStreamingTail ? makeStreamSafe(renderedSource) : renderedSource,
        linkifyCapabilities,
        copySuccessText,
        copyCodeTitle,
      ),
    [renderedSource, isStreamingTail, linkifyCapabilities, copySuccessText, copyCodeTitle],
  );

  useEffect(() => {
    // The streaming tail is rewritten on every chunk; read each image once it settles.
    if (!isStreamingTail && html.includes('data-local-image=') && sectionRef.current) {
      return loadLocalImages(sectionRef.current);
    }
  }, [html, isStreamingTail]);

  // Streaming selection preservation: when this block's HTML changes, its
  // innerHTML rewrite destroys the text nodes underneath an active selection.
  // Capture the selection as character offsets over the whole message
  // container during render — the old text nodes are still in place, and
  // stable blocks keep theirs, so offsets stay valid even for selections
  // spanning multiple blocks — then re-anchor the Range in a layout effect,
  // before paint, so there is no flicker.
  //
  // committedHtmlRef is read here but only mutated inside the layout effect
  // below, so a discarded concurrent render can't poison the "last committed"
  // comparison.
  const committedHtmlRef = useRef(html);
  // The rescued selection is a render-scoped local (not a ref): it is
  // computed from DOM state that is still valid during render and handed to
  // the layout effect via closure, so nothing mutable is written during
  // render and a discarded concurrent render leaves no residue.
  const rescued =
    committedHtmlRef.current !== html && containerRef.current
      ? captureRangeOffsets(containerRef.current)
      : null;
  // Keyboard focus gets the same rescue: the rewrite also removes a focused
  // copy button, so note its index while the old button is still in place.
  // Reading focus here instead of tracking blur keeps this independent of
  // whether the browser fires blur for removed nodes (Chromium does, jsdom
  // does not) and of React dropping events during commit.
  const focusedCopyIndex =
    committedHtmlRef.current !== html && sectionRef.current
      ? Array.from(sectionRef.current.querySelectorAll('.copy-code-btn')).indexOf(document.activeElement as Element)
      : -1;

  useLayoutEffect(() => {
    committedHtmlRef.current = html;
    if (rescued && containerRef.current) {
      restoreRangeOffsets(containerRef.current, rescued);
    }
    // Only restore focus the rewrite dropped; a move to another control wins.
    if (focusedCopyIndex >= 0 && document.activeElement === document.body) {
      sectionRef.current?.querySelectorAll<HTMLButtonElement>('.copy-code-btn')[focusedCopyIndex]
        ?.focus({ preventScroll: true });
    }
  }, [html, containerRef, rescued, focusedCopyIndex]);

  const copyLatestCode = async (event: React.MouseEvent<HTMLDivElement> | React.KeyboardEvent<HTMLDivElement>) => {
    if (source === renderedSource) return;
    if ('key' in event && event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target as HTMLElement;
    const button = target.closest?.('button.copy-code-btn');
    if (!button) return;
    const code = button.closest('.code-block-wrapper')?.querySelector('pre code');
    const index = Array.from(event.currentTarget.querySelectorAll('pre code')).indexOf(code as HTMLElement);
    // Lex the text the renderer parses (raw tags can open HTML blocks that hide a
    // fence) and walk nested tokens, so code tokens line up with rendered blocks.
    const codeTokens: Token[] = [];
    marked.walkTokens(marked.lexer(prepareMarkdown(source)), (token) => {
      if (token.type === 'code') codeTokens.push(token);
    });
    const token = codeTokens[index];
    if (!token || token.type !== 'code') return;
    event.preventDefault();
    event.stopPropagation();
    if (await copyToClipboard(`${token.text}\n`) && button.isConnected) {
      button.classList.add('copied');
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => button.classList.remove('copied'), 1500);
    }
  };

  return (
    <div
      ref={sectionRef}
      className="md-block"
      // Each top-level block picks its base direction from its first strong
      // character, so an RTL paragraph lines up correctly inside an otherwise
      // LTR conversation (issue #2122). Code blocks opt back into LTR below.
      dir="auto"
      onClick={copyLatestCode}
      onKeyDown={copyLatestCode}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

// Copy icon SVG (hoisted to module scope to avoid recreation on each render)
const copyIconSvg = `
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M4 4l0 8a2 2 0 0 0 2 2l8 0a2 2 0 0 0 2 -2l0 -8a2 2 0 0 0 -2 -2l-8 0a2 2 0 0 0 -2 2zm2 0l8 0l0 8l-8 0l0 -8z" fill="currentColor" fill-opacity="0.9"/>
      <path d="M2 2l0 8l-2 0l0 -8a2 2 0 0 1 2 -2l8 0l0 2l-8 0z" fill="currentColor" fill-opacity="0.6"/>
    </svg>
  `;

const MarkdownBlock = ({ content = '', isStreaming = false }: MarkdownBlockProps) => {
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [linkifyCapabilities, setLinkifyCapabilities] = useState<LinkifyCapabilities>(() =>
    getLinkifyCapabilities(),
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const { t } = useTranslation();
  const normalizedContent = useMemo(() => safeStringifyContent(content), [content]);

  // Split into top-level blocks. During streaming only the last block keeps
  // growing; every earlier block is memoized by source and never re-parsed,
  // so per-token render cost is O(last block) instead of O(document).
  const blocks = useMemo(
    () => splitMarkdownBlocks(stripCodexBlocks(normalizedContent, isStreaming).replace(/[\r\n]+$/, '')),
    [normalizedContent, isStreaming],
  );

  const copySuccessText = t('markdown.copySuccess');
  const copyCodeTitle = t('markdown.copyCode');

  const fileLinkTooltip = useMarkdownFileLinkTooltip();

  useEffect(() => {
    return subscribeLinkifyCapabilities(setLinkifyCapabilities);
  }, []);

  // Render mermaid diagrams after HTML updates (skipped during streaming)
  useMermaidDiagrams(containerRef, isStreaming, normalizedContent);

  const handleClick = useMarkdownClickHandler(containerRef, setPreviewSrc);
  // Keyboard mirror of the delegated click handler: Enter/Space act like a
  // click at the focused element (links, copy buttons, images rendered via
  // dangerouslySetInnerHTML). preventDefault suppresses the native activation
  // click so the handler never runs twice for one key press.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      void handleClick(e as unknown as React.MouseEvent<HTMLDivElement>);
    }
  };

  // Selection preservation lives inside each BlockSection: stable blocks are
  // never rewritten (memoized identical `__html`), only the streaming tail
  // re-anchors the Range across its own rebuilds.
  return (
    <>
      <div
        ref={containerRef}
        className="markdown-content"
        onClick={handleClick}
        role="button"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseOver={fileLinkTooltip.handleMouseOver}
        onMouseMove={fileLinkTooltip.handleMouseMove}
        onMouseOut={fileLinkTooltip.handleMouseOut}
        onFocus={(e) =>
          fileLinkTooltip.handleMouseOver(e as unknown as React.MouseEvent<HTMLDivElement>)
        }
        onBlur={(e) =>
          fileLinkTooltip.handleMouseOut(e as unknown as React.MouseEvent<HTMLDivElement>)
        }
      >
        {blocks.map((source, index) => (
          <BlockSection
            key={index}
            source={source}
            isStreamingTail={isStreaming && index === blocks.length - 1}
            linkifyCapabilities={linkifyCapabilities}
            copySuccessText={copySuccessText}
            copyCodeTitle={copyCodeTitle}
            containerRef={containerRef}
          />
        ))}
      </div>
      {/* Tooltip is managed via native DOM API in handleMouseOver/handleMouseOut
          to avoid React re-render issues that break click events in JCEF. */}
      {previewSrc && (
        <ImagePreviewOverlay
          src={previewSrc}
          dialogTitle={t('chat.imagePreview')}
          closeTitle={t('chat.closePreview')}
          onClose={() => setPreviewSrc(null)}
        />
      )}
    </>
  );
};

export default memo(MarkdownBlock);
