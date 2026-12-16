import ConfirmDialog from '../ConfirmDialog';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { HistoryData, HistorySessionSummary } from '../../types';
import { sendBridgeEvent } from '../../utils/bridge';
import { copyToClipboard } from '../../utils/copyUtils';
import { HistoryListItem } from './HistoryListItem';
import { HistoryHeader } from './HistoryHeader';
import { HistorySessionList } from './HistorySessionList';
import { HistoryConfirmDialogs } from './HistoryConfirmDialogs';
import { HistoryLoadingState, HistoryErrorState } from './HistoryStatusView';
import { historyForProvider } from '../../utils/historyProvider';
import { useHistorySessions, type HistoryOrder, type HistoryPeriod } from './useHistorySessions';
import { useHistorySelection } from './useHistorySelection';

// Deep search timeout (milliseconds)
const DEEP_SEARCH_TIMEOUT_MS = 30000;

interface HistoryViewProps {
  historyData: HistoryData | null;
  currentProvider?: string;
  onBack?: () => void;
  currentSessionId?: string | null; // Active session ID; its row must not offer conversion
  currentSessionBusy?: boolean;
  onLoadSession: (sessionId: string, provider?: string, model?: string, agent?: string) => void;
  onDeleteSession: (sessionId: string) => void; // Delete session callback
  onDeleteSessions: (sessionIds: string[]) => void; // Batch delete sessions callback
  onExportSession: (sessionId: string, title: string) => void; // Export session callback
  onToggleFavorite: (sessionId: string) => void; // Toggle favorite callback
  onUpdateTitle: (sessionId: string, newTitle: string) => void; // Update title callback
  onRegenerateTitle: (sessionId: string) => void; // Request AI title regeneration from session content
  regeneratingTitleSessionIds: ReadonlySet<string>; // Sessions with regeneration in flight (shared with the chat-header button)
  onConvertToCliSession: (sessionId: string) => void; // Convert sidechain session to CLI session callback
}

// A provider change must discard selection, menus, pending confirmations and search.
function HistoryView(props: HistoryViewProps) {
  const provider = props.currentProvider || 'claude';
  const scoped = useMemo(() => historyForProvider(props.historyData, provider), [props.historyData, provider]);
  return <ProviderHistory key={provider} {...props} currentProvider={provider} historyData={scoped} />;
}

const ProviderHistory = ({
  historyData, currentProvider, onBack, currentSessionId, currentSessionBusy, onLoadSession,
  onDeleteSession, onDeleteSessions, onExportSession, onToggleFavorite, onUpdateTitle,
  onRegenerateTitle, regeneratingTitleSessionIds, onConvertToCliSession,
}: HistoryViewProps) => {
  const { t } = useTranslation();
  const [pendingDirectorySession, setPendingDirectorySession] = useState<HistorySessionSummary | null>(null);
  const [collapsed, setCollapsed] = useState<Set<HistoryPeriod>>(() => new Set());
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [entrypoint, setEntrypoint] = useState('');
  const [order, setOrder] = useState<HistoryOrder>('recent');
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null); // Session ID pending deletion
  const [convertingSessionId, setConvertingSessionId] = useState<string | null>(null); // Session ID pending conversion
  const [inputValue, setInputValue] = useState(''); // Immediate value of search input
  const [searchQuery, setSearchQuery] = useState(''); // Actual search keyword (debounced)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null); // Session ID being edited
  const [editingTitle, setEditingTitle] = useState(''); // Title content being edited
  const [isDeepSearching, setIsDeepSearching] = useState(false); // Deep search in-progress state
  const deepSearchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null); // Deep search timeout timer
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null); // Copy status timeout timer
  const [copiedSessionId, setCopiedSessionId] = useState<string | null>(null); // Track which session ID was copied
  const [copyFailedSessionId, setCopyFailedSessionId] = useState<string | null>(null); // Track which session ID copy failed

  const { groups, entrypoints, count, total } = useHistorySessions(historyData, searchQuery, favoritesOnly, entrypoint, order);
  const hasFilters = !!searchQuery || favoritesOnly || !!entrypoint;
  const cursor = currentProvider === 'codex' && historyData?.source === 'native' && historyData.partial
    ? historyData.cursor : null;
  const loadNextPage = useCallback(() => window.loadCodexHistoryPage?.(cursor), [cursor]);
  const canLoadMore = cursor != null && !!window.loadCodexHistoryPage;
  // A local filter or collapsed group can hide every new row. Keep a manual
  // fallback there and only prefetch on scroll, so we don't fetch every page.
  const autoFill = canLoadMore && !hasFilters && collapsed.size === 0;
  const visibleGroups = useMemo(() => groups.map(group => {
    if (currentProvider !== 'codex' || !currentSessionId) return group;
    return { ...group, sessions: group.sessions.map(session => {
      if (session.sessionId !== currentSessionId) return session;
      // The current window knows the live turn state. Keep foreign writer protection.
      const running = Boolean(currentSessionBusy) || session.ownedElsewhere === true;
      return Boolean(session.running) === running ? session : { ...session, running };
    }) };
  }), [groups, currentProvider, currentSessionId, currentSessionBusy]);
  const sessions = useMemo(() => visibleGroups.flatMap(group =>
    collapsed.has(group.period) ? [] : group.sessions), [visibleGroups, collapsed]);
  const toggleGroup = (period: HistoryPeriod) => {
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(period)) next.delete(period);
      else next.add(period);
      return next;
    });
  };
  const {
    isSelectionMode,
    selectedSessionIds,
    selectedCount,
    allVisibleSelected,
    isDeletingSelected,
    enterSelectionMode,
    exitSelectionMode,
    toggleSessionSelection,
    toggleSelectAllVisible,
    confirmDeleteSelected,
    startDeleteSelected,
    cancelDeleteSelected,
  } = useHistorySelection(sessions, onDeleteSessions);

  // Clean up all timeout timers on unmount
  useEffect(() => {
    return () => {
      if (deepSearchTimeoutRef.current) {
        clearTimeout(deepSearchTimeoutRef.current);
        deepSearchTimeoutRef.current = null;
      }
      if (copyTimeoutRef.current) {
        clearTimeout(copyTimeoutRef.current);
        copyTimeoutRef.current = null;
      }
    };
  }, []);

  // Debounce: update search keyword 300ms after input stops
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchQuery(inputValue.trim());
    }, 300);

    return () => clearTimeout(timer);
  }, [inputValue]);

  // When history data content updates, stop deep search state and clean up timeout timer.
  // Depend on stable content fields so an existing history list refresh also clears the spinner.
  useEffect(() => {
    if (historyData) {
      clearTimeout(deepSearchTimeoutRef.current ?? undefined);
      deepSearchTimeoutRef.current = null;
      setIsDeepSearching(false);
    }
  }, [historyData?.success, historyData?.total, historyData?.sessions]);

  const canDelete = useCallback((id: string) =>
    sessions.some(session => session.sessionId === id && !session.running), [sessions]);

  const handleDeleteRequest = useCallback((sessionId: string) => {
    if (!canDelete(sessionId)) return;
    setDeletingSessionId(sessionId);
  }, [canDelete]);

  const handleExportRequest = useCallback((sessionId: string, title: string) => {
    onExportSession(sessionId, title);
  }, [onExportSession]);

  const handleFavoriteRequest = useCallback((sessionId: string) => {
    onToggleFavorite(sessionId);
  }, [onToggleFavorite]);

  const confirmDelete = useCallback(() => {
    if (deletingSessionId && canDelete(deletingSessionId)) {
      onDeleteSession(deletingSessionId);
      setDeletingSessionId(null);
    }
  }, [deletingSessionId, canDelete, onDeleteSession]);

  useEffect(() => {
    if (deletingSessionId && !canDelete(deletingSessionId)) {
      setDeletingSessionId(null);
    }
  }, [deletingSessionId, canDelete]);

  const cancelDelete = useCallback(() => {
    setDeletingSessionId(null);
  }, []);

  const handleEditStart = useCallback((sessionId: string, currentTitle: string) => {
    setEditingSessionId(sessionId);
    setEditingTitle(currentTitle);
  }, []);

  const handleEditSave = useCallback((sessionId: string, title: string) => {
    const trimmedTitle = title.trim();

    if (!trimmedTitle) {
      return; // Title cannot be empty
    }

    if (trimmedTitle.length > 50) {
      return;
    }

    onUpdateTitle(sessionId, trimmedTitle);
    setEditingSessionId(null);
    setEditingTitle('');
  }, [onUpdateTitle]);

  const handleEditCancel = useCallback(() => {
    setEditingSessionId(null);
    setEditingTitle('');
  }, []);

  const handleCopySessionId = useCallback(async (sessionId: string) => {
    if (copyTimeoutRef.current) {
      clearTimeout(copyTimeoutRef.current);
      copyTimeoutRef.current = null;
    }
    const success = await copyToClipboard(sessionId);
    if (success) {
      setCopiedSessionId(sessionId);
      setCopyFailedSessionId(null);
    } else {
      setCopyFailedSessionId(sessionId);
      setCopiedSessionId(null);
    }
    copyTimeoutRef.current = setTimeout(() => {
      setCopiedSessionId(null);
      setCopyFailedSessionId(null);
      copyTimeoutRef.current = null;
    }, 2000);
  }, []);

  const handleItemClick = useCallback((session: HistorySessionSummary, isEditing: boolean) => {
    if (isSelectionMode) {
      toggleSessionSelection(session.sessionId);
      return;
    }
    if (!isEditing) {
      if (session.requiresCwdConfirmation && session.cwd) {
        setPendingDirectorySession(session);
        return;
      }
      onLoadSession(session.sessionId, session.provider, session.model, session.agent);
    }
  }, [isSelectionMode, toggleSessionSelection, onLoadSession]);

  const handleDeepSearch = useCallback(() => {
    if (isDeepSearching) return;

    sendBridgeEvent('deep_search_history', currentProvider || 'claude');

    clearTimeout(deepSearchTimeoutRef.current ?? undefined);

    deepSearchTimeoutRef.current = setTimeout(() => {
      setIsDeepSearching(false);
      deepSearchTimeoutRef.current = null;
    }, DEEP_SEARCH_TIMEOUT_MS);

    setIsDeepSearching(true);
  }, [isDeepSearching, currentProvider]);

  const handleConvertRequest = useCallback((sessionId: string) => {
    setConvertingSessionId(sessionId);
  }, []);

  // AI title regeneration for Claude sessions.
  // Spinner state and the result callback live in shared app-level state
  // (SessionContext + sessionCallbacks) so the chat-header button shares them.

  const handleRegenerateRequest = useCallback((sessionId: string) => {
    onRegenerateTitle(sessionId);
  }, [onRegenerateTitle]);

  const confirmConvert = useCallback(() => {
    if (convertingSessionId) {
      onConvertToCliSession(convertingSessionId);
      setConvertingSessionId(null);
    }
  }, [convertingSessionId, onConvertToCliSession]);

  const cancelConvert = useCallback(() => {
    setConvertingSessionId(null);
  }, []);

  const navigateHistory = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const target = event.target as HTMLElement;
    if (!target.matches('.history-item, .history-search-input')) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.history-item[tabindex]'));
    const index = rows.indexOf(target) + (event.key === 'ArrowDown' ? 1 : -1);
    if (rows[index]) {
      event.preventDefault();
      rows[index].focus({ preventScroll: true });
      rows[index].scrollIntoView({ block: 'nearest' });
    }
  };

  const renderHistoryItem = (session: HistorySessionSummary) => (
    <HistoryListItem
      session={session}
      isEditing={editingSessionId === session.sessionId}
      isSelected={selectedSessionIds.has(session.sessionId)}
      isSelectionMode={isSelectionMode}
      isCopied={copiedSessionId === session.sessionId}
      isCopyFailed={copyFailedSessionId === session.sessionId}
      isActiveSession={currentSessionId === session.sessionId}
      isRegeneratingTitle={currentProvider === 'claude' && regeneratingTitleSessionIds.has(session.sessionId)}
      editingTitle={editingSessionId === session.sessionId ? editingTitle : ''}
      searchQuery={searchQuery}
      t={t}
      onItemClick={handleItemClick}
      onSelectionToggle={toggleSessionSelection}
      onEditStart={handleEditStart}
      onEditSave={handleEditSave}
      onEditCancel={handleEditCancel}
      onEditTitleChange={setEditingTitle}
      onExport={handleExportRequest}
      onDelete={handleDeleteRequest}
      onFavorite={handleFavoriteRequest}
      onCopySessionId={handleCopySessionId}
      onRegenerateTitle={handleRegenerateRequest}
      onConvertToCliSession={handleConvertRequest}
    />
  );

  return (
    <div className="history-view" onKeyDown={navigateHistory}>
      <HistoryHeader
        isSelectionMode={isSelectionMode}
        selectedCount={selectedCount}
        onBack={onBack}
        ready={!!historyData?.success}
        favoritesOnly={favoritesOnly}
        onFavoritesChange={only => { setFavoritesOnly(only); setCollapsed(new Set()); }}
        entrypoint={entrypoint}
        entrypoints={entrypoints}
        onEntrypointChange={type => { setEntrypoint(type); setCollapsed(new Set()); }}
        order={order}
        onOrderChange={setOrder}
        allVisibleSelected={allVisibleSelected}
        visibleCount={count}
        isDeepSearching={isDeepSearching}
        inputValue={inputValue}
        t={t}
        onEnterSelectionMode={() => { handleEditCancel(); enterSelectionMode(); }}
        onExitSelectionMode={exitSelectionMode}
        onToggleSelectAllVisible={toggleSelectAllVisible}
        onStartDeleteSelected={startDeleteSelected}
        onDeepSearch={handleDeepSearch}
        onInputChange={value => { setInputValue(value); setCollapsed(new Set()); }}
      />
      {!historyData ? <HistoryLoadingState t={t} /> : !historyData.success ? (
        <HistoryErrorState error={historyData.error} t={t} />
      ) : (
        <>
          <HistorySessionList
            key={JSON.stringify([searchQuery, favoritesOnly, entrypoint, order])}
            groups={visibleGroups}
            collapsed={collapsed}
            onToggleGroup={toggleGroup}
            renderItem={renderHistoryItem}
            hasFilters={hasFilters}
            onNearEnd={canLoadMore && !historyData.pageStatus ? loadNextPage : undefined}
            autoFill={autoFill}
            t={t}
          />
          <div className="history-footer">
            <span>{t(total === undefined ? 'history.totalSessionsOnly' : 'history.totalSessions', { count, total })}</span>
            {canLoadMore && historyData.pageStatus === 'loading' && (
              <span role="status">{t('common.loading')}</span>
            )}
            {canLoadMore && historyData.pageStatus !== 'loading' && (!autoFill || historyData.pageStatus === 'error') && (
              <button type="button" className="history-toolbar-btn" onClick={loadNextPage}>
                {historyData.pageStatus === 'error' ? t('startupHistory.retry') : t('history.loadMore')}
              </button>
            )}
          </div>
        </>
      )}
      <ConfirmDialog
        isOpen={pendingDirectorySession !== null}
        title={t('history.confirmDirectoryTitle', 'Open session in another directory?')}
        message={t('history.confirmDirectoryMessage', 'Commands and file changes will run in the directory shown below.')}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        onCancel={() => setPendingDirectorySession(null)}
        onConfirm={() => {
          if (pendingDirectorySession) {
            onLoadSession(pendingDirectorySession.sessionId, pendingDirectorySession.provider,
              pendingDirectorySession.model, pendingDirectorySession.agent);
          }
          setPendingDirectorySession(null);
        }}
      >
        <code style={{ overflowWrap: 'anywhere' }}>{pendingDirectorySession?.cwd}</code>
      </ConfirmDialog>
      <HistoryConfirmDialogs
        deletingSessionId={deletingSessionId}
        convertingSessionId={convertingSessionId}
        isDeletingSelected={isDeletingSelected}
        selectedCount={selectedCount}
        t={t}
        onCancelDelete={cancelDelete}
        onConfirmDelete={confirmDelete}
        onCancelConvert={cancelConvert}
        onConfirmConvert={confirmConvert}
        onCancelDeleteSelected={cancelDeleteSelected}
        onConfirmDeleteSelected={confirmDeleteSelected}
      />
    </div>
  );
};

export default HistoryView;
