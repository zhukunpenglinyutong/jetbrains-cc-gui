import { useEffect, useMemo, useRef, useState } from 'react';
import { useIsToolDenied } from '../../hooks/useIsToolDenied';
import { refreshFile } from '../../utils/bridge';
import {
  getToolEditCount,
  getToolLineInfo,
  resolveToolTarget,
} from '../../utils/toolPresentation';
import { hasIncompleteEditPair, normalizeToolInput } from '../../utils/toolInputNormalization';
import { computeChunkedEditDiff, computeTextDiff, type DiffResult } from './EditDiffView';
import type { EditToolItem } from './EditToolBlock';
import { PATCH_TOOL_NAMES, isToolName } from '../../utils/toolConstants';

const EMPTY_DIFF: DiffResult = { lines: [], additions: 0, deletions: 0 };
const EMPTY_DIFF_RESULT = { diff: EMPTY_DIFF, chunked: false };
const EMPTY_LINE_INFO: { start?: number; end?: number } = {};

/** First string value among the candidates, or undefined. */
function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/**
 * Derived state for EditToolBlock. Every hook lives here so the component
 * body only routes between the single-item diff view and the grouped view;
 * the hook call order is fixed for any item count, which lets React reuse
 * the component instance (and this state) across the 1 -> N transition
 * instead of unmounting EditToolBlock.
 */
export function useEditToolState(items: EditToolItem[]) {
  const [expanded, setExpanded] = useState(() => {
    try {
      return localStorage.getItem('diffExpandedByDefault') === 'true';
    } catch {
      return false;
    }
  });

  // The inline-diff view serves the single-item case; with multiple items the
  // component delegates to EditToolGroupBlock. That delegation return sits
  // after every hook, so read items[0] up front to keep the hook order
  // identical for any item count.
  const firstItem = items[0];
  const name = firstItem?.name;
  const input = firstItem?.input;
  const result = firstItem?.result;
  const toolId = firstItem?.toolId;
  const isSingle = items.length === 1;
  const isPatch = isToolName(name, PATCH_TOOL_NAMES);

  const isDenied = useIsToolDenied(toolId);

  const normalizedInput = useMemo(
    () => (isSingle ? normalizeToolInput(name, input) : undefined),
    [isSingle, name, input],
  );

  // Determine tool call status based on result
  // If denied, treat as completed (show error state)
  const isCompleted = (result !== undefined && result !== null) || isDenied;
  // If denied, show as error state
  const isError = isDenied || (isCompleted && result?.is_error === true);

  const target = useMemo(
    () => (isSingle && !isPatch && normalizedInput ? resolveToolTarget(normalizedInput, name) : undefined),
    [isSingle, isPatch, normalizedInput, name],
  );
  const filePath = target?.openPath;

  const oldText = firstString(normalizedInput?.old_string, normalizedInput?.oldString);
  const newText = firstString(normalizedInput?.new_string, normalizedInput?.newString);
  const hasIncompletePair = hasIncompleteEditPair(name, normalizedInput);
  const oldString = oldText ?? '';
  const newString = newText ?? '';

  const { diff, chunked } = useMemo(() => {
    // When delegating to the grouped view (items.length > 1) the diff is never
    // rendered, so skip the O(m*n) LCS pass for the first item - the early
    // return in the component hands off to EditToolGroupBlock before this
    // result is used.
    if (!isSingle || isPatch || hasIncompletePair) {
      return EMPTY_DIFF_RESULT;
    }
    const chunkDiff = computeChunkedEditDiff(normalizedInput);
    if (chunkDiff) return { diff: chunkDiff, chunked: true };
    return { diff: computeTextDiff(oldString, newString), chunked: false };
  }, [isSingle, isPatch, hasIncompletePair, normalizedInput, oldString, newString]);

  // Auto-refresh file in IDEA when the tool call completes successfully
  const hasRefreshed = useRef(false);
  useEffect(() => {
    // Only the single-item view refreshes here; the grouped view runs its own
    // refresh effect, so skip when delegating to avoid duplicate refreshes.
    if (!isSingle || isPatch) return;
    if (filePath && isCompleted && !isError && !hasRefreshed.current) {
      hasRefreshed.current = true;
      refreshFile(filePath);
    }
  }, [isSingle, isPatch, filePath, isCompleted, isError]);

  const lineInfo = useMemo(
    () => (isSingle && !isPatch && normalizedInput && target ? getToolLineInfo(normalizedInput, target, result) : EMPTY_LINE_INFO),
    [isSingle, isPatch, normalizedInput, target, result],
  );
  const editCount = isSingle && !isPatch && normalizedInput ? getToolEditCount(normalizedInput) : 0;
  const extraEditCount = editCount > 1 ? editCount - 1 : 0;

  return {
    expanded,
    setExpanded,
    name,
    result,
    toolId,
    normalizedInput,
    target,
    filePath,
    oldString,
    newString,
    diff,
    chunked,
    hasIncompletePair,
    isCompleted,
    isError,
    lineInfo,
    extraEditCount,
  };
}
