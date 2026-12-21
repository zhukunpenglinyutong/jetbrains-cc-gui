import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { changelogPages as pages, type ChangelogPage } from '../version/loadChangelog';
import type { ChangelogEntry } from '../version/changelog';
import { openBrowser, GITHUB_REPO_URL } from '../utils/bridge';

interface ChangelogDialogProps {
  isOpen: boolean;
  onClose: () => void;
  entries?: ChangelogPage[];
  initialPage?: number;
}

/**
 * Whether the UI language should prefer Chinese changelog content first.
 * Covers simplified (`zh`) and traditional (`zh-TW`) locales.
 */
function prefersChineseChangelog(language: string | undefined): boolean {
  if (!language) return false;
  return language === 'zh' || language === 'zh-TW' || language.startsWith('zh-') || language.startsWith('zh_');
}

/**
 * Resolve content to display. Shows both EN and ZH when both exist,
 * ordered by the active UI language (Chinese first for zh / zh-TW).
 */
function resolveContent({ en, zh }: ChangelogEntry['content'], language?: string): string[] {
  const parts: string[] = [];
  if (prefersChineseChangelog(language)) {
    if (zh) parts.push(zh);
    if (en) parts.push(en);
  } else {
    if (en) parts.push(en);
    if (zh) parts.push(zh);
  }
  return parts;
}

const INLINE_CODE_RE = /`([^`]+)`/g;
const BOLD_ITALIC_RE = /\*\*\*([^*]+)\*\*\*/g;
const BOLD_RE = /\*\*([^*]+)\*\*/g;
const ITALIC_RE = /\*([^*]+)\*/g;

/**
 * Apply inline markdown formatting: inline code, bold, italic, and bold-italic.
 * Must run after HTML escaping, which preserves `*` and backticks. The emphasis
 * patterns are matched longest-first so `***x***` is not swallowed by `**`/`*`.
 */
function renderInline(text: string): string {
  return escapeHtml(text)
    .replace(INLINE_CODE_RE, '<code>$1</code>')
    .replace(BOLD_ITALIC_RE, '<strong><em>$1</em></strong>')
    .replace(BOLD_RE, '<strong>$1</strong>')
    .replace(ITALIC_RE, '<em>$1</em>');
}

/**
 * Simple markdown-to-HTML renderer for changelog content.
 * Handles: headings, bullet lists, bold, italic, inline code, and emoji.
 */
function renderChangelogMarkdown(text: string): string {
  if (!text) return '';

  const lines = text.split('\n');
  const htmlParts: string[] = [];
  let inList = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) {
      if (inList) {
        htmlParts.push('</ul>');
        inList = false;
      }
      continue;
    }

    // Bullet list item
    if (trimmed.startsWith('- ')) {
      if (!inList) {
        htmlParts.push('<ul>');
        inList = true;
      }
      htmlParts.push(`<li>${renderInline(trimmed.substring(2))}</li>`);
      continue;
    }

    // Close list if not a bullet item
    if (inList) {
      htmlParts.push('</ul>');
      inList = false;
    }

    // Section heading (emoji prefix like ✨ Features, 🐛 Fixes, 🔧 Improvements)
    if (/^[✨🐛🔧🎉🚀💡⚡️🔥📦🛠️]/.test(trimmed)) {
      htmlParts.push(`<h4>${escapeHtml(trimmed)}</h4>`);
      continue;
    }

    // Priority label lines (P0/P1/P2 format from older changelogs)
    if (/^P\d/.test(trimmed)) {
      if (!inList) {
        htmlParts.push('<ul>');
        inList = true;
      }
      htmlParts.push(`<li>${escapeHtml(trimmed)}</li>`);
      continue;
    }

    // Plain text
    htmlParts.push(`<p>${renderInline(trimmed)}</p>`);
  }

  if (inList) {
    htmlParts.push('</ul>');
  }

  return htmlParts.join('\n');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Keep list items intact and avoid parsing or laying out both languages on the first frame.
const LINES_PER_BATCH = 6;

const ChangelogBlock = memo(function ChangelogBlock({ text }: { text: string }) {
  return <div className="changelog-content" dangerouslySetInnerHTML={{ __html: renderChangelogMarkdown(text) }} />;
});

function ChangelogText({ content, language }: { content: ChangelogEntry['content']; language: string }) {
  const blocks = useMemo(() => resolveContent(content, language).flatMap((part, index) => {
    const lines = part.split('\n');
    const result = [];
    for (let i = 0; i < lines.length; i += LINES_PER_BATCH) {
      result.push({ text: lines.slice(i, i + LINES_PER_BATCH).join('\n'), divider: index > 0 && i === 0 });
    }
    return result;
  }), [content, language]);
  const [visible, setVisible] = useState(1);
  const sentinel = useRef<HTMLDivElement>(null);
  // Short bilingual notes fit in two blocks and need no observer.
  const hasMore = blocks.length > 2 && visible < blocks.length && typeof IntersectionObserver !== 'undefined';

  useEffect(() => {
    const target = sentinel.current;
    if (!target) return;
    // Recheck after each append, including when short notes don't fill the viewport yet.
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(visible + 1);
    }, { root: target.parentElement, rootMargin: '0px 0px 300px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [visible, hasMore]);

  return (
    <div className="changelog-body">
      {(hasMore ? blocks.slice(0, visible) : blocks).map(({ text, divider }, idx) => (
        <div key={idx}>
          {divider && <hr className="changelog-divider" />}
          <ChangelogBlock text={text} />
        </div>
      ))}
      {hasMore && <div ref={sentinel} aria-hidden="true" />}
    </div>
  );
}

function ChangelogBody({ content }: Pick<ChangelogPage, 'content'>) {
  const { t, i18n } = useTranslation();
  const [loaded, setLoaded] = useState<ChangelogEntry['content'] | 'error'>();
  const value = typeof content === 'function' ? loaded : content;

  useEffect(() => {
    if (typeof content !== 'function' || value) return;
    let active = true;
    content().then(
      value => { if (active) setLoaded(value); },
      () => { if (active) setLoaded('error'); },
    );
    return () => { active = false; };
  }, [content, value]);

  if (!value) return <div className="changelog-body" role="status">{t('common.loading')}</div>;
  if (value === 'error') {
    return (
      <div className="changelog-body" role="alert">
        {t('chat.loadingFailed')}
        <button className="changelog-nav-btn" onClick={() => setLoaded(undefined)}>
          {t('chat.refresh')}
        </button>
      </div>
    );
  }

  return <ChangelogText key={i18n.language} content={value} language={i18n.language} />;
}

function OpenChangelog({ onClose, entries, initialPage }: Required<Omit<ChangelogDialogProps, 'isOpen'>>) {
  const { t } = useTranslation();
  const [currentPage, setCurrentPage] = useState(initialPage);

  // Keyboard navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowLeft') {
        setCurrentPage(prev => Math.max(0, prev - 1));
      } else if (e.key === 'ArrowRight') {
        setCurrentPage(prev => Math.min(entries.length - 1, prev + 1));
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [entries.length, onClose]);

  const handlePrev = useCallback(() => {
    setCurrentPage(prev => Math.max(0, prev - 1));
  }, []);

  const handleNext = useCallback(() => {
    setCurrentPage(prev => Math.min(entries.length - 1, prev + 1));
  }, [entries.length]);

  const entry = entries[currentPage];
  if (!entry) return null;
  const totalPages = entries.length;
  const hasPrev = currentPage > 0;
  const hasNext = currentPage < totalPages - 1;

  return (
    <div className="changelog-overlay">
      <div className="changelog-dialog">
        {/* Header */}
        <div className="changelog-header">
          <div className="changelog-title-area">
            <h3>{t('changelog.title')}</h3>
            <span className="changelog-version-badge">v{entry.version}</span>
            <span className="changelog-date">{entry.date}</span>
          </div>
          <button className="changelog-close-btn" onClick={onClose} aria-label={t('common.close')}>
            <span className="codicon codicon-close" />
          </button>
        </div>

        {/* Open source banner (reuses the chat header banner styles) */}
        <div className="open-source-banner">
          <span className="banner-text">{t('chat.openSourceBanner')}</span>
          <button
            type="button"
            className="banner-star"
            aria-label={t('chat.openSourceBannerStarAria')}
            onClick={() => openBrowser(GITHUB_REPO_URL)}
          >
            <svg className="star-icon" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
              <path d="M12 2.5l2.9 5.88 6.49.94-4.7 4.58 1.11 6.46L12 17.9l-5.8 3.05 1.11-6.46-4.7-4.58 6.49-.94z" />
            </svg>
            <span className="banner-star-text">{t('chat.openSourceBannerStar')}</span>
          </button>
        </div>

        {/* Remount the scroll container and isolate pending reads on every page change. */}
        <ChangelogBody key={currentPage} content={entry.content} />

        {/* Footer with pagination */}
        <div className="changelog-footer">
          <button
            className="changelog-nav-btn"
            onClick={handlePrev}
            disabled={!hasPrev}
            aria-label="Previous version"
          >
            <span className="codicon codicon-chevron-left" />
          </button>

          <div className="changelog-pagination">
            {totalPages <= 10 ? (
              <div className="changelog-dots">
                {entries.map((pageEntry, idx) => (
                  <button
                    key={`${pageEntry.version}-${pageEntry.date}`}
                    className={`changelog-dot ${idx === currentPage ? 'active' : ''}`}
                    onClick={() => setCurrentPage(idx)}
                    aria-label={`Page ${idx + 1}`}
                  />
                ))}
              </div>
            ) : (
              <span className="changelog-page-text">
                {t('changelog.page', { current: currentPage + 1, total: totalPages })}
              </span>
            )}
          </div>

          <button
            className="changelog-nav-btn"
            onClick={handleNext}
            disabled={!hasNext}
            aria-label="Next version"
          >
            <span className="codicon codicon-chevron-right" />
          </button>
        </div>
      </div>
    </div>
  );
}

const ChangelogDialog = memo(function ChangelogDialog({
  isOpen, onClose, entries = pages, initialPage = 0,
}: ChangelogDialogProps) {
  if (!isOpen || !entries.length) return null;
  return <OpenChangelog key={initialPage} onClose={onClose} entries={entries} initialPage={initialPage} />;
});

export default ChangelogDialog;
