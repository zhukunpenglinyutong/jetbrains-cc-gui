import { useMemo, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import type { HistorySessionSummary } from '../../types';
import type { HistoryGroup, HistoryPeriod } from './useHistorySessions';
import VirtualList from './VirtualList';
import { HistoryEmptyState } from './HistoryStatusView';

interface HistorySessionListProps {
  groups: HistoryGroup[];
  collapsed: ReadonlySet<HistoryPeriod>;
  onToggleGroup: (period: HistoryPeriod) => void;
  renderItem: (session: HistorySessionSummary) => ReactNode;
  hasFilters: boolean;
  onNearEnd?: () => void;
  autoFill: boolean;
  t: TFunction;
}

type Row = HistoryGroup | HistorySessionSummary;
const height = (row: Row) => 'period' in row ? 37 : 65;
const rowKey = (row: Row) => 'period' in row ? 'period:' + row.period : 'session:' + row.sessionId;

export function HistorySessionList({
  groups, collapsed, onToggleGroup, renderItem, hasFilters, onNearEnd, autoFill, t,
}: HistorySessionListProps) {
  const rows = useMemo(() => groups.flatMap<Row>(group =>
    collapsed.has(group.period) ? [group] : [group, ...group.sessions]), [groups, collapsed]);

  if (!rows.length && !autoFill) return <HistoryEmptyState hasSearchQuery={hasFilters} t={t} />;
  return (
    <VirtualList
      items={rows}
      itemHeight={height}
      getItemKey={rowKey}
      onNearEnd={onNearEnd}
      autoFill={autoFill}
      renderItem={row => {
        if (!('period' in row)) return renderItem(row);
        const closed = collapsed.has(row.period);
        return (
          <button
            type="button"
            className="history-group"
            aria-expanded={!closed}
            onClick={() => onToggleGroup(row.period)}
          >
            <span className={`codicon codicon-chevron-${closed ? 'right' : 'down'}`} />
            {t(`history.${row.period}`)}
            <span className="history-group-count">{row.sessions.length}</span>
          </button>
        );
      }}
    />
  );
}
