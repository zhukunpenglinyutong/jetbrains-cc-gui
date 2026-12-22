import { createContext, memo, useContext, useLayoutEffect, useMemo, useState, type ReactNode, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { DialogContext } from '../contexts/DialogContext';
import { deepEqual } from '../utils/deepEqual';
import type { ToolCall } from './MessageItem/activityTimeline';

type Kind = 'permission' | 'question' | 'plan';
interface RequestIdentity { id: string; kind: Kind; toolUseId?: string }
interface Receipt extends RequestIdentity { label: string; detail?: string }
interface RecordedRequest extends Receipt { anchor?: string; turn?: string }
interface SheetControl {
  collapsed: boolean;
  setCollapsed: Dispatch<SetStateAction<boolean>>;
}
interface Journal {
  control?: SheetControl;
  register?: (control?: SheetControl) => void;
  active?: RequestIdentity;
  /** Requests of other kinds waiting behind the active one; their deadlines keep running. */
  queued: number;
  last?: Receipt;
  record: (label: string, detail?: string) => void;
}
const JournalContext = createContext<Journal>({ queued: 0, record: () => {} });
export const useRequestJournal = () => useContext(JournalContext);

// The pending row can only toggle the sheet. Decisions stay in the sheet.
export function useSheetControl(open: boolean, collapsed: boolean, setCollapsed: SheetControl['setCollapsed']) {
  const { register } = useRequestJournal();
  useLayoutEffect(() => {
    if (!open || !register) return;
    register({ collapsed, setCollapsed });
    return () => register(undefined);
  }, [open, collapsed, setCollapsed, register]);
}

// Each native queue owns its own deadlines, cancellation and retries. Select one
// head here so two mounted key listeners can never answer the same keystroke.
export function RequestJournalProvider({ children }: { children: ReactNode }) {
  const dialogs = useContext(DialogContext);
  const permission = dialogs?.currentPermissionRequest;
  const question = dialogs?.currentAskUserQuestionRequest;
  const plan = dialogs?.currentPlanApprovalRequest;
  const waiting = useMemo(() => {
    const entries: RequestIdentity[] = [];
    if (permission) entries.push({
      kind: 'permission', id: 'permission:' + (permission.dialogToken ?? permission.channelId), toolUseId: permission.toolUseId,
    });
    if (plan) entries.push({ kind: 'plan', id: 'plan:' + (plan.dialogToken ?? plan.requestId), toolUseId: plan.toolUseId });
    if (question) entries.push({
      kind: 'question', id: 'question:' + (question.dialogToken ?? question.requestId), toolUseId: question.toolUseId,
    });
    return entries;
  }, [permission, plan, question]);
  const [queue, setQueue] = useState(waiting);
  const ordered = queue.filter(item => waiting.some(w => w.id === item.id));
  ordered.push(...waiting.filter(item => !ordered.some(w => w.id === item.id)));
  if (queue.length !== ordered.length || ordered.some((item, i) => queue[i] !== item)) setQueue(ordered);
  const active = ordered.find(item => item.kind !== 'question' || question?.isBlocking !== false) ?? ordered[0];
  const [control, register] = useState<SheetControl>();
  const [last, setLast] = useState<Receipt>();
  const queued = ordered.length - (active ? 1 : 0);
  const journal = useMemo(() => ({
    active, queued, last, control, register,
    record(label: string, detail?: string) {
      if (active) setLast({ ...active, label, detail });
    },
  }), [active, queued, last, control, register]);
  return <JournalContext.Provider value={journal}>{children}</JournalContext.Provider>;
}

interface CallSlot {
  turn?: string;
  id: string;
  row: string;
  blockIndex: number;
}

export interface RequestSlot {
  records: Receipt[];
  pending: boolean;
}

export const FALLBACK_SLOT = 'fallback';
export type RowRequests = Map<number | typeof FALLBACK_SLOT, RequestSlot>;
const emptySlots: CallSlot[] = [];
const emptyEntries: RecordedRequest[] = [];
const emptyRows = new Map<string, RowRequests>();

function callKey(turn: string | undefined, id: string) {
  return JSON.stringify([turn ?? null, id]);
}

function buildRecordViews(
  entries: readonly RecordedRequest[], callSlots: readonly CallSlot[],
  active?: RequestIdentity, anchor?: string, turn?: string,
) {
  if (!entries.length && !active) return emptyRows;
  const rows = new Map<string, RowRequests>();
  const slots = new Map<string, CallSlot[]>();
  // Match repeated IDs in display order, with the open dialog after past decisions.
  for (let i = callSlots.length - 1; i >= 0; i--) {
    const slot = callSlots[i];
    const key = callKey(slot.turn, slot.id);
    const list = slots.get(key) ?? [];
    list.push(slot);
    slots.set(key, list);
  }
  function locate(request: RequestIdentity, rowAnchor?: string, rowTurn?: string) {
    const call = request.toolUseId ? slots.get(callKey(rowTurn, request.toolUseId))?.pop() : undefined;
    const row = call?.row ?? rowAnchor;
    if (!row) return;
    const groups: RowRequests = rows.get(row) ?? new Map();
    rows.set(row, groups);
    const index = call?.blockIndex ?? FALLBACK_SLOT;
    const slot = groups.get(index) ?? { records: [], pending: false };
    groups.set(index, slot);
    return slot;
  }
  for (const entry of entries) locate(entry, entry.anchor, entry.turn)?.records.push(entry);
  if (active) {
    const open = locate(active, anchor, turn);
    if (open) open.pending = true;
  }
  return rows.size ? rows : emptyRows;
}

function turnKeyAt(keys: readonly string[], turns: readonly number[], row: number): string | undefined {
  let index = turns.length - 1;
  while (index >= 0 && turns[index] > row) index--;
  return index >= 0 ? keys[turns[index]] : undefined;
}

function tailPosition(keys: readonly string[], turns: readonly number[]) {
  return { anchor: keys.at(-1), turn: turnKeyAt(keys, turns, keys.length - 1) };
}

// On recovery a dialog may precede several turns of history. Resolve both
// pending and submitted requests against the same first snapshot. Live dialogs
// pass minRow so a reused ID in the current turn never matches an earlier turn.
function restoredPosition(
  keys: readonly string[], turns: readonly number[], calls: readonly ToolCall[], toolUseId?: string,
  minRow = 0,
) {
  if (toolUseId) {
    for (let i = calls.length - 1; i >= 0; i--) {
      const { id, row } = calls[i];
      if (row < minRow) break;
      if (id !== toolUseId) continue;
      return { anchor: keys[row], turn: turnKeyAt(keys, turns, row) };
    }
  }
  return tailPosition(keys, turns);
}

// Anchor UI-only decisions to the message present at request time. Do not
// write them into provider messages, history, export or model context.
export function useRequestRecords(
  session: string, keys: readonly string[], turns: readonly number[], calls: readonly ToolCall[],
) {
  const { active, last } = useRequestJournal();
  const [state, setState] = useState(() => ({
    session, active, ...restoredPosition(keys, turns, calls, active?.toolUseId), last, detached: false,
    records: emptyEntries, slots: emptySlots,
  }));
  const restored = Boolean(!state.anchor && keys.at(-1) && session === state.session);
  const eventChanged = session !== state.session || active !== state.active || last !== state.last || restored;
  let nextRecords = session === state.session ? state.records : emptyEntries;
  if (eventChanged) {
    if (!state.detached && session === state.session && last && last !== state.last && state.active?.id === last.id
        && (state.anchor || last.toolUseId)) {
      nextRecords = [...nextRecords, { ...last, anchor: state.anchor, turn: state.turn }];
    }
    if (restored) {
      nextRecords = nextRecords.map(entry => entry.anchor
        ? entry : { ...entry, ...restoredPosition(keys, turns, calls, entry.toolUseId) });
    }
    // A rejected transport can reopen the exact same native request.
    if (active && nextRecords.some(entry => entry.id === active.id)) {
      nextRecords = nextRecords.filter(entry => entry.id !== active.id);
    }
  }
  // Text deltas rebuild the timeline. Keep row props stable when the tracked calls haven't moved.
  const trackedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of nextRecords) {
      if (entry.toolUseId) ids.add(entry.toolUseId);
    }
    if (active?.toolUseId) ids.add(active.toolUseId);
    return ids;
  }, [nextRecords, active]);
  const nextSlots = useMemo(() => {
    if (!trackedIds.size) return emptySlots;
    const slots: CallSlot[] = [];
    for (const { id, row, blockIndex } of calls) {
      if (trackedIds.has(id)) slots.push({ id, row: keys[row], blockIndex, turn: turnKeyAt(keys, turns, row) });
    }
    return slots.length ? slots : emptySlots;
  }, [trackedIds, keys, turns, calls]);
  const slotsChanged = !deepEqual(state.slots, nextSlots);
  if (eventChanged || slotsChanged) {
    const detached = eventChanged
      ? Boolean(active && active === state.active && (session !== state.session || state.detached))
      : state.detached;
    const newDialog = Boolean(active && active !== state.active);
    const position = !eventChanged
      ? { anchor: state.anchor, turn: state.turn }
      : restored || newDialog
        ? restoredPosition(keys, turns, calls, active?.toolUseId,
          restored || session !== state.session ? 0 : (turns.at(-1) ?? 0))
        : tailPosition(keys, turns);
    setState({
      session, active, ...position, last, detached, records: nextRecords,
      slots: slotsChanged ? nextSlots : state.slots,
    });
  }
  return useMemo(() => {
    const { records, slots, active: current, detached, anchor, turn } = state;
    return buildRecordViews(records, slots, current && !detached ? current : undefined, anchor, turn);
  }, [state]);
}

const symbols = { permission: 'shield', plan: 'checklist', question: 'comment' };
const RequestRecord = memo(function RequestRecord({ entry }: { entry: Receipt }) {
  const { kind, label, detail } = entry;
  return <details className="request-record">
    <summary className="activity-summary">
      <span className={`codicon codicon-${symbols[kind]}`} />
      <span className="activity-label">{label}</span>
      <span className="codicon codicon-chevron-right" />
    </summary>
    <div className="activity-list">{detail || label}</div>
  </details>;
});

const RequestPendingButton = memo(function RequestPendingButton() {
  const { t } = useTranslation();
  const { active, queued, control } = useRequestJournal();
  if (!active || !control) return null;
  return <button className="activity-summary request-pending" type="button"
    aria-expanded={!control.collapsed} onClick={() => control.setCollapsed(value => !value)}>
    <span className={`codicon codicon-${symbols[active.kind]}`} />
    {t('permission.waiting.' + active.kind)}
    {queued > 0 && <small>{t('permission.waiting.queued', { count: queued })}</small>}
    <span className={`codicon codicon-chevron-${control.collapsed ? 'up' : 'down'}`} />
  </button>;
});

export const RequestRecords = memo(function RequestRecords({ records, pending }: RequestSlot) {
  return <div className="request-records inline-activity">
    {records.map(entry => <RequestRecord key={entry.id} entry={entry} />)}
    {pending ? <RequestPendingButton /> : null}
  </div>;
});
