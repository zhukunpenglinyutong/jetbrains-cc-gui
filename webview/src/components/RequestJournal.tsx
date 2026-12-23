import { createContext, memo, useContext, useLayoutEffect, useMemo, useState, type ReactNode, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { DialogContext } from '../contexts/DialogContext';
import { deepEqual } from '../utils/deepEqual';
import type { AssistantLayout } from './MessageItem/activityTimeline';
import { groupSlotIndex, groupToolBlocks } from './MessageItem/groupBlocks';

type Kind = 'permission' | 'question' | 'plan';
interface RequestIdentity { id: string; kind: Kind; toolName: string; toolUseId?: string }
interface Receipt extends RequestIdentity { label: string; detail?: string }
interface Position { anchor?: string; turn?: string }
type RecordedRequest = Receipt & Position;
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
      kind: 'permission', id: 'permission:' + (permission.dialogToken ?? permission.channelId),
      toolName: permission.toolName, toolUseId: permission.toolUseId,
    });
    if (plan) entries.push({
      kind: 'plan', id: 'plan:' + (plan.dialogToken ?? plan.requestId),
      toolName: plan.toolName, toolUseId: plan.toolUseId,
    });
    if (question) entries.push({
      kind: 'question', id: 'question:' + (question.dialogToken ?? question.requestId),
      toolName: question.toolName, toolUseId: question.toolUseId,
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
  toolUseId: string;
  toolName: string;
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

function callKey(turn: string | undefined, { toolName, toolUseId }: Pick<RequestIdentity, 'toolName' | 'toolUseId'>) {
  return JSON.stringify([turn, toolName, toolUseId]);
}

// Read the final groups so calls spanning multiple rows use their visible owner.
function collectSlots(
  layouts: ReadonlyMap<number, AssistantLayout>, keys: readonly string[], turns: readonly number[],
  tracked: ReadonlySet<string>,
): CallSlot[] {
  if (!tracked.size) return emptySlots;
  const slots: CallSlot[] = [];
  let turn = -1;
  for (const [row, { groups }] of layouts) {
    while (turn + 1 < turns.length && turns[turn + 1] <= row) turn++;
    const rowKey = keys[row];
    const rowTurn = turn < 0 ? undefined : keys[turns[turn]];
    for (const group of groups) {
      for (const block of groupToolBlocks(group)) {
        if (!block.id || !tracked.has(block.id) || !block.name) continue;
        slots.push({
          toolUseId: block.id, toolName: block.name, row: rowKey, turn: rowTurn,
          blockIndex: groupSlotIndex(group),
        });
      }
    }
  }
  return slots;
}

function buildRecordViews(
  entries: readonly RecordedRequest[], callSlots: readonly CallSlot[], keys: readonly string[],
  position: Position, active?: RequestIdentity,
) {
  if (!entries.length && !active) return emptyRows;
  const rows = new Map<string, RowRequests>();
  const slots = new Map<string, CallSlot[]>();
  // Match repeated IDs in display order, with the open dialog after past decisions.
  for (let i = callSlots.length - 1; i >= 0; i--) {
    const slot = callSlots[i];
    const key = callKey(slot.turn, slot);
    const list = slots.get(key) ?? [];
    list.push(slot);
    slots.set(key, list);
  }
  function locate(request: RequestIdentity, { anchor, turn }: Position) {
    const call = request.toolUseId ? slots.get(callKey(turn, request))?.pop() : undefined;
    // A streaming placeholder can disappear before its tool arrives.
    if (!call && anchor && turn && anchor !== turn && !keys.includes(anchor)) anchor = turn;
    const row = call?.row ?? anchor;
    if (!row) return;
    const groups: RowRequests = rows.get(row) ?? new Map();
    rows.set(row, groups);
    const index = call?.blockIndex ?? FALLBACK_SLOT;
    const slot = groups.get(index) ?? { records: [], pending: false };
    groups.set(index, slot);
    return slot;
  }
  for (const entry of entries) locate(entry, entry)?.records.push(entry);
  if (active) {
    const open = locate(active, position);
    if (open) open.pending = true;
  }
  return rows.size ? rows : emptyRows;
}

function tailPosition(keys: readonly string[], turns: readonly number[]): Position {
  const lastTurn = turns.at(-1);
  return { anchor: keys.at(-1), turn: lastTurn === undefined ? undefined : keys[lastTurn] };
}

// Only recovery may look beyond the current turn. A live request keeps its
// original fallback row even if a previous call reused the same ID.
function restoredPosition(slots: readonly CallSlot[], request: RequestIdentity, tail: Position): Position {
  for (let i = slots.length - 1; i >= 0; i--) {
    const slot = slots[i];
    if (slot.toolUseId === request.toolUseId && slot.toolName === request.toolName) {
      return { anchor: slot.row, turn: slot.turn };
    }
  }
  return tail;
}

// Anchor UI-only decisions to the message present at request time. Do not
// write them into provider messages, history, export or model context.
export function useRequestRecords(
  session: string, keys: readonly string[], turns: readonly number[], layouts: ReadonlyMap<number, AssistantLayout>,
) {
  const { active, last } = useRequestJournal();
  const [state, setState] = useState(() => {
    const tail = tailPosition(keys, turns);
    const tracked = new Set(active?.toolUseId ? [active.toolUseId] : []);
    const slots = collectSlots(layouts, keys, turns, tracked);
    return {
      session, active, last, detached: false, records: emptyEntries, slots,
      position: active ? restoredPosition(slots, active, tail) : tail,
    };
  });
  const restored = Boolean(!state.position.anchor && keys.length && session === state.session);
  const eventChanged = session !== state.session || active !== state.active || last !== state.last || restored;
  let nextRecords = session === state.session ? state.records : emptyEntries;
  if (eventChanged) {
    if (!state.detached && session === state.session && last && last !== state.last && state.active?.id === last.id
        && (state.position.anchor || last.toolUseId)) {
      nextRecords = [...nextRecords, { ...last, ...state.position }];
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
  const slots = useMemo(() => collectSlots(layouts, keys, turns, trackedIds), [layouts, keys, turns, trackedIds]);
  if (eventChanged || !deepEqual(state.slots, slots)) {
    const detached = Boolean(active && active === state.active && (session !== state.session || state.detached));
    const tail = tailPosition(keys, turns);
    if (restored && nextRecords.length) {
      nextRecords = nextRecords.map(entry => entry.anchor
        ? entry : { ...entry, ...restoredPosition(slots, entry, tail) });
    }
    let position = state.position;
    if (restored || session !== state.session) {
      position = active ? restoredPosition(slots, active, tail) : tail;
    } else if (active !== state.active) {
      position = tail;
    }
    setState({ session, active, position, last, detached, records: nextRecords, slots });
  }
  return useMemo(() => buildRecordViews(state.records, state.slots, keys, state.position,
    state.detached ? undefined : state.active), [state, keys]);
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
