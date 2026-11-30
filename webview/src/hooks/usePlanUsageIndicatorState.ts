import { useState } from 'react';
import type { PlanUsageSnapshot } from '../utils/planUsagePace';

export type PlanUsageIndicatorState = {
  status: 'idle' | 'loading' | 'ready' | 'unavailable';
  snapshot: PlanUsageSnapshot | null;
};

const HIDDEN: PlanUsageIndicatorState = { status: 'idle', snapshot: null };

/**
 * Visibility state machine shared by context-bar quota feeds. Stays hidden
 * until the first usable payload (installs without quota must not show a
 * permanent dash); once data has been shown, a failed refresh degrades to
 * unavailable instead of hiding.
 *
 * "A reading was already shown" is the only value that has to survive
 * renders, so it is derived in render rather than synced through an effect:
 * the latch is monotone while the provider stays active, and adjusting it
 * here avoids the extra commit an effect would schedule.
 */
export function usePlanUsageIndicatorState(active: boolean, snapshot: PlanUsageSnapshot | null): PlanUsageIndicatorState {
  const [hasShownReading, setHasShownReading] = useState(false);

  // Leaving the provider or losing subscription access resets the reading history.
  const nextHasShownReading = active && (hasShownReading || snapshot?.present === true);
  if (nextHasShownReading !== hasShownReading) {
    setHasShownReading(nextHasShownReading);
  }

  // Waiting for the first reply (or viewing another provider) keeps the bar hidden.
  if (!active || !snapshot) {
    return HIDDEN;
  }
  if (snapshot.present) {
    return { status: 'ready', snapshot };
  }
  return hasShownReading ? { status: 'unavailable', snapshot } : HIDDEN;
}
