import { useTranslation } from 'react-i18next';
import type { QueuedMessage, UseMessageQueueReturn } from '../hooks/useMessageQueue';
import './QueueRecoveryNotice.css';

interface Props {
  recovery: UseMessageQueueReturn['recovery'];
  queue: QueuedMessage[];
}

export function QueueRecoveryNotice({ recovery, queue }: Props) {
  const { t } = useTranslation();
  const hasQueue = queue.length > 0;
  const pending = recovery.candidates.flatMap(candidate => candidate.items.filter(item => !item.dispatching && !item.error));
  const hasCandidates = recovery.candidates.length > 0;
  const needsReview = recovery.candidates.flatMap(candidate => candidate.items.filter(item => item.dispatching || item.error)
    .map(item => ({ owner: candidate.owner, item })));
  needsReview.push(...queue.filter(item => item.dispatching).map(item => ({ owner: '', item })));
  // A committed restore can consume the last candidate before its reply reaches this page.
  const canRetry = recovery.status === 'error' && (hasQueue || hasCandidates || recovery.unconfirmed || recovery.writeFailed);
  if (!hasQueue && !pending.length && !needsReview.length && !canRetry) return null;
  const compact = !hasCandidates && !needsReview.length && !recovery.paused && recovery.status !== 'error';
  const statusIcon = recovery.status === 'error' ? 'warning'
    : recovery.status === 'saving' || recovery.busy ? 'loading'
      : pending.length ? 'history' : recovery.paused ? 'debug-pause' : 'check';
  const className = ['queue-recovery', compact && 'queue-recovery--compact', recovery.status === 'error' && 'queue-recovery--error']
    .filter(Boolean).join(' ');

  return <div className={className} role="region" aria-label={t('chat.queueRecovery.label')}>
    <div className="queue-recovery-toolbar">
      <div className="queue-recovery-summary" aria-live="polite">
        <span className={`queue-recovery-icon codicon codicon-${statusIcon}`} aria-hidden="true" />
        <div className="queue-recovery-copy">
          <span className="queue-recovery-title">
            {pending.length ? t('chat.queueRecovery.available', { count: pending.length }) : t(`chat.queueRecovery.${recovery.status}`)}
          </span>
          {pending.length > 0 && <span className="queue-recovery-status">{t(`chat.queueRecovery.${recovery.status}`)}</span>}
        </div>
      </div>
      <div className="queue-recovery-actions">
        {canRetry
          && <button type="button" className="btn-small queue-recovery-button" onClick={recovery.retry}>
            <span className="codicon codicon-refresh" aria-hidden="true" />{t('chat.queueRecovery.retry')}
          </button>}
        {pending.length > 0 && <button type="button" className="btn-small btn-primary queue-recovery-button"
          disabled={recovery.busy} onClick={() => recovery.restore()}>
          <span className="codicon codicon-history" aria-hidden="true" />{t('chat.queueRecovery.restore')}
        </button>}
        {recovery.candidates.length > 0 && <button type="button" className="btn-small queue-recovery-button queue-recovery-button--quiet"
          disabled={recovery.busy} onClick={() => recovery.discard()}>
          <span className="codicon codicon-trash" aria-hidden="true" />{t('chat.queueRecovery.discard')}
        </button>}
        {recovery.paused && hasQueue && <button type="button" className="btn-small btn-primary queue-recovery-button"
          disabled={recovery.busy} onClick={recovery.resume}>
          <span className="codicon codicon-play" aria-hidden="true" />{t('chat.queueRecovery.resume')}
        </button>}
      </div>
    </div>
    {needsReview.length > 0 && <div className="queue-recovery-list">
      {needsReview.map(({ owner, item }) => <div className="queue-recovery-review" key={`${owner}:${item.id}`}>
        <div className="queue-recovery-review-copy">
          <span className="queue-recovery-review-status">
            <span className="codicon codicon-warning" aria-hidden="true" />
            {t(item.error ? 'chat.queueRecovery.damaged' : 'chat.queueRecovery.uncertain')}
          </span>
          <span className="queue-recovery-preview" title={item.content}>
            {item.content || item.attachments?.map(attachment => attachment.fileName).join(', ')}
          </span>
        </div>
        <div className="queue-recovery-actions">
          {!item.error && <button type="button" className="btn-small queue-recovery-button" disabled={recovery.busy}
            onClick={() => recovery.restore(owner, item.id)}>{t('chat.queueRecovery.requeue')}</button>}
          <button type="button" className="btn-small queue-recovery-button queue-recovery-button--quiet"
            disabled={recovery.busy} onClick={() => recovery.discard(owner, item.id)}>{t('chat.queueRecovery.remove')}</button>
        </div>
      </div>)}
    </div>}
  </div>;
}
