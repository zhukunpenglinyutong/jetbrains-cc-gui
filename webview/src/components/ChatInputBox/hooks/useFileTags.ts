import { useCallback, useEffect, useRef } from 'react';
import { LINE_SUFFIX } from '../utils/fileReferences';
import { writeFileDraft } from '../utils/fileTagDraft';
import { perfTimer } from '../../../utils/debug.js';
import {
  TEXT_LENGTH_THRESHOLDS,
  RENDERING_LIMITS,
} from '../../../constants/performance.js';
import {
  getVirtualCursorPosition,
  setVirtualCursorPosition,
} from '../utils/virtualCursorUtils.js';
import { looksLikePathSegment } from '../../../utils/pathSegment.js';
import type { FileTagInfo, FileTagSpan } from '../types.js';

interface FileMatch {
  index: number;
  path: string;
}

interface UseFileTagsOptions {
  editableRef: React.RefObject<HTMLDivElement | null>;
  getTextContent: (resolveFiles?: boolean, spans?: FileTagSpan[]) => string;
  onCloseCompletions: () => void;
}

interface UseFileTagsReturn {
  /** Render file tags from @path references */
  renderFileTags: () => void;
  /** Path mapping: filename/relative path -> absolute path (for tooltip display) */
  pathMappingRef: React.MutableRefObject<Map<string, string>>;
  /** Flag indicating file tags were just rendered (skip completion detection) */
  justRenderedTagRef: React.MutableRefObject<boolean>;
  /** Extract all file tags from current input (for sending to backend) */
  extractFileTags: () => FileTagInfo[];
  /** Set the path to place cursor after on next renderFileTags call */
  setCursorAfterPath: (path: string | null) => void;
}

/**
 * useFileTags - Handle file tag rendering in contenteditable
 *
 * Converts @filepath text references into styled file tag elements.
 * Only renders tags for paths that exist in pathMappingRef (user selected from dropdown).
 */
export function useFileTags({
  editableRef,
  getTextContent,
  onCloseCompletions,
}: UseFileTagsOptions): UseFileTagsReturn {
  // Path mapping: filename/relative path -> absolute path (for tooltip display)
  const pathMappingRef = useRef<Map<string, string>>(new Map());
  // Flag for just rendered file tags (skip completion detection)
  const justRenderedTagRef = useRef(false);
  // Path to place cursor after on next renderFileTags call
  const cursorAfterPathRef = useRef<string | null>(null);

  // Event delegation for closing tags to avoid accumulating per-tag listeners.
  useEffect(() => {
    const el = editableRef.current;
    if (!el) return;

    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const closeEl = target?.closest?.('.file-tag-close') as HTMLElement | null;
      if (!closeEl) return;

      e.preventDefault();
      e.stopPropagation();

      const tag = closeEl.closest('.file-tag') as HTMLElement | null;
      if (tag) {
        tag.remove();
      }
    };

    el.addEventListener('click', onClick);
    return () => el.removeEventListener('click', onClick);
  }, [editableRef]);

  /**
   * Render file tags
   * Converts @filepath format text into file tag elements
   *
   * Performance optimization:
   * - Uses array + join instead of string concatenation (O(n) vs O(n²))
   * - Limits max file tags per render to avoid expensive DOM operations
   * - Skips processing for very large text to prevent UI freeze
   */
  const renderFileTags = useCallback(() => {
    const timer = perfTimer('renderFileTags');
    if (!editableRef.current) return;

    const existing: FileTagSpan[] = [];
    const currentText = getTextContent(false, existing);
    timer.mark('getText');

    // Performance optimization: Skip for very large text
    // This prevents UI freeze when pasting massive content
    if (currentText.length > TEXT_LENGTH_THRESHOLDS.FILE_TAG_RENDERING) {
      // Log warning in debug mode so developers are aware
      if (import.meta.env.DEV) {
        console.warn(
          `[useFileTags] Skipping file tag rendering for large text (${currentText.length} chars > ${TEXT_LENGTH_THRESHOLDS.FILE_TAG_RENDERING} threshold)`
        );
      }
      timer.mark('skip-large-text');
      timer.end();
      return;
    }

    /**
     * Smart file reference matching that supports filenames with spaces.
     *
     * Strategy:
     * 1. Find all @ positions in the text
     * 2. For each @, try to match against known paths in pathMappingRef
     * 3. Choose the longest matching path to handle filenames with spaces correctly
     * 4. Fall back to simple regex matching for paths not in pathMappingRef
     *
     * Performance: O(N * M * L) where N = number of '@' in text, M = pathMapping size,
     * L = average path length (for startsWith checks). Acceptable for input box text
     * (typically < 10 '@' references) and moderate project sizes (< 1000 path entries).
     */
    const findMatches = (text: string): FileMatch[] => {
      const matches: FileMatch[] = [];

      // Find @ positions and try to match against pathMappingRef.
      for (let i = 0; i < text.length; i++) {
        if (text[i] === '>' && /[ \t]/.test(text[i + 1])) {
          // Restored reviews and history may already contain expanded blockquotes.
          const newline = text.indexOf('\n', i);
          if (newline < 0) break;
          i = newline;
          continue;
        }
        if (text[i] !== '@') continue;
        // A cached short name must never promote part of an email, mention or escaped @.
        if (i && !/\s/.test(text[i - 1]) && !/^(?:[a-zA-Z]:[/\\]|[/\\])/.test(text.slice(i + 1))) continue;

        let longestMatch: { path: string; length: number } | null = null;

        // Try to find the longest matching path from pathMappingRef
        // Uses startsWith(str, position) to avoid creating substrings
        for (const [key, target] of pathMappingRef.current) {
          if (!target) continue;
          // Check if the text at position i matches "@key"
          if (text.startsWith(key, i + 1)) {
            // Match must be followed by whitespace or end of string
            const afterChar = text[i + 1 + key.length];
            if (afterChar === undefined || afterChar === ' ' || afterChar === '\n' || afterChar === '\t' || afterChar === '\r') {
              if (!longestMatch || key.length > longestMatch.length) {
                longestMatch = { path: key, length: key.length };
              }
            }
          }
        }

        if (longestMatch) {
          // Found a match from pathMappingRef
          matches.push({
            index: i,
            path: longestMatch.path,
          });
          // Skip past this match
          i += longestMatch.length;
          continue;
        }

        // Fall back to simple pattern matching for paths not in pathMappingRef.
        // This handles absolute paths and paths with line numbers.
        // The helper scans forward allowing spaces when the next segment
        // looks like a path continuation (contains a path separator: \ or /,
        // or ends with a file extension — e.g. a filename with spaces).
        const remainingText = text.substring(i);
        const afterAt = remainingText.slice(1); // text after '@'
        let endPos = 0;
        while (endPos < afterAt.length) {
          const ch = afterAt[endPos];
          if (ch === '\n' || ch === '\r' || ch === '@') break;
          if (ch === ' ' || ch === '\t') {
            // Peek ahead: if next segment has a path separator or file
            // extension, the space is inside the path — include it.
            const peekRemainder = afterAt.slice(endPos + 1);
            if (peekRemainder.length > 0 && peekRemainder[0] !== ' '
              && peekRemainder[0] !== '\t' && peekRemainder[0] !== '\n'
              && peekRemainder[0] !== '\r' && peekRemainder[0] !== '@'
              && looksLikePathSegment(peekRemainder.split(/\s/)[0])
            ) {
              endPos++; // include the space, continue scanning
              continue;
            }
            break;
          }
          endPos++;
        }
        const fallbackPath = afterAt.slice(0, endPos);
        if (fallbackPath) {
          matches.push({ index: i, path: fallbackPath });
          i += fallbackPath.length;
        }
      }

      return matches;
    };

    const absoluteAtMarkers = currentText.match(/@(?=(?:[a-zA-Z]:[/\\]|\\\\|\/))/g);
    const isValidFileReference = (filePath: string): boolean => {
      if (pathMappingRef.current.get(filePath) || pathMappingRef.current.get(filePath.replace(LINE_SUFFIX, ''))) {
        return true;
      }

      // Preserve the existing single-reference fallback for a manually typed
      // absolute path or line reference. Boundaries are only ambiguous when
      // another @ marker also starts an absolute-looking path; ordinary @
      // text (emails, annotations) must not disable the fallback. Accepting
      // an absolute-looking fallback alongside another path-like marker can
      // absorb ordinary text between two references (issue #1726).
      if (absoluteAtMarkers !== null && absoluteAtMarkers.length > 1) return false;

      const hasLineNumber = LINE_SUFFIX.test(filePath);
      const isAbsolutePath = /^[a-zA-Z]:[/\\]/.test(filePath) || filePath.startsWith('/');
      return hasLineNumber || isAbsolutePath;
    };

    // Parse only the text between existing chips. Re-parsing a chip's short label
    // could bind it to a newer selection or consume the next word as part of its name.
    const spans: FileTagSpan[] = [];
    let start = 0;
    let added = 0;
    const scan = (end: number) => {
      if (end <= start || added >= RENDERING_LIMITS.MAX_FILE_TAGS_PER_RENDER) return;
      for (const { index, path } of findMatches(currentText.slice(start, end))) {
        if (!isValidFileReference(path)) continue;
        const absolutePath = pathMappingRef.current.get(path)
          || pathMappingRef.current.get(path.replace(LINE_SUFFIX, '')) || path;
        spans.push({ offset: start + index, displayPath: path, absolutePath });
        if (++added >= RENDERING_LIMITS.MAX_FILE_TAGS_PER_RENDER) break;
      }
    };
    for (const chip of existing) {
      scan(chip.offset);
      spans.push(chip);
      start = chip.offset + 1 + chip.displayPath.length;
    }
    scan(currentText.length);
    if (!added) {
      timer.end();
      return;
    }
    timer.mark('smart-matching');

    // Save virtual cursor position before DOM replacement
    const savedVirtualOffset = getVirtualCursorPosition(editableRef.current);
    timer.mark('save-cursor');

    // Set flag before updating innerHTML to prevent triggering completion detection
    justRenderedTagRef.current = true;
    onCloseCompletions();

    // Update content
    const last = spans[spans.length - 1];
    const needsSpacer = last.offset + 1 + last.displayPath.length === currentText.length && !existing.includes(last);
    writeFileDraft(editableRef.current, currentText + (needsSpacer ? ' ' : ''), spans);
    timer.mark('set-innerHTML');

    // Restore cursor position
    // If we have a specific path to place cursor after, find that file tag
    const targetPath = cursorAfterPathRef.current;
    let cursorRestored = false;

    if (targetPath) {
      // Find the file tag with the matching path
      const fileTags = editableRef.current.querySelectorAll('.file-tag');
      for (const tag of fileTags) {
        const tagPath = tag.getAttribute('data-file-path');
        if (tagPath === targetPath) {
          // Place cursor after this tag (and its trailing space)
          const selection = window.getSelection();
          if (selection) {
            const range = document.createRange();
            // Find the next sibling (usually a text node with space) or the tag itself
            const nextSibling = tag.nextSibling;
            if (nextSibling) {
              if (nextSibling.nodeType === Node.TEXT_NODE) {
                // Place cursor after the space
                range.setStart(nextSibling, Math.min(1, nextSibling.textContent?.length || 0));
              } else {
                range.setStartAfter(nextSibling);
              }
            } else {
              range.setStartAfter(tag);
            }
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
            cursorRestored = true;
          }
          break;
        }
      }
      // Clear the ref after use
      cursorAfterPathRef.current = null;
    }

    // Fallback: restore cursor to saved virtual position
    if (!cursorRestored) {
      setVirtualCursorPosition(editableRef.current, savedVirtualOffset);
    }
    timer.mark('restore-cursor');

    // After rendering, reset flag to allow subsequent completion detection
    // Use setTimeout 0 to ensure reset after current event loop
    setTimeout(() => {
      justRenderedTagRef.current = false;
    }, 0);

    timer.end();
  }, [editableRef, getTextContent, onCloseCompletions]);

  /**
   * Extract all file tags from current input
   * Returns array of file tag info with display path and absolute path
   * Used for sending to backend for context injection (especially for Codex)
   */
  const extractFileTags = useCallback((): FileTagInfo[] => {
    if (!editableRef.current) return [];

    return Array.from(editableRef.current.querySelectorAll('.file-tag'))
      .map((element) => {
        const displayPath = element.getAttribute('data-file-path') || '';
        if (!displayPath) return null;
        const absolutePath = element.getAttribute('data-absolute-path')
          || element.getAttribute('data-tooltip') || displayPath;
        return { displayPath, absolutePath } satisfies FileTagInfo;
      })
      .filter((tag): tag is FileTagInfo => tag !== null);
  }, [editableRef]);

  /**
   * Set the path to place cursor after on next renderFileTags call
   */
  const setCursorAfterPath = useCallback((path: string | null) => {
    cursorAfterPathRef.current = path;
  }, []);

  return {
    renderFileTags,
    pathMappingRef,
    justRenderedTagRef,
    extractFileTags,
    setCursorAfterPath,
  };
}
