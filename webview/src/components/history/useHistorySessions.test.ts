import { describe, expect, it } from 'vitest';
import { groupHistorySessions } from './useHistorySessions';

describe('local history periods', () => {
  const now = new Date(2026, 2, 9, 0, 1);
  const session = (days: number, hour = 0) => ({
    sessionId: String(days), title: 'Session', messageCount: hour,
    lastTimestamp: new Date(2026, 2, 9 - days, hour).toISOString(),
  });

  it('uses local midnights, including across DST, and keeps unknown timestamps last', () => {
    const rows = [session(7), session(1, 23), session(29), session(0), session(30), session(2), session(6),
      { sessionId: 'unknown', title: 'Bad timestamp', lastTimestamp: 'invalid' }];
    expect(groupHistorySessions(rows, now, 'recent').map(g => [g.period, g.sessions.map(s => s.sessionId)])).toEqual([
      ['today', ['0']], ['yesterday', ['1']], ['lastWeek', ['2', '6']],
      ['lastMonth', ['7', '29']], ['older', ['30', 'unknown']],
    ]);
  });

  it('keeps the newest group first when sorting by message count', () => {
    const rows = [session(3, 10), session(4, 21), session(0)];
    expect(groupHistorySessions(rows, now, 'messages').flatMap(g => g.sessions.map(s => s.sessionId)))
      .toEqual(['0', '4', '3']);
  });
});
