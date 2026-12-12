import type { TFunction } from 'i18next';
import type { HistorySessionSummary } from '../../types';
import { formatFileSize } from './historyItemUtils';
import { isKnownHistoryMessageCount } from '../../utils/historyMessageCount';

interface HistoryItemMetaProps {
  session: HistorySessionSummary;
  isActiveSession: boolean;
  t: TFunction;
}

export function HistoryItemMeta({ session, isActiveSession, t }: HistoryItemMetaProps) {
  const { entrypoint, fileSize, messageCount, cwd, requiresCwdConfirmation } = session;
  return (
    <div className="history-item-meta">
      <span>{isKnownHistoryMessageCount(messageCount)
        ? t('history.messageCount', { count: messageCount }) : t('history.messageCountUnknown')}</span>
      {!!fileSize && <span>{formatFileSize(fileSize).text}</span>}
      {entrypoint && (
        <span title={t(`history.entrypointTooltip.${entrypoint}`, { defaultValue: entrypoint })}>
          {entrypoint === 'sdk-cli' ? 'SDK' : entrypoint === 'cli' ? 'CLI'
            : t(`history.entrypointLabel.${entrypoint}`, { defaultValue: entrypoint })}
        </span>
      )}
      {isActiveSession && <span className="history-current">{t('history.current')}</span>}
      {requiresCwdConfirmation && cwd && (
        <span className="history-cwd" title={cwd}>{t('history.executionDirectory')}: {cwd}</span>
      )}
    </div>
  );
}
