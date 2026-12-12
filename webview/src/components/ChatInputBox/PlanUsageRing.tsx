import type { MouseEvent } from 'react';
import { BatteryLow, CircleSlash, Clock3, History, Minus, RefreshCw, TrendingDown, TrendingUp, TriangleAlert } from 'lucide-react';
import { PlanUsageTooltip } from './PlanUsageTooltip';
import type { PlanUsageView } from './planUsageView';

const statusIcons = {
  fast: TrendingUp, slow: TrendingDown, steady: Minus, unknown: Clock3,
  low: BatteryLow, empty: CircleSlash, unused: RefreshCw, stale: History,
};

function Ring({ view, large = false }: { view: PlanUsageView; large?: boolean }) {
  return (
    <span className={large ? 'quota-ring large' : 'quota-ring'} aria-hidden>
      <svg viewBox="0 0 40 40" fill="none" strokeWidth="4">
        <circle cx="20" cy="20" r="18" className="quota-track" />
        <circle cx="20" cy="20" r="18" stroke="currentColor" pathLength="100"
          strokeDasharray={`${view.remaining} 100`} transform="rotate(-90 20 20)" />
      </svg>
      {large && (
        <span className="quota-center">
          <strong>{view.remainingText}</strong>
          <span>{view.remainingLabel}</span>
        </span>
      )}
    </span>
  );
}

function QuotaDetails({ view }: { view: PlanUsageView }) {
  const Icon = statusIcons[view.status];
  return (
    <div className="quota-details" data-status={view.status}>
      <div className="quota-heading">
        <strong>{view.title}</strong>
        {view.tier && <span className="quota-tier">{view.tier}</span>}
        <span className="quota-badge"><Icon size="1.1em" />{view.badge}</span>
      </div>
      <div className="quota-body">
        <Ring view={view} large />
        <div>
          <strong>{view.main.usage}</strong>
          {view.resetIn && <div className="quota-caption">{view.resetIn}</div>}
          {view.forecast && <div className="quota-forecast">{view.forecast}</div>}
        </div>
      </div>
      {view.main.reset && <div className="quota-caption">{view.main.reset}</div>}
      {view.others.map(row => (
        <div key={row.id} className="quota-other">
          {view.warning?.id === row.id && <TriangleAlert size="1em" />}
          {row.usage}
          {row.reset && <div className="quota-caption">{row.reset}</div>}
        </div>
      ))}
      {view.switchHint && <div className="quota-caption">{view.switchHint}</div>}
      {view.updated && <div className="quota-caption">{view.updated}</div>}
      {view.stale && <div className="quota-stale">{view.stale}</div>}
    </div>
  );
}

interface PlanUsageRingProps {
  view: PlanUsageView;
  onCycleWindow: (e: MouseEvent) => void;
}

export function PlanUsageRing({ view, onCycleWindow }: PlanUsageRingProps) {
  const Icon = statusIcons[view.status];
  return (
    <PlanUsageTooltip className="plan-usage" tooltip={view.tooltip} details={<QuotaDetails view={view} />}>
      <span className="quota-summary" data-status={view.status}>
        <Ring view={view} />
        <span>{view.remainingLabel}</span>
        <span className="plan-usage-pct">{view.remainingText}</span>
      </span>
      {view.switchHint ? (
        <button type="button" className="plan-usage-window switchable" onClick={onCycleWindow} aria-label={view.switchHint}>
          {view.winLabel}
        </button>
      ) : view.winLabel !== '·' && <span className="plan-usage-window">{view.winLabel}</span>}
      {view.warning ? (
        <span className="quota-warning" data-status={view.warning.used >= 100 ? 'empty' : 'low'}>
          {view.warning.label}<TriangleAlert size={12} />
        </span>
      ) : <Icon className="quota-trend" data-status={view.status} size={13} aria-hidden />}
    </PlanUsageTooltip>
  );
}
