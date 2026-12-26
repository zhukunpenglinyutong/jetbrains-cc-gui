import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { HookEditorTarget, HookItem } from '../../../types/hooks';
import ConfirmDialog from '../../ConfirmDialog';
import type { UseHookManagementReturn } from '../hooks';
import HookEditorDialog from './HookEditorDialog';
import { FilterEmpty, ListGroup, ListSummary } from '../shared/GroupedList';
import list from '../shared/grouped-list.module.less';
import { HookRow, HookToolbar, type ProviderFilter, type ScopeFilter } from './HookList';
import styles from './style.module.less';
import { hookOperationMessage, isHookItem, matchesHookQuery, PROVIDER_ORDER, targetLocation } from './utils';
import { preserveHookLineEndings } from '../hooks/hookSourceDiff';

interface HooksSettingsSectionProps {
  management: UseHookManagementReturn;
}

const NOOP_TOGGLE = () => undefined;

export default function HooksSettingsSection({ management }: HooksSettingsSectionProps) {
  const { t } = useTranslation();
  const {
    catalog,
    hooksLoading: loading,
    loadHooks: onRefresh,
    editor,
    sourceLoading,
    mutationLoading,
    loadHookSource,
    reloadHookSource,
    saveHookSource,
    restoreHookSource,
    canRestore,
    lastBackupPath,
    sourceError,
    mutationError,
    toggleLoadingId,
    toggleError,
    toggleHook,
  } = management;
  const [provider, setProvider] = useState<ProviderFilter>('all');
  const [scope, setScope] = useState<ScopeFilter>('all');
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [selected, setSelected] = useState<HookEditorTarget | null>(null);
  const [draft, setDraft] = useState('');
  const [showDiff, setShowDiff] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [sharedToggle, setSharedToggle] = useState<{ item: HookItem; enabled: boolean } | null>(null);
  const preserveDraftOnReloadRef = useRef(false);
  const activeEditor = selected && editor && targetLocation(editor.item) === targetLocation(selected) ? editor : null;
  const hasDraftChanges = activeEditor?.content !== null && activeEditor?.content !== undefined
    && draft !== activeEditor.content;

  useEffect(() => {
    if (activeEditor && activeEditor.content !== null) {
      if (!preserveDraftOnReloadRef.current) {
        setDraft(activeEditor.content);
      }
      preserveDraftOnReloadRef.current = false;
    }
  }, [activeEditor]);

  useEffect(() => {
    setSelected((current) => {
      if (!current) {
        return current;
      }
      if (!isHookItem(current)) {
        return catalog.sources.find((source) => source.provider === current.provider
          && source.scope === current.scope
          && source.format === current.format
          && source.location === current.location) ?? current;
      }
      const exact = catalog.items.find((item) => item.sourceId === current.sourceId);
      if (exact) {
        return exact;
      }
      const sameIdentity = catalog.items.filter((item) => item.provider === current.provider
        && item.scope === current.scope
        && item.event === current.event
        && item.matcher === current.matcher
        && item.rawLocation === current.rawLocation);
      return sameIdentity.length === 1 ? sameIdentity[0]! : current;
    });
  }, [catalog.items, catalog.sources]);

  const openEditor = useCallback((target: HookEditorTarget) => {
    const location = targetLocation(target);
    setSelected(target);
    setDraft(editor && targetLocation(editor.item) === location && editor.content !== null ? editor.content : '');
    setShowDiff(false);
    setDiscardConfirmOpen(false);
    loadHookSource(target);
  }, [editor, loadHookSource]);

  const closeEditor = useCallback(() => {
    preserveDraftOnReloadRef.current = false;
    setSelected(null);
    setShowDiff(false);
    setDiscardConfirmOpen(false);
  }, []);

  const requestCloseEditor = useCallback(() => {
    if (discardConfirmOpen) {
      return;
    }
    if (hasDraftChanges) {
      setDiscardConfirmOpen(true);
      return;
    }
    closeEditor();
  }, [closeEditor, discardConfirmOpen, hasDraftChanges]);

  const resolveConflict = useCallback((preserveDraft: boolean) => {
    preserveDraftOnReloadRef.current = preserveDraft;
    setShowDiff(preserveDraft);
    reloadHookSource();
  }, [reloadHookSource]);

  const scopedAndSearchedItems = useMemo(
    () => catalog.items.filter((item) => (scope === 'all' || item.scope === scope)
      && matchesHookQuery(item, deferredQuery)),
    [catalog.items, deferredQuery, scope],
  );
  const providerCounts = useMemo<Record<ProviderFilter, number>>(() => ({
    all: scopedAndSearchedItems.length,
    codex: scopedAndSearchedItems.filter((item) => item.provider === 'codex').length,
    claude: scopedAndSearchedItems.filter((item) => item.provider === 'claude').length,
  }), [scopedAndSearchedItems]);
  const filteredItems = useMemo(
    () => provider === 'all' ? scopedAndSearchedItems
      : scopedAndSearchedItems.filter((item) => item.provider === provider),
    [provider, scopedAndSearchedItems],
  );

  const groups = useMemo(() => {
    const events = new Map<string, HookItem[]>();
    for (const source of PROVIDER_ORDER) {
      for (const item of filteredItems) {
        if (item.provider !== source) continue;
        const rows = events.get(item.event) ?? [];
        rows.push(item);
        events.set(item.event, rows);
      }
    }
    return events;
  }, [filteredItems]);
  const sourceIssueCount = catalog.sources.filter((source) => source.exists
    && source.validationIssues.length > 0).length;

  const changeDraft = useCallback((nextDraft: string) => {
    if (!mutationLoading) {
      setDraft(preserveHookLineEndings(nextDraft, activeEditor?.content ?? ''));
    }
  }, [activeEditor?.content, mutationLoading]);

  const requestToggle = useCallback((item: HookItem, enabled: boolean) => {
    if (item.provider === 'claude' && item.scope === 'PROJECT') {
      setSharedToggle({ item, enabled });
      return;
    }
    toggleHook?.(item, enabled);
  }, [toggleHook]);

  return (
    <section className={list.panel}>
      <HookToolbar
        provider={provider}
        scope={scope}
        query={query}
        counts={providerCounts}
        loading={loading}
        onProviderChange={setProvider}
        onScopeChange={setScope}
        onQueryChange={setQuery}
        onRefresh={onRefresh}
      />

      <div className={list.body} key={JSON.stringify([provider, scope, deferredQuery])}>
        {toggleError && (
          <div className={styles.pageNotice} role="alert">
            <span className="codicon codicon-error" aria-hidden="true" />
            <span>{t('settings.hooks.toggleFailed')}: {hookOperationMessage(toggleError, t)}</span>
          </div>
        )}
        {filteredItems.some(item => item.scope === 'PROJECT') && (
          <div className={styles.pageNotice} role="status">
            <span className="codicon codicon-warning" aria-hidden="true" />
            <span>{t('settings.hooks.sharedProjectWarning')}</span>
          </div>
        )}
        {sourceIssueCount > 0 && (
          <div className={styles.pageNotice} role="status">
            <span className="codicon codicon-warning" aria-hidden="true" />
            <span>{t('settings.hooks.sourceNotice', { count: sourceIssueCount })}</span>
          </div>
        )}

        {loading ? (
          <div className={styles.loadingList} aria-label={t('settings.hooks.loading')}>
            {[0, 1, 2].map(row => <span key={row} />)}
          </div>
        ) : groups.size === 0 ? (
          query || scope !== 'all' || provider !== 'all'
            ? <FilterEmpty onReset={() => { setProvider('all'); setScope('all'); setQuery(''); }} />
            : <div className={list.empty}>{t('settings.hooks.empty')}</div>
        ) : Array.from(groups, ([event, items]) => (
          <ListGroup key={event} title={event} count={items.length}>
            {items.map(item => <HookRow key={item.sourceId} item={item}
              expanded={expanded === item.sourceId} onExpand={setExpanded}
              toggleLoading={toggleLoadingId === item.sourceId}
              toggleDisabled={Boolean(toggleLoadingId) || !toggleHook}
              onEdit={openEditor} onToggle={toggleHook ? requestToggle : NOOP_TOGGLE} />)}
          </ListGroup>
        ))}
      </div>
      <ListSummary total={filteredItems.length} active={filteredItems.filter(item => item.enabled).length} />

      {selected && (
        <HookEditorDialog
          key={targetLocation(selected)}
          selected={selected}
          activeEditor={activeEditor}
          draft={draft}
          showDiff={showDiff}
          sourceLoading={sourceLoading}
          mutationLoading={mutationLoading}
          sourceError={sourceError}
          mutationError={mutationError}
          canRestore={canRestore}
          lastBackupPath={lastBackupPath}
          onDraftChange={changeDraft}
          onToggleDiff={() => setShowDiff((current) => !current)}
          onRestore={restoreHookSource}
          onSave={() => saveHookSource(draft)}
          onResolveConflict={resolveConflict}
          onDiscardConflict={closeEditor}
          onRequestClose={requestCloseEditor}
        />
      )}

      <ConfirmDialog
        isOpen={sharedToggle !== null}
        title={t('settings.hooks.sharedToggleTitle')}
        message={t('settings.hooks.sharedToggleMessage')}
        confirmText={t('settings.hooks.confirmSharedToggle')}
        cancelText={t('common.cancel')}
        onConfirm={() => {
          if (sharedToggle) toggleHook?.(sharedToggle.item, sharedToggle.enabled, true);
          setSharedToggle(null);
        }}
        onCancel={() => setSharedToggle(null)}
      />
      <ConfirmDialog
        isOpen={discardConfirmOpen}
        title={t('settings.hooks.discardChangesTitle')}
        message={t('settings.hooks.discardChangesMessage')}
        confirmText={t('settings.hooks.discardDraft')}
        cancelText={t('common.cancel')}
        onConfirm={closeEditor}
        onCancel={() => setDiscardConfirmOpen(false)}
      />
    </section>
  );
}
