import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { amount, chats, money, color, sources, usageSummary, type Point, type Totals } from './data';
import { Group } from './common';

type Detail = (value: Totals) => void;
export function Trend({
  rows,
  date,
  cost,
  detail,
}: {
  rows: Point[];
  date: string;
  cost: number;
  detail: Detail;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'usage' });
  const value = (row: Totals) => (cost ? (row.usd ?? 0) : row.n);
  const max = Math.max(0, ...rows.map(value));
  const interval = 10 ** Math.floor(Math.log10(max / 2 || 1));
  const ceiling = Math.ceil(max / (2 * interval)) * 2 * interval || 1;
  const ticks = Array.from({ length: Math.min(5, rows.length) }, (_, i) => {
    const label = rows[Math.round((i * (rows.length - 1)) / Math.min(rows.length - 1, 4))]?.label ?? '';
    return label.length > 5 ? label.slice(5, 10).replace('-', '/') : label;
  });
  return (
    <>
      <div className="plot">
        {[0, 0.5, 1].map((k) => (
          <div key={k} className="gridLine" style={{ bottom: k * 100 + '%' }}>
            <span>{k ? (cost ? '$' + +(k * ceiling).toPrecision(2) : amount(k * ceiling)) : 0}</span>
          </div>
        ))}
        {rows.map((row) => {
          const label = row.label.includes(':')
            ? date + ' · ' + row.label + ' – ' + row.label.slice(0, 3) + '59'
            : row.label;
          const title = usageSummary(label, row, t('chatCount', { n: chats(row) }));
          const sum = value(row);
          return (
            <button key={row.label} aria-label={title} onClick={() => detail(row)}>
              {cost === 1 && row.usd === null ? (
                '—'
              ) : (
                <span className="bars" style={{ height: (sum / ceiling) * 100 + '%' }}>
                  {sources.map((source) => {
                    const v = row.stacks[source];
                    return v && sum > 0 ? (
                      <i
                        key={source}
                        data-series={source}
                        data-value={cost ? money(v.usd) : v.n.toLocaleString()}
                        style={{ background: color(source), height: (value(v) / sum) * 100 + '%' }}
                      />
                    ) : null;
                  })}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="axis">
        {ticks.map((label, i) => (
          <span key={i}>{label}</span>
        ))}
      </div>
    </>
  );
}

const scale = ['var(--track)', '#295d50', '#258e6e', '#30bc8e', '#65e2ae'];
export function Heatmap({
  days,
  active,
  today,
  detail,
}: {
  days: Point[];
  active: string[];
  today: string;
  detail: Detail;
}) {
  const [mode, set] = useState(0);
  const { t, i18n } = useTranslation(undefined, { keyPrefix: 'usage' });
  const peak = Math.max(1, ...days.map((x) => x.n));
  const levels = scale.length - 1;
  const limit = (i: number) => Math.floor(peak * (i / levels) ** 2);
  const range = (i: number) => {
    const min = i ? limit(i - 1) + 1 : 0;
    const max = limit(i);
    if (min > max) return undefined;
    return (
      (min === max ? min.toLocaleString() : min.toLocaleString() + ' – ' + max.toLocaleString()) + ' Token'
    );
  };
  const weekday = new Intl.DateTimeFormat(i18n.language, { timeZone: 'UTC', weekday: 'short' });
  const items = days.map((day, i) => ({
    day,
    title: usageSummary(
      day.label + ' · ' + weekday.format(new Date(day.label)),
      day,
      t('chatCount', { n: chats(day) }),
    ),
    fill: scale[Math.ceil(Math.sqrt(day.n / peak) * levels)],
    x: Math.floor(i / 7),
    y: i % 7,
  }));
  const format = (day: string, options: Intl.DateTimeFormatOptions) =>
    new Date(day).toLocaleDateString(i18n.language, { ...options, timeZone: 'UTC' });
  const months = [...new Set(days.map((d) => d.label.slice(0, 7)))];
  const localTime = new Intl.DateTimeFormat('en', { timeZoneName: 'shortOffset' });
  const zone = localTime.formatToParts().find((p) => p.type === 'timeZoneName')?.value;
  return (
    <section className="panel">
      <div className="row listHead">
        <h3>{t('heat')}</h3>
        <span className="dim end" data-tip={localTime.resolvedOptions().timeZone}>
          {zone}
        </span>
        <Group labels={['2D', '3D']} value={mode} change={set} tiny />
      </div>
      {mode ? (
        <svg className="heat3d" viewBox="0 0 288 163" aria-label={t('heat')}>
          {items.map(({ day, title, fill, x, y }) => {
            const h = 3 + (day.n / peak) * 41;
            const enabled = day.label <= today;
            return (
              <g
                key={day.label}
                transform={'translate(' + (111 + (x - y) * 15) + ' ' + (55 + (x + y) * 6) + ')'}
                fill={fill}
                role={enabled ? 'button' : undefined}
                data-day={enabled ? day.label : undefined}
                aria-label={enabled ? title : undefined}
                tabIndex={enabled ? 0 : undefined}
                onKeyDown={(e) => {
                  if (enabled && ['Enter', ' '].includes(e.key)) {
                    e.preventDefault();
                    detail(day);
                  }
                }}
                onClick={() => enabled && detail(day)}
              >
                <path
                  d={'M-14 0l14 5.5 14-5.5v-' + h + 'l-14 5.5 -14-5.5z'}
                  style={{ filter: 'brightness(.65)' }}
                />
                <path d={'M0 5.5l14-5.5v-' + h + 'l-14 5.5z'} style={{ filter: 'brightness(.85)' }} />
                <path transform={'translate(0 ' + -h + ')'} d="M-14 0 0-5.5 14 0 0 5.5z" />
              </g>
            );
          })}
        </svg>
      ) : (
        <>
          <div className="row dim between">
            {months.map((m) => (
              <span key={m}>{format(m + '-01', { month: 'short' })}</span>
            ))}
          </div>
          <div className="calendar">
            <div className="weekdays">
              {days.slice(0, 7).map((d, i) => (
                <span key={i}>{i % 2 ? format(d.label, { weekday: 'narrow' }) : ''}</span>
              ))}
            </div>
            <div className="heat">
              {items.map(({ day, title, fill }) => (
                <button
                  key={day.label}
                  style={{ background: fill }}
                  aria-label={title}
                  disabled={day.label > today}
                  onClick={() => detail(day)}
                />
              ))}
            </div>
          </div>
        </>
      )}
      <div className="row between dim" style={{ marginTop: 12 }}>
        <span>{t('active', { n: active.length })}</span>
        <div className="row scale">
          {t('low')}
          {scale.map((c, i) => (
            <i key={c} data-tip={range(i)} style={{ background: c }} />
          ))}
          {t('high')}
        </div>
      </div>
      <div className="dim sect">
        {t('since')}　{active[0] ?? '—'}
      </div>
    </section>
  );
}
