import { useState, useMemo, useEffect, useEffectEvent, useLayoutEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { FileChangeSummary } from '../../types';
import { undoFileChanges, sendBridgeEvent } from '../../utils/bridge';
import { getFileName } from '../../utils/helpers';
import { readFileReviewReceipt } from '../../utils/fileReviewReceipt';
import TodoList from './TodoList';
import SubagentList from './SubagentList';
import FileChangesList from './FileChangesList';
import UndoConfirmDialog from './UndoConfirmDialog';
import DiscardAllDialog from './DiscardAllDialog';
import type { TabType, StatusPanelProps } from './types';
import { isSettledTodoStatus } from './types';
import './StatusPanel.less';

const StatusPanel = ({ todos, fileChanges, subagents, subagentHistories, currentSessionId = null, currentProvider, expanded = true, isStreaming = false, onUndoFile, onDiscardAll, onKeepAll }: StatusPanelProps) => {
  const { t } = useTranslation();
  const [openPopover, setOpenPopover] = useState<TabType | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  // Undo related state
  const [undoingFiles, setUndoingFiles] = useState<Set<string>>(new Set());
  const [confirmUndoFile, setConfirmUndoFile] = useState<FileChangeSummary | null>(null);
  const pendingUndo = useRef(new Map<string, { sessionId: string | null; provider: string; file: FileChangeSummary }>());
  const pendingDiscard = useRef<{ sessionId: string | null; provider: string; files: FileChangeSummary[] } | null>(null);

  // Discard All confirmation state
  const [confirmDiscardFiles, setConfirmDiscardFiles] = useState<FileChangeSummary[] | null>(null);
  const [isDiscardingAll, setIsDiscardingAll] = useState(false);
  const [confirmScope, setConfirmScope] = useState({ currentSessionId, currentProvider });
  // An open confirmation must never submit the previous conversation's edits.
  if (confirmScope.currentSessionId !== currentSessionId || confirmScope.currentProvider !== currentProvider) {
    setConfirmScope({ currentSessionId, currentProvider });
    setConfirmUndoFile(null);
    setConfirmDiscardFiles(null);
  }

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
    setConfirmUndoFile(fileChange);
  }, []);

  const handleConfirmUndo = useCallback(() => {
    if (!confirmUndoFile || pendingDiscard.current || pendingUndo.current.has(confirmUndoFile.filePath)) return;

    const { filePath, operations } = confirmUndoFile;

    pendingUndo.current.set(filePath, { sessionId: currentSessionId, provider: currentProvider, file: confirmUndoFile });
    setUndoingFiles(new Set(pendingUndo.current.keys()));
    setConfirmUndoFile(null);

    if (undoFileChanges(filePath, confirmUndoFile.status, operations) === false) {
      pendingUndo.current.delete(filePath);
      setUndoingFiles(new Set(pendingUndo.current.keys()));
      window.addToast?.(t('chat.bridgeUnavailable'), 'error');
    }
  }, [confirmUndoFile, currentSessionId, currentProvider, t]);

  const handleCancelUndo = useCallback(() => {
    setConfirmUndoFile(null);
  }, []);

  // Discard All handlers
  const handleDiscardAllClick = useCallback(() => {
    setConfirmDiscardFiles(fileChanges);
  }, [fileChanges]);

  const handleConfirmDiscardAll = useCallback(() => {
    if (!confirmDiscardFiles?.length || pendingDiscard.current || pendingUndo.current.size > 0) return;

    setIsDiscardingAll(true);
    pendingDiscard.current = { sessionId: currentSessionId, provider: currentProvider, files: confirmDiscardFiles };
    setConfirmDiscardFiles(null);

    const files = confirmDiscardFiles.map((fc) => ({
      filePath: fc.filePath,
      status: fc.status,
      operations: fc.operations,
    }));

    if (sendBridgeEvent('undo_all_file_changes', JSON.stringify({ files })) === false) {
      pendingDiscard.current = null;
      setIsDiscardingAll(false);
      window.addToast?.(t('chat.bridgeUnavailable'), 'error');
    }
  }, [confirmDiscardFiles, currentSessionId, currentProvider, t]);

  const handleCancelDiscardAll = useCallback(() => {
    setConfirmDiscardFiles(null);
  }, []);

  // Keep All handler
  const handleKeepAllClick = useCallback(() => {
    onKeepAll?.();
    window.addToast?.(t('statusPanel.keepAllSuccess'), 'success');
  }, [onKeepAll, t]);

  const handleUndoResult = useEffectEvent((resultJson: string) => {
    try {
      const result = JSON.parse(resultJson);
      if (typeof result?.filePath !== 'string' || !result.filePath || typeof result.success !== 'boolean') return;
      const receipt = readFileReviewReceipt(result);
      if (receipt === null) return;
      // Tagged Diff rejections are independent of the Undo button, even on the same path.
      const pending = receipt ? undefined : pendingUndo.current.get(result.filePath);
      if (!receipt && !pending) return;
      if (pending) {
        pendingUndo.current.delete(result.filePath);
        setUndoingFiles(new Set(pendingUndo.current.keys()));
      }
      const usesLedgerKeys = currentProvider === 'codex' || currentProvider === 'gemini';
      const origin = receipt ?? (pending && (pending.sessionId !== currentSessionId
        || pending.provider !== currentProvider || usesLedgerKeys && pending.sessionId === null)
        ? { sessionId: pending.sessionId, provider: pending.provider } : undefined);
      const targetsCurrent = !origin || origin.sessionId === currentSessionId && origin.provider === currentProvider;

      if (result.success) {
        const keys = receipt ? receipt.ledgerKeys
          : pending?.file.operations.flatMap(op => op.ledgerKey ? [op.ledgerKey] : []);
        if (origin) onUndoFile?.(result.filePath, keys, origin);
        else if (keys?.length || usesLedgerKeys) onUndoFile?.(result.filePath, keys);
        else onUndoFile?.(result.filePath);
        if (!targetsCurrent) return;
        window.addToast?.(
          t('statusPanel.undoSuccess', { fileName: getFileName(result.filePath) }),
          'success'
        );
      } else if (targetsCurrent) {
        window.addToast?.(
          t('statusPanel.undoFailed', { error: result.error || 'Unknown error' }),
          'error'
        );
      }
    } catch {
      // A payload we cannot parse cannot settle its own entry; clear the buttons
      // unconditionally so a corrupt reply cannot leave undo wedged forever.
      pendingUndo.current.clear();
      setUndoingFiles(new Set());
    }
  });

  const handleUndoAllResult = useEffectEvent((resultJson: string) => {
    try {
      const result = JSON.parse(resultJson);
      const pending = pendingDiscard.current;
      if (!pending || typeof result?.success !== 'boolean') return;
      setIsDiscardingAll(false);
      pendingDiscard.current = null;
      const origin = pending.sessionId !== currentSessionId || pending.provider !== currentProvider
        ? { sessionId: pending.sessionId, provider: pending.provider } : undefined;
      const usesLedgerKeys = pending.provider === 'codex' || pending.provider === 'gemini';
      const reviewOrigin = origin ?? (usesLedgerKeys && pending.sessionId === null
        ? { sessionId: null, provider: pending.provider } : undefined);
      const reviewFile = (file: FileChangeSummary) => {
        const keys = file.operations.flatMap(op => op.ledgerKey ? [op.ledgerKey] : []);
        if (reviewOrigin) onUndoFile?.(file.filePath, keys, reviewOrigin);
        else if (keys.length || usesLedgerKeys) onUndoFile?.(file.filePath, keys);
        else onUndoFile?.(file.filePath);
      };

      if (result.success) {
        if (usesLedgerKeys || origin) {
          pending.files.forEach(reviewFile);
        } else onDiscardAll?.(pending.files);
        if (origin) return;
        window.addToast?.(t('statusPanel.discardAllSuccess'), 'success');
      } else {
        const restored = new Set(Array.isArray(result.successfulFiles) ? result.successfulFiles : []);
        pending.files.filter(file => restored.has(file.filePath)).forEach(reviewFile);
        if (origin) return;
        window.addToast?.(
          t('statusPanel.discardAllFailed', { error: result.error || 'Unknown error' }),
          'error'
        );
      }
    } catch {
      // Keep the discarded snapshot unreachable once its reply is corrupt, or the
      // batch guard would refuse every later discard.
      pendingDiscard.current = null;
      setIsDiscardingAll(false);
    }
  });

  useEffect(() => {
    window.onUndoFileResult = (json) => handleUndoResult(json);
    window.onUndoAllFileResult = (json) => handleUndoAllResult(json);
    return () => {
      delete window.onUndoFileResult;
      delete window.onUndoAllFileResult;
    };
  }, []);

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
        onCancel={handleCancelUndo}
      />
      <DiscardAllDialog
        visible={confirmDiscardFiles !== null}
        onConfirm={handleConfirmDiscardAll}
        onCancel={handleCancelDiscardAll}
      />
    </div>
  );
};

export default StatusPanel;
