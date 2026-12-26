import type { ClaudeMessage } from '../types';

/** A finite number can still be outside the range supported by Date. */
function timestampMs(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

/** Keep display fallback independent of the timestamps used for matching and ordering. */
export function displayTimestampMs(message: ClaudeMessage): number | undefined {
  const raw = typeof message.raw === 'object' ? message.raw : undefined;
  return timestampMs(raw?.timestamp) ?? timestampMs(message.timestamp);
}

/** Native compaction records use non-positive values for an unknown time. */
export function hasCompactionTime(value: unknown): value is string | number {
  return (timestampMs(value) ?? 0) > 0;
}
