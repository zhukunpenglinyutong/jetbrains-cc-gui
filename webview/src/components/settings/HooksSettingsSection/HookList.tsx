import Alert from 'kubai-icons-react/line/icons/triangle-alert';
import Refresh from 'kubai-icons-react/line/icons/sync';
import Search from 'kubai-icons-react/line/icons/search';
import SquareTerminal from 'kubai-icons-react/line/icons/square-terminal';
import Zap from 'kubai-icons-react/line/icons/zap';
import Loading from 'kubai-icons-react/line/icons/loader-circle';
import Ban from 'kubai-icons-react/line/icons/ban';
import Check from 'kubai-icons-react/line/icons/check';
import { PreviewTrigger } from '../preview/SettingRow';
import ChevronRight from 'kubai-icons-react/line/icons/chevron-right';
import Lock from 'kubai-icons-react/line/icons/lock';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { HookItem, HookProvider, HookScope } from '../../../types/hooks';
import styles from './style.module.less';
import { issueLabel, PROVIDER_LABELS, scopeLabel } from './utils';

export type ProviderFilter = 'all' | HookProvider;
export type ScopeFilter = 'all' | HookScope;

interface HookToolbarProps {
  provider: ProviderFilter;
  scope: ScopeFilter;
  query: string;
  counts: Record<ProviderFilter, number>;
  loading: boolean;
  onProviderChange: (provider: ProviderFilter) => void;
  onScopeChange: (scope: ScopeFilter) => void;
  onQueryChange: (query: string) => void;
  onRefresh: () => void;
}

const PROVIDER_FILTERS: ProviderFilter[] = ['all', 'codex', 'claude'];

const PROVIDER_ICON_STYLES: Record<HookProvider, string> = {
  codex: styles.providerIconCodex,
  claude: styles.providerIconClaude,
};

export function HookToolbar({
  provider,
  scope,
  query,
  counts,
  loading,
  onProviderChange,
  onScopeChange,
  onQueryChange,
  onRefresh,
}: HookToolbarProps) {
  const { t } = useTranslation();

  return (
    <div className={styles.toolbar}>
      <div className={styles.providerFilter} role="group" aria-label={t('settings.hooks.provider')}>
        {PROVIDER_FILTERS.map((value) => (
          <button
            key={value}
            type="button"
            className={`${styles.providerFilterButton} ${provider === value ? styles.providerFilterButtonActive : ''}`}
            aria-pressed={provider === value}
            onClick={() => onProviderChange(value)}
          >
            <span>{value === 'all' ? t('settings.hooks.all') : PROVIDER_LABELS[value]}</span>
            <span className={styles.filterCount}>{counts[value]}</span>
          </button>
        ))}
      </div>

      <div className={styles.toolbarActions}>
        <label className={styles.searchField}>
          <Search size={15} trigger="parent" aria-hidden />
          <span className={styles.visuallyHidden}>{t('settings.hooks.search')}</span>
          <input
            type="search"
            value={query}
            placeholder={t('settings.hooks.searchPlaceholder')}
            onChange={(event) => onQueryChange(event.target.value)}
          />
        </label>
        <select
          className={styles.scopeFilter}
          value={scope}
          aria-label={t('settings.hooks.scope')}
          onChange={(event) => onScopeChange(event.target.value as ScopeFilter)}
        >
          <option value="all">{t('settings.hooks.allScopes')}</option>
          <option value="GLOBAL">{t('settings.hooks.global')}</option>
          <option value="PROJECT">{t('settings.hooks.project')}</option>
          <option value="PROJECT_LOCAL">{t('settings.hooks.projectLocal')}</option>
        </select>
        <button
          type="button"
          className={styles.iconButton}
          onClick={onRefresh}
          disabled={loading}
          title={t('settings.hooks.refresh')}
          aria-label={t('settings.hooks.refresh')}
        >
          <Refresh size={15} trigger="parent" className={loading ? 'codicon-modifier-spin' : ''} aria-hidden />
        </button>
      </div>
    </div>
  );
}

interface HookGroupProps {
  provider: HookProvider;
  items: HookItem[];
  toggleLoadingId?: string | null;
  onEdit: (target: HookItem) => void;
  onToggle: (item: HookItem, enabled: boolean) => void;
}

export const HookGroup = memo(function HookGroup({
  provider,
  items,
  toggleLoadingId,
  onEdit,
  onToggle,
}: HookGroupProps) {
  const { t } = useTranslation();
  return (
    <section className={styles.hookGroup} aria-labelledby={`hook-group-${provider}`}>
      <div className={styles.groupHeader}>
        <h4 id={`hook-group-${provider}`}>{PROVIDER_LABELS[provider]}</h4>
        <span>{items.length}</span>
      </div>
      {provider === 'codex' && items.some((item) => item.toggleSupported) && (
        <p className={styles.groupHint}>{t('settings.hooks.nativeToggleHint')}</p>
      )}
      <div className={styles.groupList}>
        {items.map((item) => (
          <HookRow
            key={item.sourceId}
            item={item}
            toggleLoading={toggleLoadingId === item.sourceId}
            toggleDisabled={Boolean(toggleLoadingId)}
            onEdit={onEdit}
            onToggle={onToggle}
          />
        ))}
      </div>
    </section>
  );
});

interface HookRowProps {
  item: HookItem;
  toggleLoading: boolean;
  toggleDisabled: boolean;
  onEdit: (item: HookItem) => void;
  onToggle: (item: HookItem, enabled: boolean) => void;
}

const HookRow = memo(function HookRow({ item, toggleLoading, toggleDisabled, onEdit, onToggle }: HookRowProps) {
  const { t } = useTranslation();
  const validationSummary = item.validationIssues.map((issue) => issueLabel(issue, t)).join('; ');
  const toggleSupported = item.toggleSupported || item.managedToggleSupported;
  const editSupported = item.editSupported !== false;
  const summary = [item.command || t('settings.hooks.noCommand'), item.matcher].filter(Boolean).join(' · ');

  return (
    <article className={`${styles.hookCard} ${!item.enabled ? styles.hookCardDisabled : ''}`}>
      {toggleSupported && (
        <button
          type="button"
          className={`${styles.toggleButton} ${item.enabled ? styles.toggleButtonEnabled : styles.toggleButtonDisabled}`}
          onClick={() => onToggle(item, !item.enabled)}
          disabled={toggleDisabled}
          aria-busy={toggleLoading}
          aria-pressed={item.enabled}
          aria-label={item.enabled ? t('settings.hooks.disable') : t('settings.hooks.enable')}
          title={item.enabled ? t('settings.hooks.disable') : t('settings.hooks.enable')}
        >
          {toggleLoading ? <Loading className="codicon-modifier-spin" size={14} trigger="parent" />
            : item.enabled ? <Check size={14} trigger="parent" /> : <Ban size={14} trigger="parent" />}
        </button>
      )}
      <div className={styles.hookCardMain}>
        <span className={`${styles.providerIcon} ${PROVIDER_ICON_STYLES[item.provider]}`} aria-hidden="true">
          {item.provider === 'claude' ? <Zap size={16} trigger="parent" /> : <SquareTerminal size={16} trigger="parent" />}
        </span>
        <span className={styles.rowIdentity}>
          <span className={styles.rowTitleLine}>
            {toggleSupported ? <PreviewTrigger id="hook" label={item.event} /> : <strong>{item.event}</strong>}
            <span className={styles.scopeBadge}>{scopeLabel(item.scope, t)}</span>
            {item.validationIssues.length > 0 && (
              <span className={styles.warningStatus} title={validationSummary}>
                <Alert size={14} trigger="parent" aria-hidden />
                {t('settings.hooks.validationWarning')}
              </span>
            )}
            {!editSupported && <span className={styles.readOnlyBadge}>{t('settings.hooks.readOnly')}</span>}
          </span>
          <span className={styles.rowSummary} title={summary}>
            <code>{item.command || t('settings.hooks.noCommand')}</code>
            {item.matcher && <><span aria-hidden="true">·</span><span>{item.matcher}</span></>}
          </span>
        </span>
        <button type="button" className={styles.rowIndicator}
          onClick={() => onEdit(item)}
          disabled={!editSupported}
          title={editSupported ? t('settings.hooks.editSource') : issueLabel(item.readOnlyReason ?? 'LINKED_SOURCE_READ_ONLY', t)}
          aria-label={`${editSupported ? t('settings.hooks.editSource') : t('settings.hooks.readOnly')}: ${item.event}`}
        >
          {editSupported ? <ChevronRight size={14} trigger="parent" /> : <Lock size={14} trigger="parent" />}
        </button>
      </div>
    </article>
  );
});
