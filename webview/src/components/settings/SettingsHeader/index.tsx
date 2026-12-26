import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import ArrowLeft from 'kubai-icons-react/line/icons/arrow-left';
import PlayCircle from 'kubai-icons-react/line/icons/play-circle';
import Search from 'kubai-icons-react/line/icons/search';
import X from 'kubai-icons-react/line/icons/x';
import styles from './style.module.less';

interface SettingsHeaderProps {
  usage?: boolean;
  onClose: () => void;
  query: string | null;
  onQuery: (query: string | null) => void;
}

export default function SettingsHeader({ onClose, usage, query, onQuery }: SettingsHeaderProps) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const search = useRef<HTMLButtonElement>(null);
  const searching = query !== null;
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
        onQuery(null);
        requestAnimationFrame(() => search.current?.focus());
      }
    }
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [onQuery, searching, usage]);

  return (
    <div className={styles.header}>
      <button type="button" aria-label={t('common.back')} onClick={searching ? () => onQuery(null) : onClose}>
        <ArrowLeft className="codicon-arrow-left" size={18} trigger="parent" />
      </button>
      {searching ? <div className={styles.search}>
        <Search size={15} trigger="parent" />
        <input type="search" autoFocus ref={input} aria-label={t('preview.search')} placeholder={t('preview.search')}
          value={query} onChange={event => onQuery(event.target.value)} />
        <button aria-label={t('preview.clear')} onClick={() => { onQuery(''); input.current?.focus(); }}>
          <X size={15} trigger="parent" />
        </button>
      </div> : <>
        <h2 className={styles.title}>{t(usage ? 'settings.usage' : 'settings.title')}</h2>
        {usage ? <div id="usage-actions" /> : <>
          <span className={styles.tip}><PlayCircle size={14} trigger="parent" />{t('preview.tip')}</span>
          <button ref={search} title={t('preview.search') + ' (Ctrl / ⌘ K)'}
            aria-label={t('preview.search')} onClick={() => onQuery('')}>
            <Search size={18} trigger="parent" />
          </button>
        </>}
      </>}
    </div>
  );
}
