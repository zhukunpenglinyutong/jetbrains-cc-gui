import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, Copy, Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { sendToJava } from '../../utils/bridge';
import { copyToClipboard } from '../../utils/copyUtils';
import {
  amount,
  money,
  pct,
  colors,
  parts,
  chats,
  csv,
  usageSummary,
  type Report,
  type Totals,
} from './data';
import { Group } from './common';

export function Breakdown({ entry, days }: { entry: Totals; days?: number }) {
  const { t } = useTranslation(undefined, { keyPrefix: 'usage' });
  const partTip = (key: (typeof parts)[number]) =>
    t(key) +
    ' · ' +
    (key === 'reasoning' && !entry.known ? t('unknown') : entry[key].toLocaleString() + ' Token');
  return (
    <div className="analysis">
      <div className="split">
        {parts.map((key, i) => (
          <span key={key} data-tip={partTip(key)} style={{ background: colors[i], flex: entry[key] }} />
        ))}
      </div>
      {parts.map((key, i) => (
        <div className="listItem" key={key} data-tip={partTip(key)}>
          <i className="swatch" style={{ background: colors[i] }} />
          <span className="title">{t(key)}</span>
          <span className="dim">{key === 'reasoning' && !entry.known ? '—' : pct(entry[key], entry.n)}</span>
          <b>{key === 'reasoning' && !entry.known ? '—' : amount(entry[key])}</b>
        </div>
      ))}
      <div className="listItem between">
        <span>{t('chats')}</span>
        <b>{chats(entry)}</b>
      </div>
      {!!days && (
        <>
          <div className="listItem between">
            {t('estimate')}
            <b>{money(entry.usd)}</b>
          </div>
          <div className="listItem between">
            {t('avg')}
            <b>{amount(entry.n / days)}</b>
          </div>
          <div className="listItem between">
            {t('avgCost')}
            <b>{money(entry.usd === null ? null : entry.usd / days)}</b>
          </div>
        </>
      )}
      <p>{t('countsHint')}</p>
    </div>
  );
}

export function Details({
  report,
  detail,
  share,
}: {
  report: Report;
  detail: (v: Totals) => void;
  share: () => void;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'usage' });
  const [tab, setTab] = useState(0);
  const [sort, setSort] = useState<keyof Totals>('label');
  const [reverse, setReverse] = useState(true);
  const [limit, setLimit] = useState(31);
  const rows = [...(tab ? report.projects : report.daily)].sort((a, b) => {
    const x = a[sort],
      y = b[sort];
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return (reverse ? -1 : 1) * (typeof x === 'string' ? x.localeCompare(String(y)) : Number(x) - Number(y));
  });
  const columns = ['label', 'n', ...parts, 'usd', 'chats'] as const;
  const name = (row: Totals) => (tab ? row.label || t('unknown') : row.label.slice(5).replace('-', '/'));
  return (
    <section className="panel detailPanel">
      <div className="row between">
        <Group
          labels={[t('daily'), t('projects'), t('analysis')]}
          value={tab}
          change={(n) => {
            setTab(n);
            setSort(n ? 'n' : 'label');
            setReverse(true);
            setLimit(31);
          }}
        />
        <button className="iconBtn" aria-label={t('export')} onClick={share}>
          <Download />
        </button>
      </div>
      {tab === 2 ? (
        <Breakdown entry={report.info} days={report.daily.length} />
      ) : (
        <>
          <table>
            <thead>
              <tr>
                {columns.map((key, i) => (
                  <th key={key} className={i > 1 && i < 6 ? 'extraCol' : ''}>
                    <button
                      onClick={() => {
                        setSort(key);
                        setReverse(sort !== key || !reverse);
                      }}
                    >
                      {key === 'label' ? t(tab ? 'project' : 'date') : t(key)}
                      {sort === key && (reverse ? <ChevronDown /> : <ChevronUp />)}
                    </button>
                  </th>
                ))}
                <th style={{ width: 14 }} />
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, limit).map((row) => (
                <tr
                  key={row.label}
                  data-tip={usageSummary(row.label || t('unknown'), row)}
                  onClick={() => detail(row)}
                >
                  <td>
                    <button aria-label={row.label || t('unknown')}>{name(row)}</button>
                  </td>
                  <td>{amount(row.n)}</td>
                  {parts.map((key) => (
                    <td key={key} className="extraCol">
                      {key === 'reasoning' && !row.known ? '—' : amount(row[key])}
                    </td>
                  ))}
                  <td>{money(row.usd)}</td>
                  <td>{chats(row)}</td>
                  <td>
                    <ChevronRight />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length > limit && (
            <button className="more" onClick={() => setLimit((n) => n + 31)}>
              {t('more')}
            </button>
          )}
          {!rows.length && <div className="empty">{t('empty')}</div>}
        </>
      )}
    </section>
  );
}

export function ShareSheet({ report, caption }: { report: Report; caption: string }) {
  const { t } = useTranslation(undefined, { keyPrefix: 'usage' });
  const [feedback, set] = useState('');
  const { info } = report;
  const summary = [
    'CC GUI · ' + t('title'),
    caption,
    info.n.toLocaleString() + ' Token · ' + t('chatCount', { n: chats(info) }),
    t('estimate') + ' ' + money(info.usd),
  ].join('\n');
  useEffect(
    () => () => {
      delete window.onUsageExport;
    },
    [],
  );
  function download() {
    const id = crypto.randomUUID();
    window.onUsageExport = (request, ok) => {
      if (request === id) set(ok ? 'saved' : 'exportError');
    };
    sendToJava('usage_export', { id, csv: csv(report) });
  }
  return (
    <>
      <pre>{summary}</pre>
      <p className="dim">{t('privacy')}</p>
      <div className="row">
        <button
          className="primary"
          onClick={async () => set((await copyToClipboard(summary)) ? 'copied' : 'copyError')}
        >
          <Copy />
          {t('copy')}
        </button>
        <button className="secondary" onClick={download}>
          <Download />
          {t('export')}
        </button>
      </div>
      {feedback && <p role="status">{t(feedback)}</p>}
    </>
  );
}
