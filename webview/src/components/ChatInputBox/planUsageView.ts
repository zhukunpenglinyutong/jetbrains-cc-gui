import type { TFunction } from 'i18next';
import {
  clampPercent,
  formatBalance,
  formatFullReset,
  paceColor,
  resolveTimeBudget,
  windowShortLabel,
  worstPaceColor,
  type CapacityWindow,
  type PaceColor,
  type PlanUsageDisplay,
  type PlanUsageSnapshot,
} from '../../utils/planUsagePace';

export interface PlanUsageBalanceView {
  /** Formatted remaining amount, e.g. "¥42.50". */
  amount: string;
  /** Red when the balance is exhausted, neutral otherwise. */
  color: PaceColor;
}

export interface PlanUsageView {
  present: boolean;
  tp: number;
  color: PaceColor;
  worstColor: PaceColor;
  fullReset: string;
  winLabel: string;
  /** Non-null only for prepaid balance vendors without pct windows. */
  balance: PlanUsageBalanceView | null;
}

/**
 * Derived view values for the indicator.
 * Bar/% = selected window; trailing dot = worst across all windows.
 * Prepaid balance vendors (DeepSeek/Moonshot/OpenRouter/…) have no
 * percentage denominator — when a balance exists and there are no windows,
 * the indicator renders the labeled amount instead of the bar.
 */
export function derivePlanUsageView(
  snapshot: PlanUsageSnapshot | null,
  display: PlanUsageDisplay | null,
  language: string,
): PlanUsageView {
  const present = !!display && typeof display.capacityPct === 'number' && !!snapshot?.present;
  const tp = present ? clampPercent(display!.capacityPct) : 0;
  const tt = present
    ? resolveTimeBudget({
      resetAt: display!.resetAt,
      periodStart: snapshot?.periodStart,
      periodType: display!.periodType,
    })
    : null;
  const color = present ? paceColor(tp, tt) : 'neutral';
  const worstColor = present && snapshot ? worstPaceColor(snapshot) : 'neutral';
  const fullReset = present ? formatFullReset(display!.resetAt, language) : '';
  const winLabel = display?.label ?? windowShortLabel(display?.windowId || display?.periodType);
  const balance = snapshot?.balance;
  const balanceView: PlanUsageBalanceView | null =
    balance && (snapshot?.windows ?? []).length === 0
      ? {
        amount: formatBalance(balance.remaining, balance.unit),
        // Color follows the displayed amount (rounded to cents), so a
        // remaining $0.004 renders as a red "$0.00", not a green one.
        color: (Math.round(balance.remaining * 100) / 100 <= 0 ? 'red' : 'neutral') as PaceColor,
      }
      : null;
  return { present, tp, color, worstColor, fullReset, winLabel, balance: balanceView };
}

/** Use the same percentage in the summary and details, including tiny usage. */
export function formatPlanUsagePercent(value: number): string {
  const pct = clampPercent(value);
  const rounded = Math.round(pct);
  return pct > 0 && rounded === 0 ? '<1%' : `${rounded}%`;
}

export interface PlanUsageTooltipArgs {
  present: boolean;
  snapshot: PlanUsageSnapshot | null;
  tp: number;
  fullReset: string;
  display: PlanUsageDisplay | null;
  windows: CapacityWindow[];
  worstColor: PaceColor;
  color: PaceColor;
  language: string;
  t: TFunction;
}

/**
 * Non-Claude providers ride the shared indicator, so the tooltip has to name
 * whoever produced the numbers on screen; without this the Claude label would
 * sit above another provider's quota.
 */
function planUsageTitle(provider: string | undefined, t: TFunction): string {
  switch (provider) {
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

/** Multi-line tooltip text for the indicator. */
export function buildPlanUsageTooltip({
  present,
  snapshot,
  tp,
  fullReset,
  display,
  windows,
  worstColor,
  color,
  language,
  t,
}: PlanUsageTooltipArgs): string {
  if (!present) {
    return snapshot?.message
      || t('chat.planUsage.unavailable', { defaultValue: 'Usage unavailable' });
  }
  const shownWindow = windows.find((candidate) => candidate.id === display?.windowId);
  const period = planUsagePeriodCaption(
    shownWindow,
    display?.label || display?.periodType || display?.windowId || 'limit',
    t,
  );
  const lines = [planUsageTitle(snapshot?.provider, t)];
  if (snapshot?.level) {
    lines.push(snapshot.level.toUpperCase());
  }
  const appendWindow = (windowPeriod: string, usedPct: number, reset: string) => {
    lines.push(
      t('chat.planUsage.tooltipWindow', {
        period: windowPeriod,
        percent: formatPlanUsagePercent(usedPct),
        defaultValue: '{{period}} · {{percent}} used',
      }),
    );
    if (reset) {
      lines.push(t('chat.planUsage.tooltipReset', {
        value: reset,
        defaultValue: 'Resets: {{value}} (local time)',
      }));
    }
  };
  appendWindow(period, tp, fullReset);
  if (windows.length > 1) {
    for (const window of windows) {
      if (window.id === display?.windowId) continue;
      lines.push('');
      appendWindow(
        planUsagePeriodCaption(window, window.label ?? window.id, t),
        window.usedPct,
        formatFullReset(window.resetAt, language),
      );
    }
    if (worstColor !== color && worstColor !== 'neutral' && worstColor !== 'green') {
      lines.push(
        t('chat.planUsage.worstHint', {
          color: t(`chat.planUsage.paceColors.${worstColor}`, { defaultValue: worstColor }),
          defaultValue: 'Dot shows worst window ({{color}})',
        }),
      );
    }
    lines.push(
      t('chat.planUsage.clickToSwitch', {
        defaultValue: 'Click period label to switch window',
      }),
    );
  }
  if (snapshot?.stale) {
    // Dormant: nothing failed, the Grok daemon simply is not running to ask.
    lines.push(snapshot.dormant
      ? t('chat.planUsage.staleIdle', {
        defaultValue: 'Last reading. It refreshes the next time you use Grok',
      })
      : t('chat.planUsage.stale', {
        defaultValue: 'Data may be outdated (refresh failed)',
      }));
  }
  return lines.join('\n');
}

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
