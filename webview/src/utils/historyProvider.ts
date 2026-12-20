import type { HistoryData } from '../types';
import { sumKnownHistoryMessages } from './historyMessageCount';

/** Scope before resolving IDs. An old list can still be cached while a new CLI loads. */
export function historyForProvider(data: HistoryData | null, provider: string): HistoryData | null {
  if (!data || (data.provider && data.provider !== provider)
      || (data.source === 'native' && provider !== 'codex')) return null;
  if (!data.sessions) return data;

  // Legacy readers may identify the CLI only on the envelope. In a mixed,
  // unlabeled response, never assign an ambiguous row to the active CLI.
  const mixed = !data.provider && data.source !== 'native'
    && data.sessions.some(row => row?.provider && row.provider !== provider);
  const sessions = data.sessions.filter(row =>
    row?.sessionId && (row.provider ? row.provider === provider : !mixed));
  if (sessions.length === data.sessions.length && sessions.every(row => row.provider)) return data;
  return {
    ...data,
    sessions: sessions.map(row => row.provider ? row : { ...row, provider }),
    total: sessions.length === data.sessions.length ? data.total : sumKnownHistoryMessages(sessions),
  };
}
