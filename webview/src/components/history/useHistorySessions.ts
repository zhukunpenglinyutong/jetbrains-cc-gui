import { useEffect, useMemo, useState } from 'react';
import { sumKnownHistoryMessages } from '../../utils/historyMessageCount';
import type { HistoryData, HistorySessionSummary } from '../../types';

const getComparableTimestamp = (timestamp: string | undefined) => {
  if (!timestamp) {
    return 0;
  }
  const value = new Date(timestamp).getTime();
  return Number.isNaN(value) ? 0 : value;
};

const deduplicateHistorySessions = (sessions: HistorySessionSummary[], nativeHistory: boolean) => {
  const deduplicated = new Map<string, HistorySessionSummary>();

  for (const session of sessions) {
    if (!session?.sessionId) {
      continue;
    }

    const existing = deduplicated.get(session.sessionId);
    if (!existing) {
      deduplicated.set(session.sessionId, session);
      continue;
    }

    const existingTs = getComparableTimestamp(existing.lastTimestamp);
    const incomingTs = getComparableTimestamp(session.lastTimestamp);
    const preferred = incomingTs >= existingTs ? session : existing;
    const fallback = preferred === session ? existing : session;

    deduplicated.set(session.sessionId, {
      ...preferred,
      title: preferred.title || fallback.title,
      // A newer native revision may be unknown or shorter after a rollback; older counts cannot fill it.
      messageCount: nativeHistory ? preferred.messageCount : preferred.messageCount === undefined ? fallback.messageCount
        : fallback.messageCount === undefined ? preferred.messageCount : Math.max(preferred.messageCount, fallback.messageCount),
      isFavorited: preferred.isFavorited || fallback.isFavorited,
      favoritedAt: Math.max(preferred.favoritedAt || 0, fallback.favoritedAt || 0) || undefined,
      provider: preferred.provider || fallback.provider,
      model: preferred.model || fallback.model,
      agent: preferred.agent || fallback.agent,
      entrypoint: preferred.entrypoint || fallback.entrypoint,
    });
  }

  return Array.from(deduplicated.values());
};

export type HistoryOrder = 'recent' | 'messages' | 'size';
export type HistoryPeriod = 'today' | 'yesterday' | 'lastWeek' | 'lastMonth' | 'older';
export interface HistoryGroup {
  period: HistoryPeriod;
  sessions: HistorySessionSummary[];
}

function localMidnight(date: Date, daysAgo = 0) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysAgo).getTime();
}

export function groupHistorySessions(sessions: HistorySessionSummary[], now: Date, order: HistoryOrder) {
  // Local calendar days, including 23/25-hour daylight saving transitions.
  const boundaries: [HistoryPeriod, number][] = [
    ['today', localMidnight(now)],
    ['yesterday', localMidnight(now, 1)],
    ['lastWeek', localMidnight(now, 6)],
    ['lastMonth', localMidnight(now, 29)],
    ['older', -Infinity],
  ];
  const groups: HistoryGroup[] = [];
  const sorted = sessions.map(session => ({ session, time: getComparableTimestamp(session.lastTimestamp) }))
    .sort((a, b) => b.time - a.time);
  let index = 0;
  for (const { session, time } of sorted) {
    while (time < boundaries[index][1]) index++;
    const period = boundaries[index][0];
    if (groups.at(-1)?.period !== period) groups.push({ period, sessions: [] });
    groups[groups.length - 1].sessions.push(session);
  }
  if (order !== 'recent') {
    const field = order === 'messages' ? 'messageCount' : 'fileSize';
    for (const group of groups) {
      group.sessions.sort((a, b) => (b[field] ?? -1) - (a[field] ?? -1));
    }
  }
  return groups;
}

export function useHistorySessions(data: HistoryData | null, search: string, favoritesOnly: boolean,
  entrypoint: string, order: HistoryOrder) {
  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    const timer = setTimeout(() => setToday(new Date()), localMidnight(today, -1) - Date.now());
    return () => clearTimeout(timer);
  }, [today]);

  const all = useMemo(() => deduplicateHistorySessions(data?.sessions ?? [], data?.source === 'native'),
    [data?.sessions, data?.source]);
  const entrypoints = useMemo(() => Array.from(new Set(all.map(s => s.entrypoint).filter((e): e is string => !!e))), [all]);
  const sessions = useMemo(() => {
    const query = search.trim().toLowerCase();
    return all.filter(s => (!favoritesOnly || s.isFavorited)
      && (!entrypoint || s.entrypoint === entrypoint)
      && (!query || s.title?.toLowerCase().includes(query) || s.sessionId.toLowerCase().includes(query)));
  }, [all, favoritesOnly, entrypoint, search]);
  const total = useMemo(() => sessions.length === data?.sessions?.length && data.total !== undefined
    ? data.total : sumKnownHistoryMessages(sessions), [data, sessions]);
  const groups = useMemo(() => groupHistorySessions(sessions, today, order), [sessions, today, order]);
  return { groups, entrypoints, count: sessions.length, total };
}
