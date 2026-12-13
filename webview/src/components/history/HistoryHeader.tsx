import { HistoryActions, type HistoryActionsProps } from './HistoryActions';
import { HistoryFilters, type HistoryFiltersProps } from './HistoryFilters';

type HistoryHeaderProps = HistoryActionsProps & HistoryFiltersProps & {
  onBack?: () => void;
  ready: boolean;
};

export function HistoryHeader({ onBack, ready, ...props }: HistoryHeaderProps) {
  const { t, isSelectionMode, selectedCount, visibleCount } = props;
  return (
    <div className="history-header">
      <div className="history-header-main">
        {onBack && (
          <button type="button" className="back-button" onClick={onBack} aria-label={t('common.back')} title={t('common.back')}>
            <span className="codicon codicon-arrow-left" />
          </button>
        )}
        {isSelectionMode ? (
          <span className="history-selection-summary">{t('history.selectedSessions', { count: selectedCount })}</span>
        ) : (
          <>
            <h2>{t('history.title')}</h2>
            {ready && <span className="history-count">{visibleCount}</span>}
          </>
        )}
        {ready && <HistoryActions {...props} />}
      </div>
      {ready && !isSelectionMode && <HistoryFilters {...props} />}
    </div>
  );
}
