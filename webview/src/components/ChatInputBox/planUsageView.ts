import type { TFunction } from 'i18next';
import {
  clampPercent,
  formatBalance,
  formatFullReset,
  LOW_REMAINING_PCT,
  usageProjection,
  windowShortLabel,
  type CapacityWindow,
  type PlanUsageDisplay,
  type PlanUsageSnapshot,
} from '../../utils/planUsagePace';

/** Use the same percentage in the summary and details, including tiny usage. */
export function formatPlanUsagePercent(value: number): string {
  const pct = clampPercent(value);
  const rounded = Math.round(pct);
  if (pct > 0 && rounded === 0) return '<1%';
  if (pct < 100 && rounded === 100) return '>99%';
  return `${rounded}%`;
}

/**
 * Non-Claude providers ride the shared indicator, so the tooltip has to name
 * whoever produced the numbers on screen; without this the Claude label would
 * sit above another provider's quota.
 */
function planUsageTitle(provider: string | undefined, t: TFunction): string {
  switch (provider) {
    case 'devin':
      return t('config.devinQuota.title');
    case 'grok':
      return t('chat.planUsage.grokTitle', { defaultValue: 'Grok plan usage' });
    case 'gemini':
      return t('chat.planUsage.geminiTitle', { defaultValue: 'Antigravity plan usage' });
    case 'codex':
      return t('chat.planUsage.codexTitle', { defaultValue: 'Codex plan usage' });
    default:
      return t('chat.planUsage.title', { defaultValue: 'Claude plan usage' });
  }
}

/** Model family a window bills; empty when the payload carries no family. */
function planUsageSeriesLabel(series: string | undefined, t: TFunction): string {
  switch (series) {
    case 'gemini':
      return t('chat.planUsage.seriesGemini', { defaultValue: 'Gemini' });
    case '3p':
      return t('chat.planUsage.series3p', { defaultValue: 'Claude and GPT' });
    default:
      return '';
  }
}

/**
 * `Gemini · 7d` — a bare period cannot say which family's pool the number came
 * from, and vendors like Antigravity report one pool per family under the same
 * caption.
 */
function planUsagePeriodCaption(window: CapacityWindow | null | undefined, fallback: string, t: TFunction): string {
  const period = window?.label || window?.periodType || window?.id || fallback;
  const series = planUsageSeriesLabel(window?.series, t);
  return series ? `${series} · ${period}` : period;
}

/** Show at most two meaningful units. Short windows need minute precision. */
function duration(ms: number, language: string) {
  const total = Math.max(1, Math.round(ms / 60000));
  const units = [
    ['day', Math.floor(total / 1440)],
    ['hour', Math.floor(total / 60) % 24],
    ['minute', total % 60],
  ] as const;
  return units.filter(([, n]) => n).slice(0, 2).map(([unit, n]) =>
    new Intl.NumberFormat(language, { style: 'unit', unit, unitDisplay: 'short' }).format(n),
  ).join(' ');
}

export function derivePlanUsageView(snapshot: PlanUsageSnapshot, display: PlanUsageDisplay, language: string, t: TFunction) {
  const windows = snapshot.windows ?? [];
  const selected = windows.find(w => w.id === display.windowId);
  const now = new Date();
  const projection = usageProjection(display.capacityPct, {
    ...display,
    // Two limits can reset at the same instant but start at different times.
    periodStart: display.resetAt === snapshot.resetAt && display.periodType === snapshot.periodType
      ? snapshot.periodStart : null,
    stale: snapshot.stale,
  }, now);
  const { remaining, status, resetMs, untilEmpty } = projection;
  const remainingText = formatPlanUsagePercent(remaining);
  const remainingLabel = t('chat.planUsage.remaining', { defaultValue: 'Left' });
  const title = planUsageTitle(snapshot.provider, t);
  const tier = snapshot.level?.toUpperCase();
  const badge = t(`chat.planUsage.status.${status}`, { defaultValue: status });
  const resetIn = resetMs && !snapshot.stale
    ? t('chat.planUsage.resetIn', { time: duration(resetMs, language) }) : '';
  const forecast = untilEmpty !== null && resetMs !== null && resetMs - untilEmpty >= 60000
    ? t('chat.planUsage.forecast', {
      time: duration(untilEmpty, language),
      early: duration(resetMs - untilEmpty, language),
    }) : '';
  const row = (period: string, used: number, resetAt?: string | null) => {
    const reset = formatFullReset(resetAt, language);
    return {
      usage: t('chat.planUsage.tooltipWindow', {
        period, percent: formatPlanUsagePercent(used), defaultValue: '{{period}} · {{percent}} used',
      }),
      reset: reset ? snapshot.provider === 'devin'
        ? t('config.devinQuota.reset', { value: reset })
        : t('chat.planUsage.tooltipReset', { value: reset, defaultValue: 'Resets: {{value}} (local time)' }) : '',
    };
  };
  const main = row(planUsagePeriodCaption(selected, display.label || display.periodType || display.windowId || 'limit', t),
    display.capacityPct, display.resetAt);
  const others = windows.filter(w => w !== selected).map(w => ({
    ...row(planUsagePeriodCaption(w, w.id, t), w.usedPct, w.resetAt),
    id: w.id,
    label: w.label ?? windowShortLabel(w.periodType ?? w.id),
    used: w.usedPct,
  }));
  const warning = snapshot.stale ? undefined : others
    .filter(w => w.used >= 100 - LOW_REMAINING_PCT && w.used > display.capacityPct)
    .sort((a, b) => b.used - a.used)[0];
  const switchHint = windows.length > 1
    ? t('chat.planUsage.clickToSwitch', { defaultValue: 'Click period label to switch window' }) : '';
  const startupReading = snapshot.provider === 'devin' && snapshot.stale;
  const updated = !startupReading && snapshot.fetchedAt && snapshot.fetchedAt > 0 && snapshot.fetchedAt <= now.getTime()
    ? t('chat.planUsage.updated', { time: new Date(snapshot.fetchedAt).toLocaleString(language) }) : '';
  const stale = startupReading ? t('config.devinQuota.startup')
    : snapshot.stale ? t(snapshot.dormant ? 'chat.planUsage.staleIdle' : 'chat.planUsage.stale') : '';
  const tooltip = [title, tier, remainingLabel + ' ' + remainingText, badge, main.usage, resetIn, forecast, main.reset,
    ...others.flatMap(w => [w.usage, w.reset]), switchHint, updated, stale].filter(Boolean).join('\n');
  return {
    remaining, remainingText, remainingLabel, status, title, tier, badge, resetIn, forecast, main, others,
    warning, switchHint, updated, stale, tooltip,
    winLabel: display.label ?? windowShortLabel(display.windowId || display.periodType),
  };
}

export type PlanUsageView = ReturnType<typeof derivePlanUsageView>;

/** Multi-line tooltip text for the prepaid balance view. */
export function buildBalanceTooltip(
  snapshot: PlanUsageSnapshot | null,
  amount: string,
  t: TFunction,
): string {
  const balance = snapshot?.balance;
  const lines: string[] = [
    t('chat.planUsage.balanceRemaining', {
      value: amount,
      defaultValue: 'Balance: {{value}}',
    }),
  ];
  if (balance && (balance.total != null || balance.used != null)) {
    lines.push(
      t('chat.planUsage.balanceDetail', {
        total: balance.total != null ? formatBalance(balance.total, balance.unit) : '—',
        used: balance.used != null ? formatBalance(balance.used, balance.unit) : '—',
        defaultValue: 'Total {{total}} · Used {{used}}',
      }),
    );
  }
  if (snapshot?.stale) {
    lines.push(
      t('chat.planUsage.stale', {
        defaultValue: 'Data may be outdated (refresh failed)',
      }),
    );
  }
  return lines.join('\n');
}
