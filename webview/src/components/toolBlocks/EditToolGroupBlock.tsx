import { memo, useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { openFile, showDiff, refreshFile } from '../../utils/bridge';
import { getFileIcon } from '../../utils/fileIcons';
import { resolveToolTarget, getToolLineInfo } from '../../utils/toolPresentation';
import { hasIncompleteEditPair, normalizeToolInput } from '../../utils/toolInputNormalization';
import { useResolvedFileLinkTooltip } from '../../hooks/useResolvedFileLinkTooltip';
import { useIsToolDenied } from '../../hooks/useIsToolDenied';
import { readPatchFiles, readPatchOutcome } from '../../utils/codexPatch';
import { PATCH_TOOL_NAMES, isToolName } from '../../utils/toolConstants';
import { diffLineStats } from '../../utils/sessionFileLedger';
import { editGroupCollapsePreference } from '../../utils/editGroupCollapsePreference';
import { usePreferredExpanded } from '../../hooks/usePreferredExpanded';
import EditDiffView, { computeChunkedEditDiff, type DiffResult } from './EditDiffView';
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
 * Parse item to EditItem
 */
function parseEditItem(item: EditToolItem): EditItem | null {
  const result = item.result;
  const input = item.input ? normalizeToolInput(item.name, item.input) : item.input;
  if (!input) return null;

  const target = resolveToolTarget(input, item.name);

  if (!target) return null;

  const oldString =
    (typeof input.old_string === 'string' ? input.old_string : undefined) ??
    (typeof input.oldString === 'string' ? input.oldString : undefined) ??
    '';
  const newString =
    (typeof input.new_string === 'string' ? input.new_string : undefined) ??
    (typeof input.newString === 'string' ? input.newString : undefined) ??
    '';

  // A sparse event cannot prove that the absent side is empty.
  const incompletePair = hasIncompleteEditPair(item.name, input);
  const diff = computeChunkedEditDiff(input) ?? (incompletePair ? { lines: [], additions: 0, deletions: 0 } : undefined);
  const { additions, deletions } = diff ?? diffLineStats(oldString, newString);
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
    diff,
    errorOutput: result?.content,
  };
}

function collectEditItems(items: EditToolItem[]) {
  const editItems: EditItem[] = [];
  const opaqueItems: EditToolItem[] = [];
  for (const item of items) {
    if (!isToolName(item.name, PATCH_TOOL_NAMES)) {
      const edit = parseEditItem(item);
      if (edit) editItems.push(edit);
      else opaqueItems.push(item);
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

/** Stable row identity across re-parses: one tool can patch several files. */
function previewKeyOf(item: EditItem): string {
  return `${item.toolId ?? ''}:${item.filePath}`;
}

/**
 * A row toggles its own inline preview when the ledger supplied a diff, or when
 * a failed/denied call has error output but no old/new pair to hand to the IDE.
 * Both the click handler and the button title read this one predicate.
 */
function canPreviewInline(item: EditItem, denied: boolean): boolean {
  return Boolean(item.diff) || ((item.isError || denied) && item.errorOutput != null);
}

interface EditFileItemProps {
  item: EditItem;
  onFileClick: (item: EditItem, e: React.MouseEvent) => void;
  onShowDiff: (item: EditItem, e: React.MouseEvent, denied: boolean) => void;
  onRefresh: (filePath: string, e: React.MouseEvent) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
  previewExpanded: boolean;
}

const EditFileItem = memo(function EditFileItem({
  item,
  onFileClick,
  onShowDiff,
  onRefresh,
  t,
  previewExpanded,
}: EditFileItemProps) {
  const fileLinkTooltip = useResolvedFileLinkTooltip(item.filePath, item.displayPath);
  const denied = useIsToolDenied(item.toolId);
  const isError = item.isError || denied;
  const description = item.patchKind
    ? `${t(`tools.patchKind.${item.patchKind}`)}: ${item.sourcePath}${item.patchKind === 'move' ? ` → ${item.openPath}` : ''}`
    : undefined;

  return (
    <div data-tool-id={item.toolId}>
    <div className="file-list-item" style={FILE_LIST_ITEM_STYLE} title={description}>
      <span
        style={FILE_ICON_STYLE}
        dangerouslySetInnerHTML={{ __html: getFileIconSvg(item.fileName) }}
      />
      <span
        className="clickable-file"
        onClick={(e) => onFileClick(item, e)}
        style={FILE_NAME_STYLE}
        {...fileLinkTooltip}
      >
        {item.displayPath}
      </span>

      {(Boolean(item.lineStart) || item.additions > 0 || item.deletions > 0) && (
        <span className="code-font-surface" style={ITEM_STATS_STYLE}>
          {Boolean(item.lineStart) && (
            <span style={LINE_INFO_STYLE}>
              {item.lineEnd && item.lineEnd !== item.lineStart
                ? t('tools.lineRange', { start: item.lineStart, end: item.lineEnd })
                : t('tools.lineSingle', { line: item.lineStart })}
            </span>
          )}
          {item.additions > 0 && <span style={ADDED_TEXT_STYLE}>+{item.additions}</span>}
          {item.additions > 0 && item.deletions > 0 && <span style={ITEM_STATS_SPACER_STYLE} />}
          {item.deletions > 0 && <span style={DELETED_TEXT_STYLE}>-{item.deletions}</span>}
        </span>
      )}

      <div style={ACTIONS_STYLE}>
        <button
          onClick={(e) => onShowDiff(item, e, denied)}
          title={t(canPreviewInline(item, denied) ? 'tools.diffButton' : 'tools.showDiffInIdea')}
          className="edit-group-action-btn"
        >
          <span className="codicon codicon-diff" style={ACTION_ICON_STYLE} />
        </button>
        <button
          onClick={(e) => onRefresh(item.openPath, e)}
          title={t('tools.refreshFileInIdea')}
          className="edit-group-action-btn"
        >
          <span className="codicon codicon-refresh" style={ACTION_ICON_STYLE} />
        </button>
      </div>

      <div
        className={`tool-status-indicator ${isError ? 'error' : item.isUnknown ? 'unknown' : item.isCompleted ? 'completed' : 'pending'}`}
        title={item.isUnknown && !isError ? t('tools.resultUnknown') : undefined}
        style={STATUS_INDICATOR_STYLE}
      />
    </div>
    {previewExpanded && item.diff && (item.diff.lines.length ? <EditDiffView diff={item.diff} />
      : <div className="edit-empty-diff">{t('tools.patchNoDiff')}</div>)}
    {previewExpanded && isError && item.errorOutput != null && <ToolDetailsAccordion expanded
      otherParams={[[t('tools.errorOutput'), item.errorOutput]]} resultImages={[]} />}
    </div>
  );
});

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
  // Match EditFileItem's error semantics: a denied tool counts as failed.
  const isItemDenied = (item: EditItem) => item.toolId
    ? window.__deniedToolIds?.has(item.toolId) ?? false
    : false;
  // A denied row is terminal (the user rejected it): count it as settled so the
  // header progress does not stick below total forever.
  const completedCount = editItems.filter(item => item.isCompleted || isItemDenied(item)).length;
  const errorCount = editItems.filter(item => item.isError || isItemDenied(item)).length;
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

  const handleFileClick = useCallback((item: EditItem, e: React.MouseEvent) => {
    e.stopPropagation();
    openFile(item.openPath, item.lineStart, item.lineEnd);
  }, []);

  const handleShowDiff = useCallback((item: EditItem, e: React.MouseEvent, denied: boolean) => {
    e.stopPropagation();
    if (canPreviewInline(item, denied)) {
      // Track the row key: an index drifts when native snapshots insert or
      // reorder rows, and the item object itself is rebuilt on every update.
      const key = previewKeyOf(item);
      setPreviewKey(previous => previous === key ? null : key);
      return;
    }
    showDiff(item.openPath, item.oldString, item.newString, t('tools.editPrefix', { fileName: item.fileName }));
  }, [t]);

  const handleRefresh = useCallback((filePath: string, e: React.MouseEvent) => {
    e.stopPropagation();
    refreshFile(filePath);
    window.addToast?.(t('tools.refreshFileInIdeaSuccess'), 'success');
  }, [t]);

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
          {editItems.map((item, index) => (
            <EditFileItem
              key={index}
              item={item}
              onFileClick={handleFileClick}
              onShowDiff={handleShowDiff}
              onRefresh={handleRefresh}
              t={t}
              previewExpanded={previewKey === previewKeyOf(item)}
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
