import { Menu } from '@base-ui/react/menu';
import { useId, useRef, useState, type MouseEventHandler, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Chevron from 'kubai-icons-react/line/icons/chevron-right';
import Help from 'kubai-icons-react/line/icons/circle-help';
import Loading from 'kubai-icons-react/line/icons/loader-circle';
import More from 'kubai-icons-react/line/icons/more-horizontal';
import Plus from 'kubai-icons-react/line/icons/plus';
import Refresh from 'kubai-icons-react/line/icons/sync';
import Search from 'kubai-icons-react/line/icons/search';
import X from 'kubai-icons-react/line/icons/x';
import ListboxSelect, { type ListboxSelectOption } from './ListboxSelect';
import styles from './grouped-list.module.less';

export function ListHeader({ title, shortTitle, help, onHelp, refresh, loading, onRefresh, beforeRefresh, children, className }: {
  title: string; shortTitle?: string; help: string; onHelp: () => void; refresh: string; loading: boolean;
  onRefresh: () => void; beforeRefresh?: ReactNode; children?: ReactNode; className?: string;
}) {
  return <header className={`${styles.heading} ${className ?? ''}`}>
    <h3 title={title} aria-label={title}>
      {shortTitle ? <><span className={styles.full}>{title}</span><span className={styles.short}>{shortTitle}</span></> : title}
    </h3>
    <button type="button" className={styles.tool} title={help} aria-label={help} onClick={onHelp}>
      <Help size={14} trigger="none" aria-hidden />
    </button>
    <div className={styles.tools}>
      {beforeRefresh}
      <button type="button" className={styles.tool} title={refresh} aria-label={refresh} disabled={loading} onClick={onRefresh}>
        <Refresh size={15} trigger="none" className={loading ? 'codicon-modifier-spin' : ''} aria-hidden />
      </button>
      {children}
    </div>
  </header>;
}

export function ActionMenu({ label, add, disabled, actions }: {
  label: string; add?: boolean; disabled?: boolean;
  actions: { label: string; icon: ReactNode; run: () => void; danger?: boolean }[];
}) {
  return <Menu.Root modal={false}>
    <Menu.Trigger className={add ? `${styles.add} add-btn` : styles.tool} disabled={disabled} title={label} aria-label={label}>
      {add ? <><Plus size={14} trigger="none" aria-hidden /><span>{label}</span></> : <More size={15} trigger="none" aria-hidden />}
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Positioner align="end" sideOffset={4} className={styles.positioner}>
        <Menu.Popup aria-label={label} className={styles.menu}>
          {actions.map(action => <Menu.Item key={action.label} onClick={action.run} className={action.danger ? styles.danger : undefined}>
            {action.icon}{action.label}
          </Menu.Item>)}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>;
}

export function ListTabs<T extends string>({ label, options, value, onChange }: {
  label: string; options: { value: T; label: string; count?: number }[]; value: T; onChange: (value: T) => void;
}) {
  return <div className={styles.tabs} role="group" aria-label={label}>
    {options.map(tab => <button key={tab.value} type="button" aria-pressed={tab.value === value}
      title={tab.label} onClick={() => onChange(tab.value)}>
      <span>{tab.label}</span>
      {tab.count !== undefined && <span className={styles.count}>{tab.count}</span>}
    </button>)}
  </div>;
}

export function ListSearch<T extends string>({ query, onQueryChange, placeholder, searchLabel, options, value, label, onChange }: {
  query: string; onQueryChange: (query: string) => void; placeholder: string; searchLabel?: string;
  options: (ListboxSelectOption & { value: T })[]; value: T; label: string; onChange: (value: T) => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  return <div className={styles.filters}>
    <div className={styles.search}>
      <Search size={14} trigger="none" aria-hidden />
      <input ref={input} type="search" value={query} placeholder={placeholder} aria-label={searchLabel ?? placeholder}
        onChange={event => onQueryChange(event.target.value)} />
      {query && <button type="button" aria-label={t('mcp.clear')} onClick={() => {
        onQueryChange('');
        input.current?.focus();
      }}><X size={13} trigger="none" aria-hidden /></button>}
    </div>
    <ListboxSelect compact value={value} options={options} ariaLabel={label} onChange={next => onChange(next as T)} />
  </div>;
}

export function ListGroup({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  const id = useId();
  const [expanded, setExpanded] = useState(true);
  return <section className={styles.group}>
    <h4>
      <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(open => !open)}>
        <Chevron size={13} trigger="none" aria-hidden />
        <span title={title}>{title}</span><span className={styles.count}>{count}</span>
      </button>
    </h4>
    <div id={id} className={styles.rows} hidden={!expanded}>{expanded && children}</div>
  </section>;
}

export function ListEntry({ className, enabled, expanded, onExpand, title, icon, label, controls, children }: {
  className?: string; enabled: boolean; expanded: boolean; onExpand: () => void; title: string;
  icon?: ReactNode; label: ReactNode; controls: ReactNode; children: () => ReactNode;
}) {
  const id = useId();
  const entry = useRef<HTMLElement>(null);
  const toggle = () => {
    onExpand();
    // Reveal details only on explicit expansion, never on refresh or search.
    if (!expanded) requestAnimationFrame(() => entry.current?.scrollIntoView?.({ block: 'nearest' }));
  };
  return <article ref={entry} className={`${styles.entry} ${className ?? ''}`} data-expanded={expanded} data-disabled={!enabled}>
    <div className={styles.row}>
      <button type="button" className={styles.identity} title={title} onClick={toggle}
        aria-expanded={expanded} aria-controls={expanded ? id : undefined}>
        {icon && <span className={styles.lead} aria-hidden>
          {icon}<Chevron size={15} trigger="none" />
        </span>}
        {label}
      </button>
      {controls}
    </div>
    {expanded && <div id={id} className={styles.details}>{children()}</div>}
  </article>;
}

export function ListSwitch({ enabled, label, title, busy, disabled, onToggle }: {
  enabled: boolean; label: string; title: string; busy?: boolean; disabled?: boolean;
  onToggle: MouseEventHandler<HTMLButtonElement>;
}) {
  return <button type="button" className={styles.toggle} role="switch" aria-checked={enabled}
    aria-label={label} title={title} aria-busy={busy} disabled={busy || disabled} onClick={onToggle}>
    {busy ? <Loading size={14} trigger="none" className="codicon-modifier-spin" aria-hidden /> : <span />}
  </button>;
}

export function ListSummary({ total, active, connections = false }: {
  total: number; active: number; connections?: boolean;
}) {
  const { t } = useTranslation();
  return <footer className={styles.summary} aria-live="polite">
    <span>{t('settings.lists.total', { count: total })}</span>
    <span>{active} {t(connections ? 'mcp.statusConnected' : 'settings.hooks.enabled')}</span>
    <span>{total - active} {t(connections ? 'mcp.notConnected' : 'settings.hooks.disabled')}</span>
  </footer>;
}

export function FilterEmpty({ onReset }: { onReset: () => void }) {
  const { t } = useTranslation();
  return <div className={styles.empty}>
    <Search size={22} trigger="none" aria-hidden />
    {t('settings.lists.empty')}
    <button type="button" className={styles.add} onClick={onReset}>{t('settings.lists.clear')}</button>
  </div>;
}
