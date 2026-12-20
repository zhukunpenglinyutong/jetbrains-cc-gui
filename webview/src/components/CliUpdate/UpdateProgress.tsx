import { useEffect, useId, useReducer } from 'react';
import { useTranslation } from 'react-i18next';
import type { CliToolDefinition } from '../../types/cliTool';
import { ProviderModelIcon } from '../shared/ProviderModelIcon';
import { type Job, phases } from './CliUpdateProvider';
import type { CliUpdate } from './useCliUpdate';
import { useUpdatePopup } from './useUpdatePopup';
import styles from './style.module.less';

interface Props {
  tool: CliToolDefinition;
  result: CliUpdate;
  job?: Job;
  title: string;
  caption: string;
  onDetails: () => void;
}

export function UpdateProgress({ tool, result, job, title, caption, onDetails }: Props) {
  const { t } = useTranslation();
  const panelId = useId();
  const { buttonRef, dropdownRef, open, setOpen, close, onKeyDown, style } = useUpdatePopup('left');
  const steps = job?.steps ?? [];
  const running = steps.length > 0 && job?.finished === undefined;
  const success = job?.status === 'updated';
  const failed = steps.length > 0 && !running && !success;
  const details = t('settings.cli.update.details');
  const triggerLabel = title + ' · ' + details;

  // Only the notice ticks. The provider keeps the timestamps across view changes.
  const [, tick] = useReducer(value => value + 1, 0);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [running]);

  const end = job?.finished ?? Date.now();
  const duration = (start: number, until = end) =>
    Math.max(0, Math.floor((until - start) / 1000)) + t('common.seconds');
  const elapsed = steps.length ? duration(steps[0].started) : '';
  const active = steps.at(-1)?.phase;

  return (
    <div className={styles.progress} onKeyDown={onKeyDown}>
      <button type="button" className={styles.trigger} ref={buttonRef}
        aria-label={triggerLabel} title={triggerLabel}
        aria-expanded={result.homebrew ? open : undefined} aria-controls={open ? panelId : undefined}
        aria-haspopup="dialog" onClick={() => result.homebrew ? setOpen(value => !value) : onDetails()}>
        {success || failed
          ? <span className={'codicon ' + (success ? 'codicon-pass' : 'codicon-error')} aria-hidden="true" />
          : <ProviderModelIcon providerId={tool.id} size={16} />}
        <span role="status" className={styles.line}>
          <strong>{title}</strong>
          {!running && <span className={styles.hint}>{caption}</span>}
        </span>
        {running && (
          <>
            <span className={styles.meter} role="progressbar" aria-label={title}>
              {phases.map(phase => {
                const completed = steps.some(step => step.phase === phase);
                return <span key={phase} data-phase={phase === active ? 'active' : completed ? 'done' : 'pending'} />;
              })}
            </span>
            <span className={styles.clock}>{elapsed}</span>
          </>
        )}
        <span className={'codicon ' + (open ? 'codicon-chevron-down' : 'codicon-chevron-up')} aria-hidden="true" />
      </button>
      {open && (
        <div id={panelId} className={styles.panel} ref={dropdownRef} style={style} role="dialog" aria-label={details}>
          <div className={styles.row}>
            <ProviderModelIcon providerId={tool.id} size={16} />
            <strong>{t(tool.nameKey)} · {details}</strong>
            <button type="button" className={styles.close} aria-label={t('common.close')} onClick={close}>
              <span className="codicon codicon-close" aria-hidden="true" />
            </button>
          </div>
          <div className={styles.versions}>
            <span className="code-font-surface">{result.currentVersion} → {job?.version ?? result.latestVersion}</span>
            Homebrew
          </div>
          <ol>
            {phases.map(phase => {
              const i = steps.findIndex(step => step.phase === phase);
              const current = phase === active;
              const icon = current && failed ? 'error' : current && running ? 'loading codicon-modifier-spin'
                : i >= 0 || success ? 'pass' : 'circle-outline';
              return (
                <li key={phase} aria-current={current && running ? 'step' : undefined}>
                  <span className={'codicon codicon-' + icon} aria-hidden="true" />
                  {t('settings.cli.update.steps.' + phase)}
                  <span className={styles.clock}>
                    {i >= 0 ? duration(steps[i].started, steps[i + 1]?.started) : '—'}
                  </span>
                </li>
              );
            })}
          </ol>
          <div className={styles.foot}>
            {running ? t('chat.elapsedTime', { time: elapsed }) : !job ? t('settings.cli.update.brewGuide') : caption}
          </div>
        </div>
      )}
    </div>
  );
}
