import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendToJava } from '../../../utils/bridge.js';
import {
  addHistoryItem,
  canUseLocalStorage,
  clearAllHistory,
  clearLowImportanceHistory,
  deleteHistoryItem,
  isHistoryCompletionEnabled,
  loadCounts,
  loadHistory,
  loadHistoryWithImportance,
  loadTimestamps,
  saveHistory,
  saveTimestamps,
  updateHistoryItem,
} from './inputHistoryStorage.js';

vi.mock('../../../utils/bridge.js', () => ({ sendToJava: vi.fn() }));

const historyKey = 'chat-input-history';
const countsKey = 'chat-input-history-counts';
const timestampsKey = 'chat-input-history-timestamps';
const enabledKey = 'historyCompletionEnabled';
const older = '2025-01-02T03:04:05.000Z';
const newer = '2025-02-03T04:05:06.000Z';

function seed(items: string[], counts: Record<string, number>, timestamps: Record<string, string>) {
  window.localStorage.setItem(historyKey, JSON.stringify(items));
  window.localStorage.setItem(countsKey, JSON.stringify(counts));
  window.localStorage.setItem(timestampsKey, JSON.stringify(timestamps));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe('input history reads', () => {
  it('defaults to empty history and enabled completion until explicitly disabled', () => {
    expect(loadHistoryWithImportance()).toEqual([]);
    expect(isHistoryCompletionEnabled()).toBe(true);
    window.localStorage.setItem(enabledKey, 'false');
    expect(isHistoryCompletionEnabled()).toBe(false);
    saveTimestamps([]);
    expect(window.localStorage.getItem(timestampsKey)).toBeNull();
  });

  it.each(['', '{broken', 'null', '"text"'])('ignores invalid storage data %j', (raw) => {
    for (const key of [historyKey, countsKey, timestampsKey]) {
      window.localStorage.setItem(key, raw);
    }
    expect(loadHistory()).toEqual([]);
    expect(loadCounts()).toEqual({});
    expect(loadTimestamps()).toEqual({});
  });

  it('filters malformed entries without discarding valid records or changing their order', () => {
    window.localStorage.setItem(historyKey, '["one",null,"",42,"two","three"]');
    window.localStorage.setItem(countsKey, '{"one":"3","two":4,"three":1e400}');
    window.localStorage.setItem(timestampsKey, '{"one":"stored","two":false,"three":null}');
    expect(loadHistory()).toEqual(['one', 'two', 'three']);
    expect(loadCounts()).toEqual({ two: 4 });
    expect(loadTimestamps()).toEqual({ one: 'stored' });
    expect(loadHistoryWithImportance()).toEqual([
      { text: 'two', importance: 4, timestamp: undefined },
      { text: 'one', importance: 1, timestamp: 'stored' },
      { text: 'three', importance: 1, timestamp: undefined },
    ]);
  });

  it('defaults to empty records if localStorage exists but reads fail', () => {
    vi.stubGlobal('localStorage', {
      getItem() {
        throw new Error('Access denied');
      },
    });
    expect(canUseLocalStorage()).toBe(true);
    expect(loadHistory()).toEqual([]);
    expect(loadCounts()).toEqual({});
    expect(loadTimestamps()).toEqual({});
    expect(isHistoryCompletionEnabled()).toBe(true);
  });

  it('keeps history in memory and still forwards explicit deletions when storage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    const items = ['one', 'two'];
    expect(canUseLocalStorage()).toBe(false);
    expect(loadHistoryWithImportance()).toEqual([]);
    expect(isHistoryCompletionEnabled()).toBe(true);
    expect(saveHistory(items)).toBe(items);
    saveTimestamps(items);
    addHistoryItem('ignored');
    updateHistoryItem('old', 'new', 2);
    expect(clearLowImportanceHistory()).toBe(0);
    deleteHistoryItem('one');
    clearAllHistory();
    expect(vi.mocked(sendToJava).mock.calls).toEqual([
      ['delete_input_history_item', 'one'],
      ['clear_input_history', {}],
    ]);
  });
});

describe('input history write failures', () => {
  const items = ['oldest', 'middle', 'latest'];

  it.each([
    { name: 'QuotaExceededError' },
    { name: 'NS_ERROR_DOM_QUOTA_REACHED' },
    { code: 22 },
    { code: 1014 },
  ])('tries successively shorter suffixes for %j', (error) => {
    const setItem = vi.fn().mockImplementationOnce(() => { throw error; });
    vi.stubGlobal('localStorage', { setItem });
    expect(saveHistory(items)).toEqual(['middle', 'latest']);
    expect(setItem.mock.calls).toEqual([
      [historyKey, '["oldest","middle","latest"]'],
      [historyKey, '["middle","latest"]'],
    ]);
  });

  it('keeps the original list in memory if even the newest item exceeds quota', () => {
    const setItem = vi.fn(() => { throw new DOMException('Full', 'QuotaExceededError'); });
    vi.stubGlobal('localStorage', { setItem });
    expect(saveHistory(items)).toBe(items);
    expect(setItem.mock.calls).toEqual([
      [historyKey, '["oldest","middle","latest"]'],
      [historyKey, '["middle","latest"]'],
      [historyKey, '["latest"]'],
    ]);
  });

  it('stops retrying on a non-quota error', () => {
    const setItem = vi.fn()
      .mockImplementationOnce(() => { throw new DOMException('Full', 'QuotaExceededError'); })
      .mockImplementation(() => { throw new Error('Storage blocked'); });
    vi.stubGlobal('localStorage', { setItem });
    expect(saveHistory(items)).toBe(items);
    expect(setItem).toHaveBeenCalledTimes(2);
  });

  it('does not trim history or notify the backend if a cleanup write fails', () => {
    seed(items, { middle: 4, latest: 3 }, { oldest: older });
    const getItem = window.localStorage.getItem.bind(window.localStorage);
    const setItem = vi.fn(() => { throw new DOMException('Full', 'QuotaExceededError'); });
    vi.stubGlobal('localStorage', { getItem, setItem });
    expect(clearLowImportanceHistory()).toBe(0);
    expect(setItem.mock.calls).toEqual([[historyKey, '["middle","latest"]']]);
    expect(sendToJava).not.toHaveBeenCalled();
  });
});

describe('input history retention', () => {
  it('keeps the newest 200 texts and the 200 most important counts with their timestamps', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(newer));
    const items = Array.from({ length: 200 }, (_, index) => `item-${index}`);
    const counts = Object.fromEntries(items.map((item) => [item, item === 'item-5' ? 1 : 2]));
    const timestamps = Object.fromEntries(items.map((item) => [item, older]));
    seed(items, counts, timestamps);
    addHistoryItem('  latest\u200B  ', 3.7);

    expect(loadHistory()).toEqual([...items.slice(1), 'latest']);
    delete counts['item-5'];
    delete timestamps['item-5'];
    expect(loadCounts()).toEqual({ ...counts, latest: 3 });
    expect(loadTimestamps()).toEqual({ ...timestamps, latest: newer });
    expect(sendToJava).toHaveBeenCalledWith('record_input_history', '["latest"]');
  });

  it('timestamps a batch together and drops the oldest timestamps at the limit', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(newer));
    const stamps = Array.from({ length: 198 }, (_, index) => [`item-${index}`, older]);
    const retained = Object.fromEntries(stamps);
    seed([], {}, { ...retained, stale: '2020-01-01', olderStill: '2021-01-01' });
    saveTimestamps(['one', 'two']);
    expect(loadTimestamps()).toEqual({ ...retained, one: newer, two: newer });
  });

  it('removes low-importance records and syncs deletions in history order', () => {
    seed(
      ['missing', 'keep', 'low', 'medium'],
      { keep: 3, low: 1, medium: 2 },
      { missing: older, keep: newer, low: newer, medium: older },
    );
    expect(clearLowImportanceHistory()).toBe(2);
    expect(loadHistory()).toEqual(['keep', 'medium']);
    expect(loadCounts()).toEqual({ keep: 3, medium: 2 });
    expect(loadTimestamps()).toEqual({ keep: newer, medium: older });
    expect(clearLowImportanceHistory(2)).toBe(1);
    expect(loadHistoryWithImportance()).toEqual([{ text: 'keep', importance: 3, timestamp: newer }]);
    expect(vi.mocked(sendToJava).mock.calls).toEqual([
      ['delete_input_history_item', 'missing'],
      ['delete_input_history_item', 'low'],
      ['delete_input_history_item', 'medium'],
    ]);
  });

  it('deletes all matching items and clears only history keys, leaving the completion setting intact', () => {
    seed(['one', 'two', 'one'], { one: 3, two: 4 }, { one: older, two: newer });
    window.localStorage.setItem(enabledKey, 'false');
    deleteHistoryItem('one');
    expect(loadHistory()).toEqual(['two']);
    expect(loadCounts()).toEqual({ two: 4 });
    expect(loadTimestamps()).toEqual({ two: newer });

    clearAllHistory();
    for (const key of [historyKey, countsKey, timestampsKey]) {
      expect(window.localStorage.getItem(key)).toBeNull();
    }
    expect(window.localStorage.getItem(enabledKey)).toBe('false');
    expect(vi.mocked(sendToJava).mock.calls).toEqual([
      ['delete_input_history_item', 'one'],
      ['clear_input_history', {}],
    ]);
  });
});

describe('input history edits', () => {
  it.each([
    [2, 4],
    [7.8, 7],
  ])('merges importance %s and keeps the target timestamp', (requested, expected) => {
    seed(['source', 'other', 'target'], { source: 9, target: 4 }, { source: newer, target: older });
    updateHistoryItem('source', '  target\u200B ', requested);
    expect(loadHistory()).toEqual(['other', 'target']);
    expect(loadCounts()).toEqual({ target: expected });
    expect(loadTimestamps()).toEqual({ target: older });
    expect(vi.mocked(sendToJava).mock.calls).toEqual([
      ['delete_input_history_item', 'source'],
      ['record_input_history', '["target"]'],
    ]);
  });

  it('transfers the timestamp on rename and preserves it when editing importance alone', () => {
    seed(['old', 'other'], { old: 4 }, { old: older });
    updateHistoryItem('old', 'renamed', 2);
    expect(loadHistory()).toEqual(['renamed', 'other']);
    expect(loadCounts()).toEqual({ renamed: 2 });
    expect(loadTimestamps()).toEqual({ renamed: older });

    vi.mocked(sendToJava).mockClear();
    updateHistoryItem('renamed', 'renamed', 0);
    expect(loadCounts()).toEqual({ renamed: 1 });
    expect(loadTimestamps()).toEqual({ renamed: older });
    expect(sendToJava).not.toHaveBeenCalled();
  });
});
