import { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import ArrowLeft from 'kubai-icons-react/line/icons/arrow-left';
import PlayCircle from 'kubai-icons-react/line/icons/play-circle';
import Search from 'kubai-icons-react/line/icons/search';
import X from 'kubai-icons-react/line/icons/x';
import styles from './style.module.less';

interface SettingsHeaderProps {
  usage?: boolean;
  groupedList?: boolean;
  onClose: () => void;
  query: string | null;
  onQuery: (query: string | null) => void;
}

export default function SettingsHeader({ onClose, usage, groupedList, query, onQuery }: SettingsHeaderProps) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLButtonElement>(null);
  const searching = query !== null;
  const closeSearch = useCallback(() => {
    onQuery(null);
    requestAnimationFrame(() => search.current?.focus());
  }, [onQuery]);

  useEffect(() => {
    if (usage) return;
    function keydown(event: KeyboardEvent) {
      if (event.isComposing || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (searching) input.current?.focus();
        else onQuery('');
      } else if (searching && event.key === 'Escape') {
        event.preventDefault();
        closeSearch();
      }
    }
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [closeSearch, onQuery, searching, usage]);

  return (
    <div className={styles.header}>
      <button type="button" aria-label={t('common.back')} onClick={searching ? closeSearch : onClose}>
        <ArrowLeft className="codicon-arrow-left" size={18} trigger="none" />
      </button>
      {searching ? <div className={styles.search}>
        <Search size={15} trigger="none" />
        <input type="search" autoFocus ref={input} aria-label={t('preview.search')} placeholder={t('preview.search')}
          value={query} onChange={event => onQuery(event.target.value)} />
        <button type="button" aria-label={t('chat.search.close')} title={t('chat.search.close')} onClick={closeSearch}>
          <X size={15} trigger="none" />
        </button>
      </div> : <>
        <h2 className={styles.title}>{t(usage ? 'settings.usage' : 'settings.title')}</h2>
        {usage ? <div id="usage-actions" /> : <>
          <span className={styles.tip}><PlayCircle size={14} trigger="none" />{t(groupedList ? 'settings.lists.tip' : 'preview.tip')}</span>
          <button ref={search} title={t('preview.search') + ' (Ctrl / ⌘ K)'}
            aria-label={t('preview.search')} onClick={() => onQuery('')}>
            <Search size={18} trigger="none" />
          </button>
        </>}
      </>}
    </div>
  );
}
