import { useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import type { Attachment } from '../types.js';
import { captureRecoveryAttachments } from './useAttachmentPersistence.js';
import { usePasteAndDrop } from './usePasteAndDrop.js';

function select(node: Node, start: number, end = start) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

function setupEditor() {
  const editable = document.createElement('div');
  editable.contentEditable = 'true';
  document.body.appendChild(editable);
  select(editable, 0);
  const paths = new Map<string, string>();
  const calls: string[] = [];
  const options = {
    editableRef: { current: editable },
    pathMappingRef: { current: paths },
    getTextContent: () => {
      calls.push('read');
      return editable.textContent ?? '';
    },
    setHasContent: (value: boolean) => calls.push(`has:${value}`),
    adjustHeight: () => calls.push('height'),
    renderFileTags: () => calls.push('tags'),
    onInput: (content: string) => calls.push(`input:${content}`),
    closeAllCompletions: () => calls.push('close'),
    handleInput: () => calls.push('handle'),
    flushInput: () => calls.push('flush'),
  };
  const hook = renderHook(({ session }) => {
    const [attachments, setInternalAttachments] = useState<Attachment[]>([]);
    const paste = usePasteAndDrop({ ...options, currentSessionId: session, setInternalAttachments });
    return { ...paste, attachments };
  }, { initialProps: { session: 'A' } });
  return { ...hook, paths, editable, calls };
}

function drop(files: File[], text = '') {
  return {
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    dataTransfer: { files, getData: () => text, dropEffect: 'none' },
  } as unknown as React.DragEvent;
}

const stringItem = { kind: 'string', type: 'text/plain' };

function paste(items: Partial<DataTransferItem>[], flavors: Record<string, string> = {}) {
  return {
    preventDefault: vi.fn(),
    clipboardData: { items, getData: vi.fn((type: string) => flavors[type] ?? '') },
  } as unknown as React.ClipboardEvent;
}

function image(name: string, type = 'image/png') {
  return new File(['image'], name, { type });
}

function controlReads() {
  const reads: { name: string; finish: (data: string) => void }[] = [];
  vi.stubGlobal('FileReader', class {
    result = '';
    onload?: () => void;

    readAsDataURL(file: File) {
      reads.push({
        name: file.name,
        finish: (data) => {
          this.result = `data:${file.type};base64,${data}`;
          this.onload?.();
        },
      });
    }
  });
  return reads;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(12345));
  window.sendToJava = vi.fn();
  // Exercise the Range fallback in happy-dom.
  Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = '';
  Reflect.deleteProperty(document, 'execCommand');
  delete window.sendToJava;
  delete window.getClipboardFilePath;
});

describe('mixed image gestures', () => {
  it('starts every image read immediately, ignores the path and commits even identical bytes in drop order', async () => {
    const reads = controlReads();
    const { result, editable, calls, paths } = setupEditor();
    const event = drop([image('note.txt', 'text/plain'), image('a.png'), image('', 'image/webp')], '/tmp/a.png');
    act(() => result.current.handleDrop(event));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(reads.map(({ name }) => name)).toEqual(['a.png', '']);
    await act(async () => reads[1].finish('SAME'));
    expect(result.current.attachments).toEqual([]);
    expect(result.current.isPreparingImages).toBe(true);
    await act(async () => {
      reads[0].finish('SAME');
      // Drain the queue inside the batch, before React can publish the new attachments.
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      expect(result.current.attachments).toEqual([]);
      expect(result.current.hasPendingImagePastes()).toBe(true);
      expect(captureRecoveryAttachments()).toBeNull();
    });
    expect(result.current.attachments).toMatchObject([
      { fileName: 'a.png', mediaType: 'image/png', data: 'SAME' },
      { fileName: 'dropped-image-12345.webp', mediaType: 'image/webp', data: 'SAME' },
    ]);
    expect(result.current.hasPendingImagePastes()).toBe(false);
    expect(result.current.isPreparingImages).toBe(false);
    expect(captureRecoveryAttachments()).not.toBeNull();
    expect(editable.textContent).toBe('');
    expect(paths.size).toBe(0);
    expect(calls).toEqual([]);
  });

  it('uses the first clipboard image and its item MIME type when the blob has none', async () => {
    const reads = controlReads();
    const { result } = setupEditor();
    const second = vi.fn(() => image('second.png'));
    const event = paste([
      stringItem,
      { kind: 'file', type: 'image/jpeg', getAsFile: () => image('raw.dat', '') },
      { kind: 'file', type: 'image/png', getAsFile: second },
    ], { 'text/plain': 'ignored' });
    act(() => result.current.handlePaste(event));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.clipboardData.getData).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(reads.map(({ name }) => name)).toEqual(['raw.dat']);
    await act(async () => reads[0].finish('FIRST'));
    expect(result.current.attachments).toMatchObject([
      { fileName: 'pasted-image-12345.jpeg', mediaType: 'image/jpeg', data: 'FIRST' },
    ]);
  });

  it('accepts a synchronous native reply only once between two deliberate drops', async () => {
    const reads = controlReads();
    const { result } = setupEditor();
    window.sendToJava = (message) => {
      if (!message.startsWith('paste_image:')) return;
      const requestId = message.slice('paste_image:'.length);
      for (const base64 of ['NATIVE', 'REPLAY']) {
        window.dispatchEvent(new CustomEvent('java-paste-image', { detail: { base64, requestId } }));
      }
    };
    await act(async () => {
      result.current.handleDrop(drop([image('a.png')]));
      result.current.handlePaste(paste([]));
      result.current.handleDrop(drop([image('b.png')]));
      reads[1].finish('B');
    });
    expect(result.current.attachments).toEqual([]);
    await act(async () => reads[0].finish('A'));
    expect(result.current.attachments.map(({ data }) => data)).toEqual(['A', 'NATIVE', 'B']);
  });

  it('retires a drop even if the user switches back to the same session before the read completes', async () => {
    const reads = controlReads();
    const { result, rerender } = setupEditor();
    const { handlePaste, handleDrop, handleDragOver, invalidateImagePastes } = result.current;
    act(() => handleDrop(drop([image('old.png')])));
    rerender({ session: 'B' });
    rerender({ session: 'A' });
    expect(result.current).toMatchObject({ handlePaste, handleDrop, handleDragOver, invalidateImagePastes });
    act(() => handleDrop(drop([image('current.png')])));
    await act(async () => reads[0].finish('OLD'));
    expect(result.current.attachments).toEqual([]);
    expect(result.current.hasPendingImagePastes()).toBe(true);
    await act(async () => reads[1].finish('CURRENT'));
    expect(result.current.attachments.map(({ data }) => data)).toEqual(['CURRENT']);
  });
});

describe('clipboard text and file flavors', () => {
  it.each([
    ['plain', 'uri', 'plain'],
    ['', 'uri', 'uri'],
    ['', '', '<b>literal</b>'],
  ])('prefers plain "%s" then URI "%s" then literal HTML', (plain, uri, expected) => {
    const { result, editable, calls } = setupEditor();
    const event = paste([stringItem], {
      'text/plain': plain,
      'text/uri-list': uri,
      'text/html': '<b>literal</b>',
    });
    result.current.handlePaste(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(editable.textContent).toBe(expected);
    expect(editable.querySelector('b')).toBeNull();
    vi.advanceTimersByTime(50);
    expect(calls).toEqual(['handle', 'flush']);
  });

  it('falls back to a native image for whitespace without consulting later text flavors', () => {
    const { result, calls } = setupEditor();
    const event = paste([stringItem], { 'text/plain': '   ', 'text/uri-list': 'file:///ignored' });
    act(() => result.current.handlePaste(event));
    expect(event.clipboardData.getData).toHaveBeenCalledExactlyOnceWith('text/plain');
    expect(window.sendToJava).toHaveBeenCalledWith(expect.stringMatching(/^paste_image:.+/));
    expect(result.current.hasPendingImagePastes()).toBe(true);
    expect(calls).toEqual([]);
  });

  it.each(['empty', 'rejected'])('does not request an image when a file path lookup is %s', async (outcome) => {
    const { result, calls, editable } = setupEditor();
    window.getClipboardFilePath = vi.fn(async () => {
      if (outcome === 'rejected') throw new Error('unavailable');
      return '  ';
    });
    await act(async () => result.current.handlePaste(paste([{ kind: 'file', type: 'text/plain' }])));
    expect(window.getClipboardFilePath).toHaveBeenCalledOnce();
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^paste_image:/));
    expect(result.current.hasPendingImagePastes()).toBe(false);
    expect(editable.textContent).toBe('');
    expect(calls).toEqual([]);
  });

  it('flushes explicit references immediately but renders their tags on the next frame', () => {
    const { result, calls, paths } = setupEditor();
    result.current.handlePaste(paste([stringItem], { 'text/plain': '@/workspace/a.ts' }));
    expect(paths.get('a.ts')).toBe('/workspace/a.ts');
    expect(calls).toEqual(['handle', 'flush']);
    vi.advanceTimersToNextFrame();
    expect(calls).toEqual(['handle', 'flush', 'tags']);
  });
});

describe('drag and drop selection', () => {
  it('advertises a copy without bubbling or starting a read', () => {
    const reads = controlReads();
    const { result } = setupEditor();
    const event = drop([image('a.png')]);
    result.current.handleDragOver(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(event.dataTransfer.dropEffect).toBe('copy');
    expect(reads).toEqual([]);
  });

  it('replaces a selected range, closes completions and publishes text before rendering tags', () => {
    const { result, editable, paths, calls } = setupEditor();
    const node = document.createTextNode('ab');
    editable.appendChild(node);
    const selection = select(node, 0, 1);
    result.current.handleDrop(drop([image('ignored.txt', 'text/plain')], '/workspace/a.ts'));
    expect(editable.textContent).toBe('@/workspace/a.ts b');
    expect(selection.isCollapsed).toBe(true);
    const caret = selection.getRangeAt(0);
    expect(caret.startContainer).toBe(editable);
    expect(editable.childNodes[caret.startOffset - 1].textContent).toBe('@/workspace/a.ts ');
    expect(paths.get('a.ts')).toBe('/workspace/a.ts');
    expect(calls).toEqual(['close', 'read', 'has:true', 'height', 'input:@/workspace/a.ts b']);
    vi.advanceTimersByTime(49);
    expect(calls).not.toContain('tags');
    vi.advanceTimersByTime(1);
    expect(calls.at(-1)).toBe('tags');
  });

  it.each(['outside', 'missing'])('appends without destroying tags when the selection is %s', (cursor) => {
    const { result, editable, paths } = setupEditor();
    const tag = document.createElement('span');
    tag.textContent = 'file';
    editable.appendChild(tag);
    const other = document.body.appendChild(document.createTextNode('outside'));
    const selection = select(other, 0, other.length);
    if (cursor === 'missing') selection.removeAllRanges();
    result.current.handleDrop(drop([], '@relative'));
    expect(editable.firstChild).toBe(tag);
    expect(editable.textContent).toBe('file@relative ');
    expect(other.textContent).toBe('outside');
    expect(paths.size).toBe(0);
    if (cursor === 'missing') {
      expect(selection.rangeCount).toBe(0);
    } else {
      expect(selection.isCollapsed).toBe(true);
      expect(selection.getRangeAt(0).startContainer).toBe(editable);
      expect(selection.getRangeAt(0).startOffset).toBe(2);
    }
  });
});
