/** Local persistence for input history. Callers own synchronization with the IDE. */

/** localStorage key for chat input history */
export const HISTORY_STORAGE_KEY = 'chat-input-history';
/** localStorage key for history usage counts (importance) */
export const HISTORY_COUNTS_KEY = 'chat-input-history-counts';
/** localStorage key for history timestamps */
export const HISTORY_TIMESTAMPS_KEY = 'chat-input-history-timestamps';
/** localStorage key for history completion enabled setting */
export const HISTORY_ENABLED_KEY = 'historyCompletionEnabled';

/**
 * Maximum number of count records to keep in localStorage
 * Prevents unbounded growth
 * Note: Must match backend MAX_COUNT_RECORDS (200) in input-history-service.cjs
 */
const MAX_COUNT_RECORDS = 200;

export function canUseLocalStorage(): boolean {
  try {
    return typeof window !== 'undefined' && !!window.localStorage;
  } catch {
    return false;
  }
}

function isQuotaExceededError(err: unknown): boolean {
  const domError = err as { name?: unknown; code?: unknown } | null;
  const name = typeof domError?.name === 'string' ? domError.name : '';
  const code = typeof domError?.code === 'number' ? domError.code : undefined;

  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 ||
    code === 1014
  );
}

/**
 * Load history items from localStorage
 */
export function loadHistory(): string[] {
  if (!canUseLocalStorage()) return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
  } catch {
    return [];
  }
}

/**
 * Load usage counts from localStorage
 */
export function loadCounts(): Record<string, number> {
  if (!canUseLocalStorage()) return {};
  try {
    const raw = window.localStorage.getItem(HISTORY_COUNTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};

    // Validate that all values are numbers
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * Load timestamps from localStorage
 */
export function loadTimestamps(): Record<string, string> {
  if (!canUseLocalStorage()) return {};
  try {
    const raw = window.localStorage.getItem(HISTORY_TIMESTAMPS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};

    // Validate that all values are strings
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

// These writes propagate errors so Settings can stop at the first failed write.
// Only saveHistory, used for input navigation, may drop older items on quota errors.
export function writeHistoryItems(items: string[]): void {
  window.localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items));
}

export function writeCounts(counts: Record<string, number>): void {
  window.localStorage.setItem(HISTORY_COUNTS_KEY, JSON.stringify(counts));
}

export function writeTimestamps(timestamps: Record<string, string>): void {
  window.localStorage.setItem(HISTORY_TIMESTAMPS_KEY, JSON.stringify(timestamps));
}

export function removeHistoryRecords(): void {
  window.localStorage.removeItem(HISTORY_STORAGE_KEY);
  window.localStorage.removeItem(HISTORY_COUNTS_KEY);
  window.localStorage.removeItem(HISTORY_TIMESTAMPS_KEY);
}

export function saveHistory(items: string[]): string[] {
  if (!canUseLocalStorage()) return items;

  try {
    writeHistoryItems(items);
    return items;
  } catch (err) {
    // If quota exceeded, drop older entries and retry, keeping the most recent.
    if (isQuotaExceededError(err)) {
      for (let startIndex = 1; startIndex < items.length; startIndex++) {
        try {
          const subset = items.slice(startIndex);
          writeHistoryItems(subset);
          return subset;
        } catch (retryErr) {
          if (!isQuotaExceededError(retryErr)) {
            return items;
          }
        }
      }

      // If even a single item cannot be stored, keep in-memory history only.
      return items;
    }

    return items;
  }
}

/**
 * Save timestamps for history items (batch operation)
 * @param texts Array of text items to update timestamps for
 */
export function saveTimestamps(texts: string[]): void {
  if (!canUseLocalStorage() || texts.length === 0) return;
  try {
    const timestamps = loadTimestamps();
    const now = new Date().toISOString();
    for (const text of texts) {
      timestamps[text] = now;
    }
    // Keep only MAX_COUNT_RECORDS timestamps
    const entries = Object.entries(timestamps);
    if (entries.length > MAX_COUNT_RECORDS) {
      // Sort by timestamp descending and keep the most recent
      entries.sort((a, b) => b[1].localeCompare(a[1]));
      const kept = entries.slice(0, MAX_COUNT_RECORDS);
      writeTimestamps(Object.fromEntries(kept));
    } else {
      writeTimestamps(timestamps);
    }
  } catch {
    // Ignore errors
  }
}

/**
 * Check if history completion is enabled
 */
export function isHistoryCompletionEnabled(): boolean {
  if (!canUseLocalStorage()) return true;
  try {
    const value = window.localStorage.getItem(HISTORY_ENABLED_KEY);
    return value !== 'false'; // Default to enabled
  } catch {
    return true;
  }
}

/**
 * Clean up counts to keep only the most frequently used records
 */
export function cleanupCounts(
  counts: Record<string, number>,
  timestamps?: Record<string, string>
): Record<string, number> {
  const entries = Object.entries(counts);
  if (entries.length <= MAX_COUNT_RECORDS) return counts;

  // Sort by count descending, keep top MAX_COUNT_RECORDS
  entries.sort((a, b) => b[1] - a[1]);
  const kept = entries.slice(0, MAX_COUNT_RECORDS);
  const keptKeys = new Set(kept.map(([key]) => key));

  // Sync timestamps: remove entries not in kept counts
  if (timestamps) {
    for (const key of Object.keys(timestamps)) {
      if (!keptKeys.has(key)) {
        delete timestamps[key];
      }
    }
  }

  return Object.fromEntries(kept);
}
