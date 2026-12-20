import type { FileTagSpan } from '../types';
import { getFileIcon } from '../../../utils/fileIcons';
import { icon_folder, icon_terminal, icon_server } from '../../../utils/icons';
import { LINE_SUFFIX } from './fileReferences';
import { escapeHtmlAttr as escapeHtml } from './htmlEscape';

function fileIcon(path: string, name: string): string {
  if (path.startsWith('terminal://')) return icon_terminal;
  if (path.startsWith('service://')) return icon_server;
  if (!name.includes('.')) return icon_folder;
  return getFileIcon(name.split('.').pop() ?? '', name);
}

function fileChip({ displayPath, absolutePath }: FileTagSpan): string {
  const suffix = displayPath.match(LINE_SUFFIX)?.[0] ?? '';
  const path = displayPath.replace(LINE_SUFFIX, '');
  const name = path.split(/[/\\]/).pop() || path;
  const tooltip = absolutePath.endsWith(suffix) ? absolutePath : absolutePath + suffix;
  return [
    `<span class="file-tag has-tooltip" dir="ltr" contenteditable="false" data-file-path="${escapeHtml(displayPath)}"`,
    ` data-absolute-path="${escapeHtml(absolutePath)}" data-tooltip="${escapeHtml(tooltip)}">`,
    `<span class="file-tag-icon">${fileIcon(path, name)}</span>`,
    `<span class="file-tag-text">${escapeHtml(name)}</span>`,
    suffix ? `<span class="file-tag-lines">${escapeHtml(suffix)}</span>` : '',
    '<span class="file-tag-close">&times;</span></span>',
  ].join('');
}

/** Only replace verified occurrences. Adjacent punctuation and text belong to the draft. */
export function writeFileDraft(editor: HTMLElement, text: string, spans: FileTagSpan[]): void {
  if (!spans.length) {
    editor.innerText = text;
    return;
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    const { offset, displayPath } = span;
    if (offset < cursor || !text.startsWith('@' + displayPath, offset)) continue;
    parts.push(escapeHtml(text.slice(cursor, offset)), fileChip(span));
    cursor = offset + 1 + displayPath.length;
  }
  parts.push(escapeHtml(text.slice(cursor)));
  editor.innerHTML = parts.join('');
}
