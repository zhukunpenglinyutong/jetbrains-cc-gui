import type { ToastGate } from '../../../components/Toast';
import { sendBridgeEvent } from '../../../utils/bridge';
import { getTranscriptIdentity } from '../../../utils/sessionTransitionState';

const HISTORY_KEY = 'codex-cli-notices:v1';
const LIMIT = 64;
const VERSION_PAIR = /^\d{1,9}\.\d{1,9}\.\d{1,9}\/\d{1,9}\.\d{1,9}\.\d{1,9}$/;

function readHistory(): string[] | null {
  let value: string | null;
  try {
    value = localStorage.getItem(HISTORY_KEY);
  } catch {
    // Do not overwrite history that is temporarily unreadable.
    return null;
  }
  try {
    const stored: unknown = JSON.parse(value ?? '[]');
    if (Array.isArray(stored)) {
      return stored.slice(-LIMIT).filter(key => typeof key === 'string' && VERSION_PAIR.test(key));
    }
  } catch {
    // Replace a malformed cache after a successful display.
  }
  return [];
}

async function withNoticeLock(signal: AbortSignal, display: () => Promise<boolean>) {
  let entered = false;
  try {
    if (navigator.locks) {
      return await navigator.locks.request(HISTORY_KEY, { signal }, () => {
        entered = true;
        return display();
      });
    }
  } catch {
    // A denied lock can fall back to the tab guard. Never replay a failed display.
    if (entered || signal.aborted) return false;
  }
  return display();
}

/** Keep tab-local deduplication even when shared browser storage is unavailable. */
export function createCliNoticeGate() {
  const shown = new Set<string>();
  const presenting = new Map<string, AbortSignal>();
  return (version: unknown, minimum: unknown, isCurrentRuntime: () => boolean): ToastGate | null => {
    if (typeof version !== 'string' || typeof minimum !== 'string') return null;
    const key = version + '/' + minimum;
    if (!VERSION_PAIR.test(key) || shown.has(key)) return null;
    const transcript = getTranscriptIdentity();
    const current = () => isCurrentRuntime() && transcript === getTranscriptIdentity() && !document.hidden;

    return (show, signal) => withNoticeLock(signal, async () => {
      if (signal.aborted || !current() || shown.has(key) || presenting.get(key)?.aborted === false) return false;
      // All pairs share one bounded list. Read it inside the lock and hold it through display.
      if (readHistory()?.includes(key)) return false;
      presenting.set(key, signal);
      try {
        if (!await show() || signal.aborted || !current()) return false;
        shown.add(key);
        if (shown.size > LIMIT) shown.delete(shown.values().next().value!);
        try {
          // Without Web Locks, a different version may have finished displaying in the meantime.
          const history = readHistory();
          if (history && !history.includes(key)) {
            localStorage.setItem(HISTORY_KEY, JSON.stringify([...history, key].slice(-LIMIT)));
          }
        } catch {
          // The tab guard and IDE receipt still work if the cache is full.
        }
        sendBridgeEvent('codex_cli_notice_shown', key);
        return true;
      } finally {
        if (presenting.get(key) === signal) presenting.delete(key);
      }
    });
  };
}
