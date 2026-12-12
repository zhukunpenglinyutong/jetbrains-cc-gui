import { useEffect, useRef } from 'react';
import type { TFunction } from 'i18next';
import type { HistoryOrder } from './useHistorySessions';

export interface HistoryFiltersProps {
  inputValue: string;
  onInputChange: (query: string) => void;
  favoritesOnly: boolean;
  onFavoritesChange: (only: boolean) => void;
  order: HistoryOrder;
  onOrderChange: (order: HistoryOrder) => void;
  entrypoints: string[];
  entrypoint: string;
  onEntrypointChange: (value: string) => void;
  t: TFunction;
}

export function HistoryFilters({ inputValue, onInputChange, favoritesOnly, onFavoritesChange,
  order, onOrderChange, entrypoints, entrypoint, onEntrypointChange, t }: HistoryFiltersProps) {
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return;
      if (document.querySelector('.history-menu, .modal-overlay, .history-title-input')) return;
      event.preventDefault();
      search.current?.focus();
      search.current?.select();
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);

  return (
    <>
      <div className="history-search-row">
        <label className="history-search-container">
          <span className="codicon codicon-search" />
          <input
            ref={search}
            type="search"
            className="history-search-input"
            placeholder={t('history.searchPlaceholder')}
            aria-label={t('history.searchPlaceholder')}
            value={inputValue}
            onChange={e => onInputChange(e.target.value)}
          />
          {!inputValue && <kbd>{navigator.platform.startsWith('Mac') ? '⌘ K' : 'Ctrl K'}</kbd>}
        </label>
        {(entrypoints.length > 1 || entrypoint) && (
          <label className="history-entry-filter" data-filtered={!!entrypoint} title={t('history.filterType')}>
            <span className="codicon codicon-filter" />
            {entrypoint && <span>{t(`history.entrypointLabel.${entrypoint}`, { defaultValue: entrypoint })}</span>}
            <select value={entrypoint} aria-label={t('history.filterType')} onChange={e => onEntrypointChange(e.target.value)}>
              <option value="">{t('history.all')}</option>
              {entrypoints.map(type => (
                <option key={type} value={type}>{t(`history.entrypointLabel.${type}`, { defaultValue: type })}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      <div className="history-tabs">
        <button type="button" aria-pressed={!favoritesOnly} onClick={() => onFavoritesChange(false)}>{t('history.all')}</button>
        <button type="button" aria-pressed={favoritesOnly} onClick={() => onFavoritesChange(true)}>
          <span className="codicon codicon-star-empty" />{t('history.favorites')}
        </button>
        <label className="history-sort" title={t('history.sortGroup')}>
          <span className="codicon codicon-list-ordered" />
          <span>{t(`history.${order}`)}</span>
          <span className="codicon codicon-chevron-down" />
          <select value={order} aria-label={t('history.sortGroup')} onChange={e => onOrderChange(e.target.value as HistoryOrder)}>
            {['recent', 'messages', 'size'].map(key => <option key={key} value={key}>{t(`history.${key}`)}</option>)}
          </select>
        </label>
      </div>
    </>
  );
}
