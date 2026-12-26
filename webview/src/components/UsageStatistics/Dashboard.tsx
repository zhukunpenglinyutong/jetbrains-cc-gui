import { lazy, Suspense, memo, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { ArrowLeftRight, ChevronDown, ChevronUp, Info, Maximize2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  money,
  chats,
  pct,
  color,
  usageSummary,
  type Filter,
  type Report,
  type Source,
  type Totals,
} from './data';
import { Group, Logo } from './common';
import { periods } from './timeRange';
import { useTokenFormat } from './useTokenFormat';
import { Trend, Heatmap } from './Charts';
import { Breakdown, Details } from './Details';

const ShareSheet = lazy(() => import('./share/ShareSheet'));

interface Props {
  report: Report;
  filter: Filter;
  setFilter: Dispatch<SetStateAction<Filter>>;
  share: number;
  openShare: () => MessagePort;
}

type Popup = 'sources' | 'estimate' | 'share' | 'trend' | Totals;
export const Dashboard = memo(function Dashboard({ report, filter, setFilter, share, openShare }: Props) {
  const { t, i18n } = useTranslation(undefined, { keyPrefix: 'usage' });
  const { mode, format, cycle } = useTokenFormat();
  const [cost, setCost] = useState(0);
  const [metric, setMetric] = useState(0);
  const [all, setAll] = useState(false);
  const [popup, show] = useState<Popup | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const { info, whole, source, providers, models, from, to, week, month } = report;
  const range = from === to ? from : from + ' – ' + to;
  const caption = range + ' · ' + (source || t('all'));
  const selected = (name: Source | '') => {
    setFilter((f) => ({ ...f, source: f.source === name ? '' : name }));
    setAll(false);
    show(null);
  };
  useEffect(() => {
    if (share) show('share');
  }, [share]);
  useEffect(() => {
    if (popup) {
      dialog.current?.showModal();
      dialog.current?.scrollTo(0, 0);
    } else dialog.current?.close();
  }, [popup]);
  const switcher = <Group tiny value={cost} change={setCost} labels={['Token', t('usd')]} />;
  const chart = <Trend rows={report.trend} date={from} cost={cost} detail={show} format={format} />;
  const sourceTip = (name: Source) => {
    const entry = whole.stacks[name]!;
    return usageSummary(name + ' · ' + pct(entry.n, whole.n), entry, format);
  };
  const sourceList = (mode: 'filter' | 'rank' | 'cost') =>
    providers.map(({ name, size }) => {
      if (mode === 'cost' && source && name !== source) return null;
      const entry = whole.stacks[name]!;
      const ratio = pct(entry.n, whole.n);
      return (
        <button
          className="listItem"
          key={name}
          data-tip={sourceTip(name)}
          aria-pressed={source === name}
          onClick={() => (mode === 'cost' ? show(entry) : selected(name))}
        >
          <Logo name={name} />
          <span className="sourceValue title">
            <strong>{name}</strong>
            <span className="dim">{t('modelCount', { n: size })}</span>
          </span>
          <span className="smallBar">
            <i style={{ background: color(name), width: ratio }} />
          </span>
          <span className="sourceValue">
            <strong>{ratio}</strong>
            <span>{format(entry.n)}</span>
          </span>
          {mode !== 'rank' && <b>{money(entry)}</b>}
        </button>
      );
    });
  const focus = popup && typeof popup === 'object' ? popup : null;
  const tokens = format(info.n);
  const exact = info.n.toLocaleString(i18n.language);
  const tokenTip = tokens + ' Token' + (tokens === exact ? '' : ' · ' + exact) + '\n' + t('switchTokenFormat');
  const tokenKpi = (value: string) => [value, value + ' Token'];
  const kpis = [
    tokenKpi(format(week.n)),
    tokenKpi(format(month.n)),
    tokenKpi(format(month.n / 30)),
    [chats(month), t('chatCount', { n: chats(month) })],
  ];
  return (
    <div className="grid" data-token-format={mode}>
      <div className="stack primaryStack">
        <section className="panel">
          <div className="row between topline">
            <Group
              labels={periods.map((k) => t(k))}
              value={filter.period}
              change={(period) => setFilter((f) => ({ ...f, period }))}
            />
            <button
              className="filter"
              data-tip={t('sources') + ' · ' + (source || t('all'))}
              onClick={() => show('sources')}
            >
              <Logo name={source} />
              <span>{source || t('all')}</span>
              <ChevronDown />
            </button>
          </div>
          {periods[filter.period] === 'custom' && (
            <div className="row dates">
              {(['from', 'to'] as const).map((k) => (
                <input
                  key={k}
                  type="date"
                  aria-label={t(k)}
                  value={filter[k]}
                  min={k === 'from' ? '2020-01-01' : filter.from}
                  max={k === 'from' ? filter.to : filter.today}
                  onChange={(e) => {
                    const value = e.target.value;
                    if (value && e.target.validity.valid) setFilter((f) => ({ ...f, [k]: value }));
                  }}
                />
              ))}
            </div>
          )}
          <div className="numbers">
            <div>
              <div className="dim">{t('tokens')}</div>
              <button
                type="button"
                className="amount"
                data-tip={tokenTip}
                aria-label={t('tokens') + ' ' + tokens + ' · ' + t('switchTokenFormat')}
                onClick={cycle}
              >
                {tokens}
                <ArrowLeftRight aria-hidden="true" />
              </button>
            </div>
            <div className="price">
              <button className="dim" data-tip={t('costHint')} onClick={() => show('estimate')}>
                {t('estimate')} <Info />
              </button>
              <b data-tip={info.unpriced && info.usd ? t('partialCost') : undefined}>{money(info)}</b>
            </div>
          </div>
          <div className="date dim">
            {range} · {t('chatCount', { n: chats(info) })}
          </div>
          {!info.n && <p className="dim">{t('empty')}</p>}
          <div className="split">
            {providers.map(({ name }) => (
              <span
                key={name}
                data-tip={sourceTip(name)}
                style={{
                  flex: whole.stacks[name]!.n,
                  background: color(name),
                  opacity: source && source !== name ? 0.22 : 1,
                }}
              />
            ))}
          </div>
          <div className="legend">
            {providers.map(({ name }) => (
              <button
                key={name}
                data-tip={sourceTip(name)}
                aria-pressed={!source || source === name}
                onClick={() => selected(name)}
              >
                <i className="swatch" style={{ background: color(name) }} />
                <span>{name}</span>
                <b>{pct(whole.stacks[name]!.n, whole.n)}</b>
              </button>
            ))}
          </div>
          <div className="row chartHead">
            <h3>{t('trend')}</h3>
            <div className="end">{switcher}</div>
            <button aria-label={t('zoom')} className="iconBtn" onClick={() => show('trend')}>
              <Maximize2 />
            </button>
          </div>
          {chart}
        </section>
        <Details report={report} detail={show} share={() => show('share')} format={format} />
      </div>
      <div className="stack sideStack">
        <section className="panel">
          <div className="kpis">
            {['last7', 'last30', 'avg30', 'chat30'].map((k, i) => (
              <div key={k} data-tip={t(k) + ' · ' + kpis[i][1]}>
                <b>{kpis[i][0]}</b>
                <small>{t(k)}</small>
              </div>
            ))}
          </div>
          <div className="row listHead between">
            <h3>{t('ranking')}</h3>
            <Group tiny value={metric} labels={[t('model'), t('source')]} change={setMetric} />
          </div>
          {metric ? (
            <>
              {sourceList('rank')}
              {source && (
                <button className="more" onClick={() => selected('')}>
                  {t('clear')}
                </button>
              )}
            </>
          ) : (
            <>
              {models.slice(0, all ? undefined : 3).map((m, i) => (
                <button
                  key={m.source + m.label}
                  className="listItem"
                  data-tip={usageSummary(m.source + ' · ' + (m.label || t('unknown')), m, format)}
                  onClick={() => show(m)}
                >
                  <span className="rank">{i + 1}</span>
                  <Logo name={m.source} />
                  <span className="title">{m.label || t('unknown')}</span>
                  <span className="smallBar">
                    <i style={{ background: color(m.source), width: pct(m.n, models[0].n) }} />
                  </span>
                  <b>{pct(m.n, info.n)}</b>
                </button>
              ))}
              {models.length > 3 && (
                <button className="more" onClick={() => setAll(!all)}>
                  {all ? t('less') : t('viewAll', { n: models.length })}
                  {all ? <ChevronUp /> : <ChevronDown />}
                </button>
              )}
            </>
          )}
        </section>
        <Heatmap days={report.heat} active={report.active} today={filter.today} detail={show} format={format} />
        <section className="panel wideOnly">
          <div className="row between listHead">
            <h3>{t('sources')}</h3>
            <span className="dim">{range}</span>
          </div>
          {sourceList('filter')}
        </section>
      </div>
      <dialog
        ref={dialog}
        className={popup === 'share' ? 'usageShare' : 'sheet'}
        aria-labelledby="usage-title"
        onCancel={() => show(null)}
        onClick={(e) => {
          if (e.target === dialog.current) {
            const r = e.currentTarget.getBoundingClientRect();
            if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right)
              show(null);
          }
        }}
      >
        {popup === 'share' ? (
          <Suspense fallback={<h3 id="usage-title">{t('share')}</h3>}>
            <ShareSheet report={report} openShare={openShare} close={() => show(null)} />
          </Suspense>
        ) : (
          <>
            <div className="row between">
              <h3 id="usage-title">
                {typeof popup === 'string' ? t(popup) : focus?.label || t('unknown')}
                {popup === 'estimate' && ' ' + money(info)}
              </h3>
              <button className="iconBtn" aria-label={t('close')} onClick={() => show(null)}>
                <X />
              </button>
            </div>
            <p className="dim">{caption}</p>
          </>
        )}
        {popup === 'sources' && (
          <>
            <button
              className="listItem"
              data-tip={usageSummary(t('all'), whole, format)}
              aria-pressed={!source}
              onClick={() => selected('')}
            >
              <Logo name="" />
              <span className="title">{t('all')}</span>
              <b>{format(whole.n)}</b>
              <b>{money(whole)}</b>
            </button>
            {sourceList('filter')}
          </>
        )}
        {popup === 'estimate' && (
          <>
            {sourceList('cost')}
            <p className="dim">{t('costHint')}</p>
          </>
        )}
        {popup === 'trend' && (
          <>
            <div className="row between listHead">
              <span>{cost ? money(info) : tokens}</span>
              {switcher}
            </div>
            {chart}
            {sourceList('cost')}
          </>
        )}
        {focus && (
          <>
            <div className="row between sheetTitle">
              {focus.n.toLocaleString(i18n.language)} Token <b>{money(focus)}</b>
            </div>
            <Breakdown entry={focus} format={format} />
          </>
        )}
      </dialog>
    </div>
  );
});
