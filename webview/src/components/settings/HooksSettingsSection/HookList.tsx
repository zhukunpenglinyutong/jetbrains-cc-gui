import Alert from 'kubai-icons-react/line/icons/triangle-alert';
import SquareTerminal from 'kubai-icons-react/line/icons/square-terminal';
import Zap from 'kubai-icons-react/line/icons/zap';
import Lock from 'kubai-icons-react/line/icons/lock';
import Pencil from 'kubai-icons-react/line/icons/pencil-line';
import { memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { HookItem, HookProvider, HookScope } from '../../../types/hooks';
import { PreviewTrigger } from '../preview/SettingRow';
import { ListEntry, ListHeader, ListSearch, ListSwitch, ListTabs } from '../shared/GroupedList';
import styles from '../shared/grouped-list.module.less';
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

export function HookToolbar({
  provider, scope, query, counts, loading, onProviderChange, onScopeChange, onQueryChange, onRefresh,
}: HookToolbarProps) {
  const { t } = useTranslation();
  const [help, setHelp] = useState(false);
  return <div className={styles.header}>
    <ListHeader title={t('settings.hooks.title')} help={t('settings.hooks.description')} onHelp={() => setHelp(!help)}
      refresh={t('settings.hooks.refresh')} onRefresh={onRefresh} loading={loading} />
    {help && <div className={styles.help} role="status">
      {t('settings.hooks.description')} {t('settings.hooks.nativeToggleHint')}
    </div>}
    <ListTabs<ProviderFilter> value={provider} label={t('settings.hooks.provider')} onChange={onProviderChange}
      options={[
        { value: 'all', label: t('settings.hooks.all'), count: counts.all },
        { value: 'codex', label: PROVIDER_LABELS.codex, count: counts.codex },
        { value: 'claude', label: PROVIDER_LABELS.claude, count: counts.claude },
      ]} />
    <ListSearch<ScopeFilter> query={query} onQueryChange={onQueryChange} searchLabel={t('settings.hooks.search')}
      placeholder={t('settings.hooks.searchPlaceholder')} label={t('settings.hooks.scope')}
      value={scope} onChange={onScopeChange} options={[
        { value: 'all', label: t('settings.hooks.allScopes') },
        { value: 'GLOBAL', label: t('settings.hooks.global') },
        { value: 'PROJECT', label: t('settings.hooks.project') },
        { value: 'PROJECT_LOCAL', label: t('settings.hooks.projectLocal') },
      ]} />
  </div>;
}

interface HookRowProps {
  item: HookItem;
  expanded: boolean;
  onExpand: (id: string | null) => void;
  toggleLoading: boolean;
  toggleDisabled: boolean;
  onEdit: (item: HookItem) => void;
  onToggle: (item: HookItem, enabled: boolean) => void;
}

// Shorten only simple script invocations. Leave arguments and shell expressions intact.
function commandLabel(command: string) {
  const match = /^(?:(?:bash|sh|node|python3?)\s+)?(?:[^\s"';&|]+[/\\])?([^/\\\s"';&|]+\.(?:[cm]?js|py|sh|ts|ps1))$/i.exec(command.trim());
  return match?.[1] ?? command;
}

export const HookRow = memo(function HookRow({
  item, expanded, onExpand, toggleLoading, toggleDisabled, onEdit, onToggle,
}: HookRowProps) {
  const { t } = useTranslation();
  const toggleSupported = item.toggleSupported || item.managedToggleSupported;
  const editSupported = item.editSupported !== false;
  const validation = item.validationIssues.map(issue => issueLabel(issue, t)).join(' · ');
  const provider = PROVIDER_LABELS[item.provider];
  const scope = scopeLabel(item.scope, t);
  const command = item.command || t('settings.hooks.noCommand');
  const summary = [provider, scope, command, item.matcher].filter(Boolean).join(' · ');
  const Icon = item.provider === 'codex' ? SquareTerminal : Zap;
  return (
    <ListEntry enabled={item.enabled} expanded={expanded} title={summary}
      onExpand={() => onExpand(expanded ? null : item.sourceId)} icon={<Icon size={15} trigger="none" />}
      label={<>
        <code className={styles.name}>{commandLabel(command)}</code>
        {validation && <Alert className={styles.warning} size={14} trigger="none" aria-label={validation} />}
        <span className={styles.meta}>{provider}</span>
        {!editSupported && <Lock size={14} trigger="none" aria-label={t('settings.hooks.readOnly')} />}
      </>}
      controls={toggleSupported && <ListSwitch enabled={item.enabled} busy={toggleLoading} disabled={toggleDisabled}
        title={t(item.enabled ? 'settings.hooks.disable' : 'settings.hooks.enable')}
        label={`${item.event} · ${summary}`} onToggle={() => onToggle(item, !item.enabled)} />}>
      {() => <>
        <p>{provider} · {scope}</p>
        <code>{command}</code>
        {item.matcher && <p className={styles.hint}>{t('settings.hooks.matcher')} · {item.matcher}</p>}
        {validation && <p className={styles.warning}>{validation}</p>}
        {item.provider === 'codex' && item.toggleSupported && <p className={styles.hint}>{t('settings.hooks.nativeToggleHint')}</p>}
        {!editSupported && <p className={styles.hint}>{issueLabel(item.readOnlyReason ?? 'LINKED_SOURCE_READ_ONLY', t)}</p>}
        <div className={styles.actions}>
          {toggleSupported && <PreviewTrigger id="hook" label={t('settings.lists.preview')} />}
          {editSupported && <button type="button" onClick={() => onEdit(item)}
            title={t('settings.hooks.editSource')} aria-label={`${t('settings.hooks.editSource')}: ${item.event}`}>
            <Pencil size={14} trigger="none" aria-hidden />{t('settings.hooks.editSource')}
          </button>}
        </div>
      </>}
    </ListEntry>
  );
});
