import { perfTimer } from '../../../utils/debug.js';
import {
  parseExplicitFileReferences,
  registerAbsoluteFileReference,
  registerLineFileReference,
  type FilePathMapping,
} from '../utils/fileReferences.js';
import { scrollCaretIntoView } from '../utils/scrollCaretIntoView.js';
import { insertTextAtCursor } from '../utils/selectionUtils.js';

declare global {
  interface Window {
    getClipboardFilePath?: () => Promise<string>;
  }
}

interface PasteEditor {
  editableRef: React.RefObject<HTMLDivElement | null>;
  pathMappingRef: React.MutableRefObject<FilePathMapping>;
  renderFileTags: () => void;
  handleInput: (inputType?: string) => void;
  flushInput: () => void;
}

function hasFileItem(items: DataTransferItemList): boolean {
  for (let i = 0; i < items.length; i++) {
    if (items[i].kind === 'file') return true;
  }
  return false;
}

// Only an entire, explicitly marked @ absolute-path payload is promoted to
// file references. Mixed prose/code/email/annotation text remains ordinary
// pasted text and never enters the mapping.
function registerPastedReferences(mapping: FilePathMapping, text: string): string | null {
  const lineReference = registerLineFileReference(mapping, text);
  if (lineReference) return `@${lineReference} `;

  const explicitPaths = parseExplicitFileReferences(text);
  const registeredPaths = explicitPaths?.map((filePath) =>
    registerAbsoluteFileReference(mapping, filePath)
  );
  if (!registeredPaths?.every((filePath): filePath is string => filePath !== null)) return null;
  return `${registeredPaths.map((filePath) => `@${filePath}`).join(' ')} `;
}

function insertPastedText(
  { editableRef, handleInput, flushInput, renderFileTags }: PasteEditor,
  text: string,
  hasReferences: boolean,
  timer?: ReturnType<typeof perfTimer>,
) {
  // Use modern Selection API to insert plain text (maintains cursor position)
  insertTextAtCursor(text, editableRef.current);
  timer?.mark('insertText');

  // Bypass IME guard (isComposingRef may be stale after recent compositionEnd)
  handleInput();
  timer?.mark('handleInput');

  // Immediately sync parent state without waiting for debounce
  flushInput();

  // Scroll to make the cursor visible after paste, once DOM updates are complete.
  requestAnimationFrame(() => {
    if (hasReferences) renderFileTags();
    scrollCaretIntoView(editableRef.current);
  });
}

export function pasteClipboardText(
  clipboard: DataTransfer,
  items: DataTransferItemList,
  editor: PasteEditor,
  requestNativeImage: () => void,
) {
  // Try multiple ways to get text
  const text =
    clipboard.getData('text/plain') ||
    clipboard.getData('text/uri-list') ||
    clipboard.getData('text/html');

  // If still no text, try to get the full path for a file item via Java.
  if (!text && hasFileItem(items) && window.getClipboardFilePath) {
    window
      .getClipboardFilePath()
      .then((fullPath: string) => {
        if (!fullPath || !fullPath.trim()) return;
        // A real clipboard file is structured input from Java, so it
        // can safely become a file reference without text guessing.
        const registeredPath = registerAbsoluteFileReference(editor.pathMappingRef.current, fullPath);
        insertPastedText(editor, registeredPath ? `@${registeredPath} ` : fullPath, !!registeredPath);
      })
      .catch(() => {
        // Ignore errors
      });
    return;
  }

  if (!text || !text.trim()) {
    // No image, no text, no file — JCEF may have intercepted a clipboard image
    requestNativeImage();
    return;
  }

  const timer = perfTimer('handlePaste-text');
  timer.mark(`text-length:${text.length}`);
  const references = registerPastedReferences(editor.pathMappingRef.current, text);
  insertPastedText(editor, references ?? text, !!references, timer);
  timer.end();
}

export function insertDroppedText(
  text: string,
  mapping: FilePathMapping,
  editable: HTMLDivElement | null,
) {
  // Reuse the same absolute-path registration used by paste and the
  // dedicated Java bridge. Relative/non-path drops remain plain text.
  const filePath = registerAbsoluteFileReference(mapping, text);
  const textToInsert = filePath
    ? `@${filePath} `
    : `${text.startsWith('@') ? text : `@${text}`} `;

  // Get current cursor position
  const selection = window.getSelection();
  if (!editable) return;
  const textNode = document.createTextNode(textToInsert);
  if (!selection || selection.rangeCount === 0) {
    // No selection, append to end
    editable.appendChild(textNode);
    return;
  }

  let range: Range;
  if (editable.contains(selection.anchorNode)) {
    // Only replace a selection inside this editor.
    range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(textNode);
  } else {
    // Cursor not inside input box, append to end.
    // Use appendChild instead of innerText to avoid breaking existing file tags.
    editable.appendChild(textNode);
    range = document.createRange();
  }

  // Move cursor after inserted text
  range.setStartAfter(textNode);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}
