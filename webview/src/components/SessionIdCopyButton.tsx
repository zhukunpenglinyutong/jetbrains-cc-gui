import { useTranslation } from 'react-i18next';
import { copyToClipboard } from '../utils/copyUtils';

interface SessionIdCopyButtonProps {
  sessionId?: string | null;
  className: string;
  addToast: (message: string, type: 'success' | 'error') => void;
}

export function SessionIdCopyButton({ sessionId, className, addToast }: SessionIdCopyButtonProps) {
  const { t } = useTranslation();
  const label = t('history.copySessionId');

  return (
    <button type="button" className={className} disabled={!sessionId}
      aria-label={label} title={sessionId ? `${label}: ${sessionId}` : label}
      onClick={async event => {
        event.stopPropagation();
        if (!sessionId) return;
        const copied = await copyToClipboard(sessionId);
        addToast(t(copied ? 'history.sessionIdCopied' : 'history.copyFailed'), copied ? 'success' : 'error');
      }}>
      <span className="codicon codicon-copy" aria-hidden="true" />
    </button>
  );
}
