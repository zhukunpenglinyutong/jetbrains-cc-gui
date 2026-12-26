import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { QueueBackup } from '../hooks/queueRecoveryBridge';
import type { QueuedMessage, UseMessageQueueReturn } from '../hooks/useMessageQueue';
import ConfirmDialog from './ConfirmDialog';
import './QueueRecoveryNotice.css';

interface Props {
  recovery: UseMessageQueueReturn['recovery'];
  queue: QueuedMessage[];
}

function ConfirmQueueAction({ label, message, disabled, quiet, onConfirm }: {
  label: string;
  message: string;
  disabled: boolean;
  quiet?: boolean;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={`btn-small queue-recovery-button${quiet ? ' queue-recovery-button--quiet' : ''}`}
      disabled={disabled} onClick={() => setOpen(true)}>{label}</button>
    {open && <ConfirmDialog
      isOpen
      title={label}
      message={message}
      confirmText={label}
      cancelText={t('common.cancel')}
      onCancel={() => setOpen(false)}
      onConfirm={() => {
        setOpen(false);
        if (!disabled) onConfirm();
      }}
    />}
  </>;
}

export function QueueRecoveryNotice({ recovery, queue }: Props) {
  const { t } = useTranslation();
  const { candidates, busy, status, writeFailed } = recovery;
  // A committed restore can consume the last candidate before its reply reaches this page.
  const failed = writeFailed || (status === 'error' && (queue.length > 0 || candidates.length > 0 || recovery.unconfirmed));
  const retrying = failed && status === 'saving';
  const needsReview: { owner: string; item: QueueBackup['items'][number] }[] = [];
  let pending = 0;
  let pausedCount = 0;
  // The live queue wins over the host candidates: an entry restored into the
  // queue is rendered from the queue itself, so a steer row must carry its own
  // outcome label there instead of the generic "delivery uncertain" copy.
  const liveById = new Map(queue.map(row => [row.id, row]));
  const stateCopy = (item: QueuedMessage): string | null => {
    if (item.status === 'steering') return t('chat.queue.steering');
    if (item.status === 'steered') return t('chat.queue.steered');
    if (item.status === 'steered-unconfirmed') return t('chat.queue.steeredUnconfirmed');
    if (item.status === 'steered-failed') return t('chat.queue.steeredFailed');
    return null;
  };
  const reviewText = (item: QueuedMessage, damaged: boolean): string => {
    const steer = stateCopy(item);
    if (damaged) return t('chat.queueRecovery.damaged');
    return steer ?? t('chat.queueRecovery.uncertain');
  };
  for (const { owner, items } of candidates) {
    for (const item of items) {
      if (item.dispatching || item.error) needsReview.push({ owner, item });
      else pending++;
    }
  }
  for (const item of queue) {
    if (item.dispatching) {
      // A row already restored to the live queue needs no second review entry
      // from the host candidate list — it is decided through the queue row.
      for (let i = needsReview.length - 1; i >= 0; i--) {
        if (needsReview[i].item.id === item.id) needsReview.splice(i, 1);
      }
      needsReview.push({ owner: '', item });
    } else if (recovery.paused && (!item.status || item.status === 'queued')) pausedCount++;
  }

  // Background writes must not take space or trigger live announcements.
  if (!failed && !pausedCount && !pending && !needsReview.length) return null;

  const warning = failed || needsReview.length > 0;
  const icon = retrying || busy ? 'loading' : warning ? 'warning' : pending ? 'history' : 'debug-pause';
  return <div className={`queue-recovery${warning ? ' queue-recovery--warning' : ''}`}
    role="region" aria-label={t('chat.queueRecovery.label')} aria-busy={busy}
    onClick={event => event.stopPropagation()}>
    <div className="queue-recovery-toolbar">
      <div className="queue-recovery-summary" aria-live="polite">
        <span className={`queue-recovery-icon codicon codicon-${icon}`} aria-hidden="true" />
        <div className="queue-recovery-copy">
          {failed && <span>{t(retrying ? 'chat.queueRecovery.retrying' : 'chat.queueRecovery.error')}</span>}
          {pending > 0 && <span>{t('chat.queueRecovery.available', { count: pending })}</span>}
          {pausedCount > 0 && <span>{t('chat.queueRecovery.paused', { count: pausedCount })}</span>}
          {needsReview.length > 0 && <span>{t('chat.queueRecovery.review', { count: needsReview.length })}</span>}
        </div>
      </div>
      <div className="queue-recovery-actions">
        {failed && <button type="button" className="btn-small queue-recovery-button"
          disabled={busy || retrying} onClick={recovery.retry}>{t('chat.queueRecovery.retry')}</button>}
        {pending > 0 && <>
          <ConfirmQueueAction quiet disabled={busy} label={t('chat.queueRecovery.discard')}
            message={t('chat.queueRecovery.discardConfirm')} onConfirm={() => recovery.discard()} />
          <button type="button" className="btn-small btn-primary queue-recovery-button"
            disabled={busy} onClick={() => recovery.restore()}>{t('chat.queueRecovery.restore')}</button>
        </>}
        {pausedCount > 0 && <button type="button" className="btn-small btn-primary queue-recovery-button"
          disabled={busy} onClick={recovery.resume}>{t('chat.queueRecovery.resume')}</button>}
      </div>
    </div>
    {needsReview.length > 0 && <div className="queue-recovery-list">
      {needsReview.map(({ owner, item }) => <div className="queue-recovery-review" key={`${owner}:${item.id}`}>
        <div className="queue-recovery-review-copy">
          <span className="queue-recovery-review-status">
            {reviewText(liveById.get(item.id) ?? item, !!item.error)}
          </span>
          <span className="queue-recovery-preview" title={item.content}>
            {item.content || item.attachments?.map(attachment => attachment.fileName).join(', ')}
          </span>
        </div>
        <div className="queue-recovery-actions">
          {!item.error && <ConfirmQueueAction disabled={busy} label={t('chat.queueRecovery.requeue')}
            message={t('chat.queue.requeueConfirm')} onConfirm={() => recovery.restore(owner, item.id)} />}
          <ConfirmQueueAction quiet disabled={busy} label={t('chat.queueRecovery.remove')}
            message={t('chat.queueRecovery.removeConfirm')} onConfirm={() => recovery.discard(owner, item.id)} />
        </div>
      </div>)}
    </div>}
  </div>;
}
