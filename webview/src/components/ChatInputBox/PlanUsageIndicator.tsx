import React, { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatBalance,
  nextWindowId,
  readStoredWindowId,
  resolveDisplayWindow,
  writeStoredWindowId,
  type PlanUsageSnapshot,
} from '../../utils/planUsagePace';
import { PlanUsageLoading } from './PlanUsageLoading';
import { PlanUsageUnavailable } from './PlanUsageUnavailable';
import { PlanUsageRing } from './PlanUsageRing';
import { PlanUsageTooltip } from './PlanUsageTooltip';
import {
  buildBalanceTooltip,
  derivePlanUsageView,
} from './planUsageView';

export interface PlanUsageIndicatorProps {
  snapshot: PlanUsageSnapshot | null;
  status: 'idle' | 'loading' | 'ready' | 'unavailable';
  /**
   * A provider with different window IDs can keep its own selection. Read once
   * at mount: each provider mounts its own indicator, so a mounted instance
   * never changes owner.
   */
  windowStorageKey?: string;
}

/**
 * Compact summary with full reset dates and known windows in a tooltip.
 * Click the window chip (5h / 7d) to cycle between windows.
 */
export const PlanUsageIndicator: React.FC<PlanUsageIndicatorProps> = memo(({
  snapshot,
  status,
  windowStorageKey,
}) => {
  const { t, i18n } = useTranslation();
  const [windowId, setWindowId] = useState<string | null>(() => readStoredWindowId(windowStorageKey));

  const display = useMemo(() => {
    if (!snapshot?.present) return null;
    return resolveDisplayWindow(snapshot, windowId);
  }, [snapshot, windowId]);

  const windows = useMemo(() => snapshot?.windows ?? [], [snapshot]);
  const canSwitch = windows.length > 1;

  const onCycleWindow = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!canSwitch) return;
    const next = nextWindowId(windows, display?.windowId ?? windowId);
    if (!next) return;
    setWindowId(next);
    writeStoredWindowId(next, windowStorageKey);
  }, [canSwitch, windows, display?.windowId, windowId, windowStorageKey]);

  if (status === 'idle') return null;
  if (!display || !snapshot) {
    if (status === 'loading') return <PlanUsageLoading t={t} />;
    return <PlanUsageUnavailable tooltip={snapshot?.message || t('chat.planUsage.unavailable', {
      defaultValue: 'Usage unavailable',
    })} t={t} />;
  }

  if (snapshot.balance && !windows.length) {
    const { remaining, unit } = snapshot.balance;
    const amount = formatBalance(remaining, unit);
    // Use the same cent rounding for the amount and the exhausted state.
    const exhausted = Math.round(remaining * 100) <= 0;
    return (
      <PlanUsageTooltip
        className={`plan-usage pace-${exhausted ? 'red' : 'neutral'}`}
        tooltip={buildBalanceTooltip(snapshot, amount, t)}
      >
        <span className="plan-usage-balance">
          {t('chat.planUsage.balanceLabel', { defaultValue: 'Balance: ' })}
          {amount}
        </span>
      </PlanUsageTooltip>
    );
  }

  return (
    <PlanUsageRing
      view={derivePlanUsageView(snapshot, display, i18n.language, t)}
      onCycleWindow={onCycleWindow}
    />
  );
});

PlanUsageIndicator.displayName = 'PlanUsageIndicator';
