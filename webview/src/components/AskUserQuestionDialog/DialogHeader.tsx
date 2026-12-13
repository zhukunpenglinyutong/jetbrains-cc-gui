import { useTranslation } from 'react-i18next';

import { formatCountdown } from '../../utils/helpers';

interface DialogHeaderProps {
  seconds?: number;
  warning?: boolean;
  title: string;
  isCollapsed: boolean;
  onToggle: () => void;
}

const DialogHeader = ({ title, seconds, warning, isCollapsed, onToggle }: DialogHeaderProps) => {
  const { t } = useTranslation();
  const toggleLabel = isCollapsed
    ? t('askUserQuestion.expand', '展开')
    : t('askUserQuestion.collapse', '收起');

  return (
    <div className="ask-user-question-dialog-header" onClick={isCollapsed ? onToggle : undefined}>
      <span className="codicon codicon-comment decision-symbol" aria-hidden />
      <h3 className="ask-user-question-dialog-title">
        {title}
      </h3>
      {seconds !== undefined && <span className={warning ? 'countdown-timer warning' : 'countdown-timer'}>
        <span className="codicon codicon-clock" /><span className="countdown-time">{formatCountdown(seconds)}</span>
      </span>}
      <button
        className="collapse-toggle-button"
        onClick={event => { event.stopPropagation(); onToggle(); }}
        title={toggleLabel}
        aria-label={toggleLabel}
        aria-expanded={!isCollapsed}
      >
        <span className={`codicon codicon-chevron-${isCollapsed ? 'up' : 'down'}`} />
      </button>
    </div>
  );
};

export default DialogHeader;
