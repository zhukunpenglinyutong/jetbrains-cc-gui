import { memo, useCallback } from 'react';
import type { TFunction } from 'i18next';
import type { HistorySessionSummary } from '../../types';
import { formatTimeAgo } from './historyItemUtils';
import { HistorySelectionCheckbox } from './HistorySelectionCheckbox';
import { HistoryItemTitle } from './HistoryItemTitle';
import { HistoryItemActions } from './HistoryItemActions';
import { HistoryItemMeta } from './HistoryItemMeta';

// Re-exported from the extracted sibling so existing consumers
// (e.g. HistoryConfirmDialogs) keep their import paths.
export { formatTimeAgo, formatFileSize, highlightText, stopPropagationHandler } from './historyItemUtils';

export interface HistoryListItemProps {
  session: HistorySessionSummary;
  isEditing: boolean;
  isSelected: boolean;
  isSelectionMode: boolean;
  isCopied: boolean;
  isCopyFailed: boolean;
  isActiveSession: boolean;
  isRegeneratingTitle: boolean;
  editingTitle: string;
  searchQuery: string;
  t: TFunction;
  onItemClick: (session: HistorySessionSummary, isEditing: boolean) => void;
  onSelectionToggle: (sessionId: string) => void;
  onEditStart: (sessionId: string, currentTitle: string) => void;
  onEditSave: (sessionId: string, title: string) => void;
  onEditCancel: () => void;
  onEditTitleChange: (value: string) => void;
  onExport: (sessionId: string, title: string) => void;
  onDelete: (sessionId: string) => void;
  onFavorite: (sessionId: string) => void;
  onCopySessionId: (sessionId: string) => void;
  onRegenerateTitle: (sessionId: string) => void;
  onConvertToCliSession: (sessionId: string) => void;
}

export const HistoryListItem = memo(({
  session,
  isEditing,
  isSelected,
  isSelectionMode,
  isCopied,
  isCopyFailed,
  isActiveSession,
  isRegeneratingTitle,
  editingTitle,
  searchQuery,
  t,
  onItemClick,
  onSelectionToggle,
  onEditStart,
  onEditSave,
  onEditCancel,
  onEditTitleChange,
  onExport,
  onDelete,
  onFavorite,
  onCopySessionId,
  onRegenerateTitle,
  onConvertToCliSession,
}: HistoryListItemProps) => {
  const handleRowClick = useCallback(() => {
    onItemClick(session, isEditing);
  }, [onItemClick, session, isEditing]);

  return (
    <div
      className={`history-item ${isSelectionMode ? 'selection-mode' : ''} ${isSelected ? 'selected' : ''} ${isActiveSession ? 'active' : ''}`}
      tabIndex={isSelectionMode || isEditing ? undefined : 0}
      aria-current={isActiveSession || undefined}
      onKeyDown={e => {
        if (e.target === e.currentTarget && e.key === 'Enter') handleRowClick();
      }}
      onClick={handleRowClick}
    >
      <div className="history-item-header">
        {isSelectionMode && (
          <HistorySelectionCheckbox
            sessionId={session.sessionId}
            sessionTitle={session.title}
            isSelected={isSelected}
            disabled={session.running}
            t={t}
            onSelectionToggle={onSelectionToggle}
          />
        )}
        <HistoryItemTitle
          session={session}
          isEditing={isEditing}
          editingTitle={editingTitle}
          searchQuery={searchQuery}
          t={t}
          onEditSave={onEditSave}
          onEditCancel={onEditCancel}
          onEditTitleChange={onEditTitleChange}
        />
        {session.isFavorited && <span className="codicon codicon-star-full history-star" title={t('history.favorites')} />}
        {!isEditing && <div className="history-item-time">{formatTimeAgo(session.lastTimestamp, t)}</div>}
      </div>
      <div className="history-item-bottom">
        <HistoryItemMeta session={session} isActiveSession={isActiveSession} t={t} />
        {!isEditing && !isSelectionMode && (
          <HistoryItemActions
            session={session}
            isRegeneratingTitle={isRegeneratingTitle}
            isCopied={isCopied}
            isCopyFailed={isCopyFailed}
            isActiveSession={isActiveSession}
            onCopySessionId={onCopySessionId}
            onConvertToCliSession={onConvertToCliSession}
            t={t}
            onEditStart={onEditStart}
            onExport={onExport}
            onDelete={onDelete}
            onFavorite={onFavorite}
            onRegenerate={onRegenerateTitle}
          />
        )}
      </div>
    </div>
  );
});

HistoryListItem.displayName = 'HistoryListItem';
