import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  ChartColumn,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  CirclePause,
  Maximize2,
  Minimize2,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Share,
  Sun,
  X,
} from 'lucide-react';
import { openBrowser } from '../../utils/bridge';
import { Logo } from './common';
import { sources } from './data';
import { useUsage } from './useUsage';
import { useUsageTooltip } from './useUsageTooltip';
import { Dashboard } from './Dashboard';
import './usage.css';

const credit = 'https://github.com/xiufengsun/TokenTracker';
const hiddenKey = 'ccgui.usage.syncHidden';

export default function UsageStatistics() {
  const { t } = useTranslation(undefined, { keyPrefix: 'usage' });
  const usage = useUsage();
  const { status, report, sync, pause, retry } = usage;
  const [expanded, expand] = useState(false);
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(hiddenKey) === '1';
    } catch {
      return false;
    }
  });
  const [wide, setWide] = useState(false);
  const [theme, setTheme] = useState('');
  const [scrolled, setScrolled] = useState(false);
  const [share, setShare] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const toolbar = document.getElementById('usage-actions');
  const root = useUsageTooltip(toolbar, report);
  function togglePanel(hide: boolean) {
    setHidden(hide);
    expand(false);
    if (!hide) viewport.current?.scrollTo(0, 0);
    try {
      if (hide) localStorage.setItem(hiddenKey, '1');
      else localStorage.removeItem(hiddenKey);
    } catch {
      // The panel still works when the IDE blocks persistent storage.
    }
  }

  const rows = sources
    .filter((name) => !retry || ['done', 'error'].includes(status.phase) || retry === name)
    .flatMap((name) => {
      const row = status.sources?.[name];
      return row ? [{ ...row, name }] : [];
    });
  const failed = rows.filter((x) => x.failed);
  const phase = status.phase;
  const paused = phase === 'paused';
  const issue =
    phase === 'failed' || phase === 'busy' || phase === 'error' || (phase === 'done' && !!failed.length);
  const done = phase === 'done' && !issue;
  const StatusIcon = issue ? CircleAlert : done ? CircleCheck : paused ? CirclePause : RefreshCw;
  const current = rows.find((x) => x.done < x.total);
  const total = rows.reduce((v, x) => v + x.total, 0);
  const count = rows.reduce((v, x) => v + x.done, 0);
  const percent = total ? Math.floor((count * 100) / total) : 0;
  const busy = phase === 'find' || phase === 'cached' || phase === 'save' || !total;
  const label = issue
    ? t(phase === 'failed' || phase === 'busy' ? phase : 'error')
    : done
      ? t('done')
      : paused
        ? t('paused')
        : phase === 'save'
          ? t('save')
          : phase === 'read'
            ? retry
              ? t('retry') + ' ' + retry
              : t('read')
            : t('find');
  const time = status.updated
    ? new Date(status.updated).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';
  useEffect(() => {
    if (done) expand(false);
  }, [done]);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.usageRoot dialog[open]')) setWide(false);
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, []);
  return (
    <div ref={root} className={'usageRoot ' + theme} data-usage-wide={wide}>
      {toolbar &&
        createPortal(
          <div className="usageActions">
            {hidden ? (
              <button
                aria-label={t('showSync')}
                aria-description={label}
                data-tip={t('showSync') + ' · ' + label}
                onClick={() => togglePanel(false)}
              >
                <StatusIcon className={issue ? 'syncWarning' : undefined} />
              </button>
            ) : (
              scrolled &&
              !done && (
                <button
                  className="jump"
                  data-tip={t('showSync')}
                  onClick={() => viewport.current?.scrollTo(0, 0)}
                >
                  {busy || paused || issue ? label : percent + '%'}
                </button>
              )
            )}
            <button
              aria-label={t('theme')}
              onClick={() =>
                setTheme((theme || document.documentElement.dataset.theme) === 'light' ? 'dark' : 'light')
              }
            >
              {theme === 'light' ? <Moon /> : <Sun />}
            </button>
            <button aria-label={t('share')} disabled={!report} onClick={() => setShare((n) => n + 1)}>
              <Share />
            </button>
            <button aria-label={t('wide')} aria-pressed={wide} onClick={() => setWide(!wide)}>
              {wide ? <Minimize2 /> : <Maximize2 />}
            </button>
          </div>,
          toolbar,
        )}
      <div className="viewport" ref={viewport} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 52)}>
        <div className="content">
          <div className="syncSlot" hidden={hidden && !!toolbar}>
            <div
              className={
                'status ' + (issue ? 'error' : done ? 'done' : paused ? 'paused' : busy ? 'busy' : '')
              }
            >
              <div className="row line">
                <StatusIcon className={done ? 'ok' : issue || paused ? undefined : 'signal spin'} />
                <strong role="status" data-tip={failed.length ? t('failureHint') : undefined}>
                  {label}
                  {!busy && !expanded && !issue && !done && !paused && current && (
                    <span className="origin"> · {current.name}</span>
                  )}
                </strong>
                {done ? <span>{time}</span> : !issue && !busy && <span className="pct">{percent}%</span>}
                <span className="end" />
                {rows.length > 0 && (
                  <button
                    className="disclosure"
                    aria-expanded={expanded}
                    aria-label={expanded ? t('less') : t('details')}
                    onClick={() => expand(!expanded)}
                  >
                    <span>{expanded ? t('less') : t('details')}</span>
                    {expanded ? <ChevronUp /> : <ChevronDown />}
                  </button>
                )}
                {issue || done ? (
                  <button className="action refresh" aria-label={t('refresh')} onClick={() => sync()}>
                    <RefreshCw />
                    <span>{t('refresh')}</span>
                  </button>
                ) : (
                  <button className="action" onClick={paused ? () => sync(retry) : pause}>
                    {paused ? <Play /> : <Pause />}
                    {paused ? t('resume') : t('pause')}
                  </button>
                )}
                {toolbar && (
                  <button className="hideSync" aria-label={t('hideSync')} onClick={() => togglePanel(true)}>
                    <X />
                  </button>
                )}
              </div>
              {!issue && !done && (
                <div
                  className="track"
                  role="progressbar"
                  aria-label={label}
                  aria-valuenow={busy ? undefined : percent}
                >
                  <i style={{ transform: 'scaleX(' + percent / 100 + ')' }} />
                </div>
              )}
              {!done && (!issue || expanded) && (
                <div className="extra">
                  <span>
                    {issue
                      ? t('failureHint')
                      : busy && phase !== 'save'
                        ? t('check')
                        : t('files', { n: count.toLocaleString() + ' / ' + total.toLocaleString() })}
                  </span>
                  <span>{time ? t('last') + ' ' + time : t('local')}</span>
                </div>
              )}
              {expanded && (
                <div className="source">
                  {rows.map((row) => (
                    <div className="row" key={row.name}>
                      <Logo name={row.name} />
                      <span>{row.name}</span>
                      <div className="track">
                        <i style={{ transform: 'scaleX(' + (row.total ? row.done / row.total : 0) + ')' }} />
                      </div>
                      <small className={row.failed ? 'warn' : row.done === row.total ? 'ok' : ''}>
                        {row.failed
                          ? t('unreadable') + ' · ' + row.failed
                          : phase === 'find'
                            ? t('finding')
                            : row.done === row.total
                              ? t('files', { n: row.total }) + ' ✓'
                              : row.done
                                ? row.done + ' / ' + row.total
                                : t('waiting')}
                      </small>
                      {issue && row.failed > 0 && (
                        <button
                          className="action"
                          aria-label={t('retry') + ' ' + row.name}
                          onClick={() => sync(row.name)}
                        >
                          {t('retry')}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
          {report ? (
            <Dashboard
              report={report}
              filter={usage.filter}
              setFilter={usage.setFilter}
              share={share}
              openShare={usage.openShare}
            />
          ) : (
            <section className="panel">
              <div className="empty">
                <ChartColumn />
                <h3>{issue ? label : paused ? t('paused') : t('first')}</h3>
                <p>{t('firstHint')}</p>
              </div>
              {!issue && (
                <div className="tiles">
                  {[0, 1, 2, 3].map((i) => (
                    <div className="skeleton" key={i}>
                      <i />
                      <i />
                      <i />
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
          <footer className="credit">
            {t('credit')}{' '}
            <a
              href={credit}
              onClick={(e) => {
                e.preventDefault();
                openBrowser(credit);
              }}
            >
              TokenTracker
            </a>
            {t('stop')}
          </footer>
        </div>
      </div>
    </div>
  );
}
