import { useState } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  money,
  pct,
  colors,
  parts,
  chats,
  usageSummary,
  type Report,
  type TokenFormatter,
  type Totals,
} from './data';
import { Group } from './common';

export function Breakdown({ entry, days, format }: { entry: Totals; days?: number; format: TokenFormatter }) {
  const { t } = useTranslation(undefined, { keyPrefix: 'usage' });
  const partTip = (key: (typeof parts)[number]) =>
    t(key) +
    ' · ' +
    (key === 'reasoning' && !entry.known ? t('unknown') : format(entry[key]) + ' Token');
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
          <b>{key === 'reasoning' && !entry.known ? '—' : format(entry[key])}</b>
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
            <b data-tip={entry.unpriced && entry.usd ? t('partialCost') : undefined}>{money(entry)}</b>
          </div>
          <div className="listItem between">
            {t('avg')}
            <b>{format(entry.n / days)}</b>
          </div>
          <div className="listItem between">
            {t('avgCost')}
            <b>{money({ ...entry, usd: entry.usd / days })}</b>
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
  format,
}: {
  report: Report;
  detail: (v: Totals) => void;
  share: () => void;
  format: TokenFormatter;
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
        <Breakdown entry={report.info} days={report.daily.length} format={format} />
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
                  data-tip={usageSummary(row.label || t('unknown'), row, format)}
                  onClick={() => detail(row)}
                >
                  <td>
                    <button aria-label={row.label || t('unknown')}>{name(row)}</button>
                  </td>
                  <td>{format(row.n)}</td>
                  {parts.map((key) => (
                    <td key={key} className="extraCol">
                      {key === 'reasoning' && !row.known ? '—' : format(row[key])}
                    </td>
                  ))}
                  <td>{money(row)}</td>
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
