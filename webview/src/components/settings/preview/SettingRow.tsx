import { useContext, createContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import PlayCircle from 'kubai-icons-react/line/icons/play-circle';
import type { KubaiIconComponent } from 'kubai-icons-react/line';
import { usePreview } from './PreviewProvider';
import { scenarios, withHint, type PreviewId, type PreviewRequest, type Scenario } from './catalog';
import styles from './rows.module.less';

export const Matches = createContext<Set<PreviewId> | null>(null);

export function SettingsGroup({ group, icon: Icon, children }: {
  group: Scenario; icon: KubaiIconComponent; children: ReactNode;
}) {
  const { t } = useTranslation();
  const matches = useContext(Matches);
  if (matches) return scenarios[group].some(id => matches.has(id)) ? <>{children}</> : null;
  return <section className={styles.group} aria-label={t('preview.groups.' + group)}>
    <h3><Icon size={17} trigger="parent" />{t('preview.groups.' + group)}</h3>
    {children}
  </section>;
}

type TriggerProps = PreviewRequest & { label?: string; hint?: string; iconOnly?: boolean };

export function PreviewTrigger({ label, hint, iconOnly, ...request }: TriggerProps) {
  const { t } = useTranslation();
  const open = usePreview();
  const name = label ?? t('preview.' + request.id + '.name');
  const title = t('preview.show', { name });
  return <button type="button" className={iconOnly ? styles.icon : styles.name}
    data-preview={request.id} aria-haspopup="dialog" title={title} aria-label={iconOnly ? title : undefined}
    onClick={event => {
      event.stopPropagation();
      open(request);
    }}>
    <span>{!iconOnly && name}<PlayCircle trigger="auto" size={14} /></span>
    {hint && <small>{hint}</small>}
  </button>;
}

export function SettingRow({ children, ...props }: TriggerProps & { children: ReactNode }) {
  const matches = useContext(Matches);
  if (matches && !matches.has(props.id)) return null;
  return <div className={styles.row} data-setting={props.id}>
    <PreviewTrigger {...props} />
    {children}
  </div>;
}

interface ToggleProps {
  id: PreviewId;
  checked: boolean;
  onChange: (enabled: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}

export function ToggleSetting({ id, checked, onChange, disabled, ariaLabel }: ToggleProps) {
  const { t } = useTranslation();
  return <SettingRow id={id} hint={withHint.has(id) ? t('preview.' + id + '.hint') : undefined}>
    <label className={styles.toggle}>
      <input type="checkbox" checked={checked} aria-label={ariaLabel ?? t('preview.' + id + '.name')}
        disabled={disabled} onChange={e => onChange(e.target.checked)} />
      <span />
    </label>
  </SettingRow>;
}

export function ShortcutChoice({ modified, onChange, disabled, label }: {
  modified: boolean; onChange: (modified: boolean) => void; disabled?: boolean; label: string;
}) {
  const mac = navigator.platform.startsWith('Mac');
  return <div className={styles.choice} role="group" aria-label={label}>
    {['Enter', mac ? '⌘ Enter' : 'Ctrl Enter'].map((key, index) => (
      <button key={key} type="button" disabled={disabled} aria-pressed={modified === Boolean(index)}
        onClick={() => { if (modified !== Boolean(index)) onChange(Boolean(index)); }}>{key}</button>
    ))}
  </div>;
}
