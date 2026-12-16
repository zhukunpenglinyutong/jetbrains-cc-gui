import { useState, useMemo, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { FileChangeSummary } from '../../types';
import TodoList from './TodoList';
import SubagentList from './SubagentList';
import FileChangesList from './FileChangesList';
import UndoConfirmDialog from './UndoConfirmDialog';
import DiscardAllDialog from './DiscardAllDialog';
import type { TabType, StatusPanelProps } from './types';
import { isSettledTodoStatus } from './types';
import './StatusPanel.less';

type UndoConfirmation = { sessionId: string | null; provider: string; transcriptIdentity: string } & (
  { kind: 'file'; file: FileChangeSummary } | { kind: 'batch'; files: FileChangeSummary[] }
);

function hasSameReviewedEdits(submitted: FileChangeSummary, current?: FileChangeSummary): boolean {
  if (!current || submitted.status !== current.status || submitted.operations.length !== current.operations.length) return false;
  // A later edit to this file can move the text an earlier operation would reverse.
  return submitted.operations.every((operation, index) => {
    const latest = current.operations[index];
    return operation === latest || (
      operation.editKey === latest.editKey && operation.ledgerKey === latest.ledgerKey
      && operation.oldString === latest.oldString && operation.newString === latest.newString
      && operation.fileChangeKind === latest.fileChangeKind && operation.oldStringKnown === latest.oldStringKnown
      && operation.creationPath === latest.creationPath
      && operation.moveFrom === latest.moveFrom && operation.patch === latest.patch && operation.replaceAll === latest.replaceAll
    );
  });
}

const StatusPanel = ({ todos, fileChanges, subagents, subagentHistories, currentSessionId = null, currentProvider, expanded = true, isStreaming = false, fileUndo, onKeepAll }: StatusPanelProps) => {
  const { t } = useTranslation();
  const [openPopover, setOpenPopover] = useState<TabType | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const { undoingFiles, isDiscardingAll, openDiff, undoFile, discardFiles, transcriptIdentity } = fileUndo;
  const [confirmation, setConfirmation] = useState<UndoConfirmation | null>(null);
  // Clear the open dialog before committing a different transcript so it cannot reappear on return.
  if (confirmation && (confirmation.sessionId !== currentSessionId || confirmation.provider !== currentProvider
    || confirmation.transcriptIdentity !== transcriptIdentity)) {
    setConfirmation(null);
  }
  const confirmUndoFile = confirmation?.kind === 'file' ? confirmation.file : null;
  const confirmDiscardFiles = confirmation?.kind === 'batch' ? confirmation.files : null;

  const hasTodos = todos.length > 0;
  const hasFileChanges = fileChanges.length > 0;
  const hasSubagents = subagents.length > 0;

  // Calculate todo stats
  const { settledCount, totalCount, hasInProgressTodo } = useMemo(() => {
    const settled = todos.filter((todo) => isSettledTodoStatus(todo.status)).length;
    const inProgress = todos.some((todo) => todo.status === 'in_progress');
    return { settledCount: settled, totalCount: todos.length, hasInProgressTodo: inProgress };
  }, [todos]);

  // Calculate subagent stats
  const { subagentCompletedCount, subagentTotalCount, hasRunningSubagent } = useMemo(() => {
    const completed = subagents.filter((s) => s.status === 'completed').length;
    const running = subagents.some((s) => s.status === 'running');
    return { subagentCompletedCount: completed, subagentTotalCount: subagents.length, hasRunningSubagent: running };
  }, [subagents]);

  // Calculate total file changes stats
  const { totalAdditions, totalDeletions } = useMemo(() => {
    return fileChanges.reduce(
      (acc, file) => ({
        totalAdditions: acc.totalAdditions + file.additions,
        totalDeletions: acc.totalDeletions + file.deletions,
      }),
      { totalAdditions: 0, totalDeletions: 0 }
    );
  }, [fileChanges]);

  // Close popover when collapsed — render-time adjustment (self-bounding
  // condition, so no prev-prop tracking is needed).
  if (!expanded && openPopover !== null) {
    setOpenPopover(null);
  }

  // Close popover when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setOpenPopover(null);
      }
    };

    if (openPopover) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [openPopover]);

  const handleTabClick = useCallback((tab: TabType) => {
    setOpenPopover((prev) => (prev === tab ? null : tab));
  }, []);

  useLayoutEffect(() => {
    const panel = popoverRef.current;
    if (!openPopover || !panel) return;
    const fitToWindow = () => {
      const rect = panel.getBoundingClientRect();
      const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0;
      const above = Math.max(0, rect.top - headerBottom - 8);
      const below = Math.max(0, window.innerHeight - rect.bottom - 8);
      const opensAbove = above >= 240 || above >= below;
      panel.style.setProperty('--status-panel-available-height', `${opensAbove ? above : below}px`);
      panel.style.setProperty('--status-panel-popover-top', opensAbove ? 'auto' : '100%');
      panel.style.setProperty('--status-panel-popover-bottom', opensAbove ? '100%' : 'auto');
      panel.style.setProperty('--status-panel-popover-margin-top', opensAbove ? '0' : '4px');
    };
    fitToWindow();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fitToWindow);
    if (panel.parentElement) observer?.observe(panel.parentElement);
    // Input resizing moves the panel without changing its own dimensions.
    const input = panel.parentElement?.querySelector('.input-area');
    if (input) observer?.observe(input);
    window.addEventListener('resize', fitToWindow);
    return () => { observer?.disconnect(); window.removeEventListener('resize', fitToWindow); };
  }, [openPopover]);

  // Undo handlers
  const handleUndoClick = useCallback((fileChange: FileChangeSummary) => {
    setConfirmation({ kind: 'file', file: fileChange, sessionId: currentSessionId, provider: currentProvider, transcriptIdentity });
  }, [currentSessionId, currentProvider, transcriptIdentity]);

  const handleConfirmUndo = useCallback(() => {
    if (!confirmUndoFile) return;
    setConfirmation(null);
    if (!hasSameReviewedEdits(confirmUndoFile, fileChanges.find(file => file.filePath === confirmUndoFile.filePath))) {
      window.addToast?.(t('statusPanel.reviewChanged'), 'warning');
      return;
    }
    undoFile(confirmUndoFile);
  }, [confirmUndoFile, fileChanges, undoFile, t]);

  const closeConfirmation = useCallback(() => {
    setConfirmation(null);
  }, []);

  // Discard All handlers
  const handleDiscardAllClick = useCallback(() => {
    setConfirmation({ kind: 'batch', files: fileChanges, sessionId: currentSessionId, provider: currentProvider, transcriptIdentity });
  }, [fileChanges, currentSessionId, currentProvider, transcriptIdentity]);

  const handleConfirmDiscardAll = useCallback(() => {
    if (!confirmDiscardFiles) return;
    setConfirmation(null);
    const currentByPath = new Map(fileChanges.map(file => [file.filePath, file]));
    if (!confirmDiscardFiles.every(file => hasSameReviewedEdits(file, currentByPath.get(file.filePath)))) {
      window.addToast?.(t('statusPanel.reviewChanged'), 'warning');
      return;
    }
    discardFiles(confirmDiscardFiles);
  }, [confirmDiscardFiles, fileChanges, discardFiles, t]);

  // Keep All handler
  const handleKeepAllClick = useCallback(() => {
    if (onKeepAll?.()) window.addToast?.(t('statusPanel.keepAllSuccess'), 'success');
  }, [onKeepAll, t]);

  const renderPopoverContent = () => {
    switch (openPopover) {
      case 'todo':
        return <TodoList todos={todos} isStreaming={isStreaming} />;
      case 'subagent':
        return <SubagentList subagents={subagents} histories={subagentHistories} currentSessionId={currentSessionId} currentProvider={currentProvider} isStreaming={isStreaming} />;
      case 'files':
        return (
          <FileChangesList
            fileChanges={fileChanges}
            undoingFiles={undoingFiles}
            isDiscardingAll={isDiscardingAll}
            onShowDiff={openDiff}
            onUndoClick={handleUndoClick}
            onDiscardAllClick={handleDiscardAllClick}
            onKeepAllClick={handleKeepAllClick}
          />
        );
      default:
        return null;
    }
  };

  return (
    <div className={`status-panel ${expanded ? 'expanded' : 'collapsed'}`} ref={popoverRef}>
      {/* Collapsing wrapper: the tab header is the panel's only in-flow
          content, so the grid row tracks its height while the popover stays
          absolutely positioned (and unclipped) outside it. */}
      <div className="status-panel-collapse" inert={!expanded} aria-hidden={!expanded}>
        <div className="status-panel-collapse-inner">
          {/* Tab Header */}
          <div className="status-panel-tabs">
            {/* Todo Tab */}
            <div
              className={`status-panel-tab ${openPopover === 'todo' ? 'active' : ''}`}
              onClick={() => handleTabClick('todo')}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleTabClick('todo');
                }
              }}
            >
              <span className="codicon codicon-checklist" />
              <span className="tab-label">
                {t(currentProvider === 'codex' ? 'statusPanel.todoTab' : 'statusPanel.tasksTab')}
              </span>
              {hasTodos && (
                <span className="tab-progress">
                  {settledCount}/{totalCount}
                </span>
              )}
              {isStreaming && hasInProgressTodo && (
                <span className="codicon codicon-loading status-panel-tab-loading" />
              )}
            </div>

            {/* Subagent Tab */}
            <div
              className={`status-panel-tab ${openPopover === 'subagent' ? 'active' : ''}`}
              onClick={() => handleTabClick('subagent')}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleTabClick('subagent');
                }
              }}
            >
              <span className="codicon codicon-hubot" />
              <span className="tab-label">{t('statusPanel.subagentTab')}</span>
              {hasSubagents && (
                <span className="tab-progress">
                  {subagentCompletedCount}/{subagentTotalCount}
                </span>
              )}
              {isStreaming && hasRunningSubagent && (
                <span className="codicon codicon-loading status-panel-tab-loading" />
              )}
            </div>

            {/* File Changes Tab */}
            <div
              className={`status-panel-tab ${openPopover === 'files' ? 'active' : ''}`}
              onClick={() => handleTabClick('files')}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleTabClick('files');
                }
              }}
            >
              <span className="codicon codicon-edit" />
              <span className="tab-label">{t('statusPanel.editsTab')}</span>
              {hasFileChanges && (
                <span className="tab-stats">
                  <span className="stat-additions">+{totalAdditions}</span>
                  <span className="stat-deletions">-{totalDeletions}</span>
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Popover Content */}
      {openPopover && (
        <div className="status-panel-popover">
          {renderPopoverContent()}
        </div>
      )}

      {/* Dialogs */}
      <UndoConfirmDialog
        fileChange={confirmUndoFile}
        onConfirm={handleConfirmUndo}
        onCancel={closeConfirmation}
      />
      <DiscardAllDialog
        visible={confirmDiscardFiles !== null}
        onConfirm={handleConfirmDiscardAll}
        onCancel={closeConfirmation}
      />
    </div>
  );
};

export default StatusPanel;
