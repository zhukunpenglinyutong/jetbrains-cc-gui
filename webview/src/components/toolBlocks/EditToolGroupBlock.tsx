import { useState, useMemo, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { openFile, showDiff, showMultiEditDiff, refreshFile } from '../../utils/bridge';
import { getFileIcon } from '../../utils/fileIcons';
import { resolveToolTarget, getToolLineInfo } from '../../utils/toolPresentation';
import { normalizeToolInput } from '../../utils/toolInputNormalization';
import { useResolvedFileLinkTooltip } from '../../hooks/useResolvedFileLinkTooltip';
import { readPatchFiles, readPatchOutcome } from '../../utils/codexPatch';
import { PATCH_TOOL_NAMES, isToolName } from '../../utils/toolConstants';
import { editGroupCollapsePreference } from '../../utils/editGroupCollapsePreference';
import { usePreferredExpanded } from '../../hooks/usePreferredExpanded';
import EditDiffView, { computeDiff, type DiffResult } from './EditDiffView';
import GenericToolBlock from './GenericToolBlock';
import ToolDetailsAccordion from './ToolDetailsAccordion';
import type { EditToolItem } from './EditToolBlock';

interface EditItem {
  filePath: string;
  openPath: string;
  displayPath: string;
  fileName: string;
  oldString: string;
  newString: string;
  additions: number;
  deletions: number;
  lineStart?: number;
  lineEnd?: number;
  isCompleted: boolean;
  isError: boolean;
  isUnknown?: boolean;
  toolId?: string;
  diff?: DiffResult;
  errorOutput?: unknown;
  patchKind?: 'add' | 'delete' | 'update' | 'move';
  sourcePath?: string;
  /** The edit replaced every occurrence, which matters when the batch diff is rebuilt. */
  replaceAll?: boolean;
}

/** One list row: every edit of the batch that targets the same file. */
interface EditRow {
  /** Row identity across re-parses: a merged row must not close while edits stream in. */
  key: string;
  filePath: string;
  openPath: string;
  displayPath: string;
  fileName: string;
  edits: EditItem[];
  additions: number;
  deletions: number;
  /** First location any edit of the file reported; the click-to-open target of the row. */
  lineStart?: number;
  lineEnd?: number;
  /** Settled only once every edit settled; a denied edit counts as settled. */
  isCompleted: boolean;
  isError: boolean;
  isUnknown: boolean;
  errorOutputs: unknown[];
}

interface EditToolGroupBlockProps {
  items: EditToolItem[];
}

/** Max visible items before scroll */
const MAX_VISIBLE_ITEMS = 3;
/** Height per item in pixels */
const ITEM_HEIGHT = 32;

const CONTAINER_STYLE: React.CSSProperties = { margin: '12px 0' };

const TITLE_SECTION_STYLE: React.CSSProperties = { overflow: 'hidden' };

const TITLE_TEXT_STYLE: React.CSSProperties = { flexShrink: 0 };

const TITLE_SUMMARY_STYLE: React.CSSProperties = {
  color: 'var(--text-secondary)',
  marginLeft: '4px',
  flexShrink: 0,
};

const TOTAL_STATS_STYLE: React.CSSProperties = {
  marginLeft: '12px',
  fontSize: '12px',
  fontFamily: 'var(--idea-editor-font-family, monospace)',
  fontWeight: 600,
  whiteSpace: 'nowrap',
  flexShrink: 0,
};

const ADDED_TEXT_STYLE: React.CSSProperties = { color: 'var(--diff-added-accent)' };
const DELETED_TEXT_STYLE: React.CSSProperties = { color: 'var(--diff-deleted-accent)' };
const STATS_SPACER_STYLE: React.CSSProperties = { margin: '0 4px' };

const FILE_ICON_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  width: '16px',
  height: '16px',
  flexShrink: 0,
};

const FILE_NAME_STYLE: React.CSSProperties = {
  fontSize: '12px',
  color: 'var(--text-primary)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  flex: 1,
  minWidth: 0,
  cursor: 'pointer',
};

const ITEM_STATS_STYLE: React.CSSProperties = {
  fontSize: '11px',
  fontFamily: 'var(--idea-editor-font-family, monospace)',
  fontWeight: 600,
  whiteSpace: 'nowrap',
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  gap: '6px',
};

const LINE_INFO_STYLE: React.CSSProperties = { color: 'var(--text-secondary)' };

const ITEM_STATS_SPACER_STYLE: React.CSSProperties = { margin: '0 2px' };

const ACTIONS_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '4px',
  flexShrink: 0,
};

const ACTION_ICON_STYLE: React.CSSProperties = { fontSize: '12px' };

const STATUS_INDICATOR_STYLE: React.CSSProperties = { marginLeft: '4px' };

const FILE_LIST_ITEM_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  padding: '4px 8px',
  borderRadius: '4px',
  minHeight: `${ITEM_HEIGHT}px`,
  flexShrink: 0,
  gap: '8px',
};

/**
 * Compute diff statistics (additions and deletions count)
 */
function computeDiffStats(oldString: string, newString: string): { additions: number; deletions: number } {
  const oldLines = oldString ? oldString.split('\n') : [];
  const newLines = newString ? newString.split('\n') : [];

  if (oldLines.length === 0 && newLines.length === 0) {
    return { additions: 0, deletions: 0 };
  }
  if (oldLines.length === 0) {
    return { additions: newLines.length, deletions: 0 };
  }
  if (newLines.length === 0) {
    return { additions: 0, deletions: oldLines.length };
  }

  // Simple LCS-based diff count
  const m = oldLines.length;
  const n = newLines.length;
  const dp: number[][] = Array(m + 1).fill(null).map(() => Array(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1][j - 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
      }
    }
  }

  let additions = 0;
  let deletions = 0;
  let i = m, j = n;

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      i--; j--;
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      additions++;
      j--;
    } else {
      deletions++;
      i--;
    }
  }

  return { additions, deletions };
}

/**
 * Parse item to EditItem
 */
function parseEditItem(item: EditToolItem): EditItem | null {
  const result = item.result;
  const input = item.input ? normalizeToolInput(item.name, item.input) : item.input;
  if (!input) return null;

  const target = resolveToolTarget({
    ...input,
    file_path: (typeof input.file_path === 'string' ? input.file_path : undefined) ??
      (typeof input.filePath === 'string' ? input.filePath : undefined),
    target_file: (typeof input.target_file === 'string' ? input.target_file : undefined) ??
      (typeof input.targetFile === 'string' ? input.targetFile : undefined),
  }, item.name);

  if (!target) return null;

  const oldString =
    (typeof input.old_string === 'string' ? input.old_string : undefined) ??
    (typeof input.oldString === 'string' ? input.oldString : undefined) ??
    '';
  const newString =
    (typeof input.new_string === 'string' ? input.new_string : undefined) ??
    (typeof input.newString === 'string' ? input.newString : undefined) ??
    '';

  const { additions, deletions } = computeDiffStats(oldString, newString);
  const lineInfo = getToolLineInfo(input, target, result);
  const isCompleted = result !== undefined && result !== null;
  const isError = isCompleted && result?.is_error === true;

  return {
    filePath: target.rawPath,
    openPath: target.openPath,
    displayPath: target.displayPath,
    fileName: target.cleanFileName,
    oldString,
    newString,
    additions,
    deletions,
    lineStart: lineInfo.start,
    lineEnd: lineInfo.end,
    isCompleted,
    isError,
    toolId: item.toolId,
    replaceAll: typeof input.replace_all === 'boolean' ? input.replace_all
      : typeof input.replaceAll === 'boolean' ? input.replaceAll : undefined,
  };
}

function collectEditItems(items: EditToolItem[]) {
  const editItems: EditItem[] = [];
  const opaqueItems: EditToolItem[] = [];
  for (const item of items) {
    if (!isToolName(item.name, PATCH_TOOL_NAMES)) {
      const edit = parseEditItem(item);
      if (edit) editItems.push(edit);
      continue;
    }
    const files = readPatchFiles(item.input);
    const outcome = readPatchOutcome(item.input, item.result);
    if (!files.length) {
      opaqueItems.push({ ...item, result: item.result ?? (outcome.isCompleted ? {
        type: 'tool_result', tool_use_id: item.toolId, content: '', is_error: outcome.isError,
      } : null) });
      continue;
    }
    for (const file of files) {
      const target = resolveToolTarget({ file_path: file.movePath ?? file.path }, 'edit');
      if (!target) continue;
      // Supplied hunks are previews, so their counts must not come from an LCS
      // over invented full-file strings or an IDE replacement diff.
      editItems.push({ filePath: target.rawPath, openPath: target.openPath,
        displayPath: target.displayPath, fileName: target.cleanFileName,
        oldString: '', newString: '', additions: file.diff.additions, deletions: file.diff.deletions,
        diff: file.diff, toolId: item.toolId, errorOutput: item.result?.content,
        patchKind: file.movePath ? 'move' : file.kind, sourcePath: file.path, ...outcome });
    }
  }
  return { editItems, opaqueItems };
}

/**
 * Get file icon SVG by file name (with extension).
 */
function getFileIconSvg(fileName: string): string {
  const extension = fileName.includes('.') ? fileName.split('.').pop() : '';
  return getFileIcon(extension ?? '', fileName);
}

/** A denied tool never ran: it counts as failed, like the row status indicator shows. */
function isDeniedEdit(item: EditItem): boolean {
  return item.toolId ? window.__deniedToolIds?.has(item.toolId) ?? false : false;
}

/** Separator-only path differences must not split one file into two rows. */
function editRowKey(item: EditItem): string {
  return item.openPath.replace(/\\/g, '/');
}

/** Supplied hunks preview inline; plain string edits open the IDEA diff instead. */
function hasHunkPreview(row: EditRow): boolean {
  return row.edits.some(edit => edit.diff);
}

/** Merge every edit of one file into a single row so their changes can be diffed at once. */
function groupEditRows(editItems: EditItem[]): EditRow[] {
  const rows: EditRow[] = [];
  const rowByKey = new Map<string, EditRow>();
  for (const item of editItems) {
    const isError = item.isError || isDeniedEdit(item);
    const key = editRowKey(item);
    const existing = rowByKey.get(key);
    if (existing) {
      existing.edits.push(item);
      existing.additions += item.additions;
      existing.deletions += item.deletions;
      if (!existing.lineStart) {
        existing.lineStart = item.lineStart;
        existing.lineEnd = item.lineEnd;
      }
      existing.isCompleted = existing.isCompleted && (item.isCompleted || isError);
      existing.isError = existing.isError || isError;
      existing.isUnknown = existing.isUnknown || (!isError && !!item.isUnknown);
      if (item.errorOutput != null) existing.errorOutputs.push(item.errorOutput);
      continue;
    }
    const row: EditRow = {
      key,
      filePath: item.filePath,
      openPath: item.openPath,
      displayPath: item.displayPath,
      fileName: item.fileName,
      edits: [item],
      additions: item.additions,
      deletions: item.deletions,
      lineStart: item.lineStart,
      lineEnd: item.lineEnd,
      isCompleted: item.isCompleted || isError,
      isError,
      isUnknown: !isError && !!item.isUnknown,
      errorOutputs: item.errorOutput != null ? [item.errorOutput] : [],
    };
    rowByKey.set(key, row);
    rows.push(row);
  }
  return rows;
}

interface EditFileItemProps {
  row: EditRow;
  onFileClick: (row: EditRow, e: React.MouseEvent) => void;
  onShowDiff: (row: EditRow, e: React.MouseEvent) => void;
  onRefresh: (filePath: string, e: React.MouseEvent) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
  previewExpanded: boolean;
}

const EditFileItem = ({ row, onFileClick, onShowDiff, onRefresh, t, previewExpanded }: EditFileItemProps) => {
  const fileLinkTooltip = useResolvedFileLinkTooltip(row.filePath, row.displayPath);
  const isError = row.isError;
  const isMerged = row.edits.length > 1;
  const describedEdit = row.edits.find(edit => edit.patchKind);
  const description = describedEdit?.patchKind
    ? `${t(`tools.patchKind.${describedEdit.patchKind}`)}: ${describedEdit.sourcePath}${describedEdit.patchKind === 'move' ? ` → ${describedEdit.openPath}` : ''}`
    : undefined;
  // A string edit merged into a row with hunks previews its own replacement.
  const previews = previewExpanded ? row.edits.map(edit => edit.diff
    ?? computeDiff(edit.oldString ? edit.oldString.split('\n') : [], edit.newString ? edit.newString.split('\n') : [])) : [];

  return (
    <div data-tool-id={row.edits[0].toolId}>
    <div className="file-list-item" style={FILE_LIST_ITEM_STYLE} title={description}>
      <span
        style={FILE_ICON_STYLE}
        dangerouslySetInnerHTML={{ __html: getFileIconSvg(row.fileName) }}
      />
      <span
        className="clickable-file"
        onClick={(e) => onFileClick(row, e)}
        style={FILE_NAME_STYLE}
        {...fileLinkTooltip}
      >
        {row.displayPath}
      </span>

      {(row.lineStart || isMerged || row.additions > 0 || row.deletions > 0) && (
        <span className="code-font-surface" style={ITEM_STATS_STYLE}>
          {isMerged && (
            <span style={LINE_INFO_STYLE}>
              {t('tools.editGroupEditCount', { count: row.edits.length })}
            </span>
          )}
          {!isMerged && row.lineStart && (
            <span style={LINE_INFO_STYLE}>
              {row.lineEnd && row.lineEnd !== row.lineStart
                ? t('tools.lineRange', { start: row.lineStart, end: row.lineEnd })
                : t('tools.lineSingle', { line: row.lineStart })}
            </span>
          )}
          {row.additions > 0 && <span style={ADDED_TEXT_STYLE}>+{row.additions}</span>}
          {row.additions > 0 && row.deletions > 0 && <span style={ITEM_STATS_SPACER_STYLE} />}
          {row.deletions > 0 && <span style={DELETED_TEXT_STYLE}>-{row.deletions}</span>}
        </span>
      )}

      <div style={ACTIONS_STYLE}>
        <button
          onClick={(e) => onShowDiff(row, e)}
          title={t('tools.showDiffInIdea')}
          className="edit-group-action-btn"
        >
          <span className="codicon codicon-diff" style={ACTION_ICON_STYLE} />
        </button>
        <button
          onClick={(e) => onRefresh(row.openPath, e)}
          title={t('tools.refreshFileInIdea')}
          className="edit-group-action-btn"
        >
          <span className="codicon codicon-refresh" style={ACTION_ICON_STYLE} />
        </button>
      </div>

      <div
        className={`tool-status-indicator ${isError ? 'error' : row.isUnknown ? 'unknown' : row.isCompleted ? 'completed' : 'pending'}`}
        title={row.isUnknown && !isError ? t('tools.resultUnknown') : undefined}
        style={STATUS_INDICATOR_STYLE}
      />
    </div>
    {previews.map((diff, index) => diff.lines.length ? <EditDiffView key={index} diff={diff} />
      : <div key={index} className="edit-empty-diff">{t('tools.patchNoDiff')}</div>)}
    {previewExpanded && isError && row.errorOutputs.map((output, index) => (
      <ToolDetailsAccordion key={index} expanded
        otherParams={[[t('tools.errorOutput'), output]]} resultImages={[]} />
    ))}
    </div>
  );
};

const EditToolGroupBlock = ({ items }: EditToolGroupBlockProps) => {
  const { expanded, toggleExpanded } = usePreferredExpanded(editGroupCollapsePreference);
  // Track a stable row key, not the parsed object: every streaming update
  // rebuilds the EditItem objects, so an identity-based preview closes itself.
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  const prevItemCountRef = useRef(0);
  const refreshedFilesRef = useRef<Set<string>>(new Set());

  // Parse all items
  const { editItems, opaqueItems } = useMemo(() => collectEditItems(items), [items]);
  // One row per file; the header keeps counting edit operations. Not memoized:
  // the denied set lives outside React, so rows re-read it like the header does.
  const rows = groupEditRows(editItems);

  // Auto-refresh completed files in IDEA
  useEffect(() => {
    editItems.forEach(item => {
      if (item.isCompleted && !item.isError && !item.isUnknown && !window.__deniedToolIds?.has(item.toolId ?? '')
          && !refreshedFilesRef.current.has(item.filePath)) {
        refreshedFilesRef.current.add(item.filePath);
        refreshFile(item.openPath);
      }
    });
  }, [editItems]);

  // Auto-scroll to bottom when new items are added
  useEffect(() => {
    if (listRef.current && editItems.length > prevItemCountRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
    prevItemCountRef.current = editItems.length;
  }, [editItems.length]);

  // Calculate totals
  const totalAdditions = editItems.reduce((sum, item) => sum + item.additions, 0);
  const totalDeletions = editItems.reduce((sum, item) => sum + item.deletions, 0);
  const completedCount = editItems.filter(item => item.isCompleted || isDeniedEdit(item)).length;
  const errorCount = editItems.filter(item => item.isError || isDeniedEdit(item)).length;
  const allSucceeded = completedCount === editItems.length && errorCount === 0
    && editItems.every(item => !item.isUnknown);

  // Calculate list height
  const needsScroll = editItems.length > MAX_VISIBLE_ITEMS || previewKey !== null;
  const listHeight = needsScroll
    ? MAX_VISIBLE_ITEMS * ITEM_HEIGHT
    : editItems.length * ITEM_HEIGHT;

  const headerStyle: React.CSSProperties = {
    borderBottom: expanded ? '1px solid var(--border-primary)' : undefined,
  };

  const detailsStyle: React.CSSProperties = {
    padding: '6px 8px',
    border: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: '0',
    maxHeight: `${listHeight + 12}px`,
    overflowY: needsScroll ? 'auto' : 'hidden',
    overflowX: 'hidden',
  };

  const handleFileClick = (row: EditRow, e: React.MouseEvent) => {
    e.stopPropagation();
    openFile(row.openPath, row.lineStart, row.lineEnd);
  };

  const handleShowDiff = (row: EditRow, e: React.MouseEvent) => {
    e.stopPropagation();
    if (hasHunkPreview(row)) {
      // Track the row key: an index drifts when native snapshots insert or
      // reorder rows, and the item object itself is rebuilt on every update.
      setPreviewKey(previous => previous === row.key ? null : row.key);
      return;
    }
    // Failed, denied and still-running edits have not changed the file, so they
    // have no place in the before/after pair.
    const appliedEdits = row.edits.filter(edit => edit.isCompleted && !edit.isError && !isDeniedEdit(edit));
    if (appliedEdits.length > 1) {
      // The IDE side reads the file and reverses this batch's edits to build the
      // "before" side, so every change of the file lands in one diff window. When
      // an edit cannot be placed in the file, it shows the edits alone instead.
      showMultiEditDiff(row.openPath, appliedEdits.map(edit => ({
        oldString: edit.oldString, newString: edit.newString, replaceAll: edit.replaceAll,
      })));
      return;
    }
    const edit = appliedEdits[0] ?? row.edits[0];
    showDiff(edit.openPath, edit.oldString, edit.newString, t('tools.editPrefix', { fileName: edit.fileName }));
  };

  const handleRefresh = (filePath: string, e: React.MouseEvent) => {
    e.stopPropagation();
    refreshFile(filePath);
    window.addToast?.(t('tools.refreshFileInIdeaSuccess'), 'success');
  };

  const batch = editItems.length > 0 ? (
    <div className="task-container" style={CONTAINER_STYLE}>
      <div
        className="task-header edit-group-header"
        role="button"
        tabIndex={0}
        onClick={toggleExpanded}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            toggleExpanded();
          }
        }}
        aria-expanded={expanded}
        style={headerStyle}
      >
        <div className="task-title-section" style={TITLE_SECTION_STYLE}>
          <span className="codicon codicon-edit tool-title-icon" />
          <span className="tool-title-text" style={TITLE_TEXT_STYLE}>
            {t('tools.editBatchTitle')}
          </span>
          <span className="tool-title-summary" style={TITLE_SUMMARY_STYLE}>
            ({editItems.length})
          </span>

          {(totalAdditions > 0 || totalDeletions > 0) && (
            <span className="code-font-surface" style={TOTAL_STATS_STYLE}>
              {totalAdditions > 0 && <span style={ADDED_TEXT_STYLE}>+{totalAdditions}</span>}
              {totalAdditions > 0 && totalDeletions > 0 && <span style={STATS_SPACER_STYLE} />}
              {totalDeletions > 0 && <span style={DELETED_TEXT_STYLE}>-{totalDeletions}</span>}
            </span>
          )}
        </div>
        <div className="edit-group-summary" role="status">
          {allSucceeded ? (
            <span className="edit-group-progress completed">
              <span className="codicon codicon-check" aria-hidden="true" />
              {t('tools.editGroupAllCompleted')}
            </span>
          ) : (
            <span className="edit-group-progress">
              {t('tools.editGroupProgress', { completed: completedCount, total: editItems.length })}
            </span>
          )}
          {errorCount > 0 && (
            <span className="edit-group-progress error">
              <span className="codicon codicon-warning" aria-hidden="true" />
              {t('tools.editGroupFailed', { count: errorCount })}
            </span>
          )}
        </div>
      </div>

      {expanded && (
        <div
          ref={listRef}
          className="task-details file-list-container"
          style={detailsStyle}
        >
          {rows.map(row => (
            <EditFileItem
              key={row.key}
              row={row}
              onFileClick={handleFileClick}
              onShowDiff={handleShowDiff}
              onRefresh={handleRefresh}
              t={t}
              previewExpanded={hasHunkPreview(row) && previewKey === row.key}
            />
          ))}
        </div>
      )}
    </div>
  ) : null;

  return <>{batch}{opaqueItems.map((item, index) => <GenericToolBlock key={item.toolId ?? index} name={item.name}
    input={item.input} result={item.result} toolId={item.toolId} />)}</>;
};

export default EditToolGroupBlock;
