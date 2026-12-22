import { createContext, memo, useContext, useLayoutEffect, useMemo, useState, type ReactNode, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { DialogContext } from '../contexts/DialogContext';
import type { QuestionCall } from './MessageItem/activityTimeline';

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
    if (permission) entries.push({ kind: 'permission', id: 'permission:' + (permission.dialogToken ?? permission.channelId) });
    if (plan) entries.push({ kind: 'plan', id: 'plan:' + (plan.dialogToken ?? plan.requestId) });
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
  }), [active, queued, last, control]);
  return <JournalContext.Provider value={journal}>{children}</JournalContext.Provider>;
}

export function questionSlotKey(messageKey: string, blockIndex: number): string {
  return JSON.stringify([messageKey, blockIndex]);
}

interface QuestionSlot {
  turn: string | undefined;
  row: string;
  id: string;
  blockIndex: number;
}
const emptySlots: QuestionSlot[] = [];
const emptyEntries: RecordedRequest[] = [];
const emptyRecords = { records: new Map<string, Receipt[]>(), questionRecords: new Map<string, Receipt>() };

function turnCallKey(turn: string | undefined, id: string): string {
  return JSON.stringify([turn ?? null, id]);
}

function sameQuestionSlots(a: readonly QuestionSlot[], b: readonly QuestionSlot[]): boolean {
  return a.length === b.length && a.every((slot, i) => {
    const other = b[i];
    return slot.turn === other.turn && slot.row === other.row && slot.id === other.id && slot.blockIndex === other.blockIndex;
  });
}

function computeQuestionSlots(
  keys: readonly string[], turns: readonly number[], questions: readonly QuestionCall[],
): QuestionSlot[] {
  let turn = -1;
  return questions.map(({ id, row, blockIndex }) => {
    while (turn + 1 < turns.length && turns[turn + 1] <= row) turn++;
    return { turn: turn >= 0 ? keys[turns[turn]] : undefined, row: keys[row], id, blockIndex };
  });
}

function buildRecordViews(entries: readonly RecordedRequest[], questionSlots: readonly QuestionSlot[]) {
  if (!entries.length) return emptyRecords;
  const records = new Map<string, Receipt[]>();
  const slots = new Map<string, string[]>();
  const questionRecords = new Map<string, Receipt>();
  // Work backwards so each answer consumes the earliest unmatched call in its turn.
  for (let i = questionSlots.length - 1; i >= 0; i--) {
    const { turn, row, id, blockIndex } = questionSlots[i];
    const key = turnCallKey(turn, id);
    const list = slots.get(key) ?? [];
    list.push(questionSlotKey(row, blockIndex));
    slots.set(key, list);
  }
  for (const entry of entries) {
    const slot = entry.toolUseId && slots.get(turnCallKey(entry.turn, entry.toolUseId))?.pop();
    if (slot) {
      questionRecords.set(slot, entry);
    } else if (entry.anchor) {
      // Show the decision on its original row until the tool snapshot arrives.
      const row = records.get(entry.anchor) ?? [];
      row.push(entry);
      records.set(entry.anchor, row);
    }
  }
  return records.size || questionRecords.size ? { records, questionRecords } : emptyRecords;
}

function tailPosition(keys: readonly string[], turns: readonly number[]) {
  const lastTurn = turns.at(-1);
  return { anchor: keys.at(-1), turn: lastTurn === undefined ? undefined : keys[lastTurn] };
}

function turnKeyAt(keys: readonly string[], turns: readonly number[], row: number): string | undefined {
  let index = turns.length - 1;
  while (index >= 0 && turns[index] > row) index--;
  return index >= 0 ? keys[turns[index]] : undefined;
}

// On recovery a dialog may precede several turns of history. Resolve both
// pending and submitted questions against the same first snapshot.
function restoredPosition(
  keys: readonly string[], turns: readonly number[], questions: readonly QuestionCall[], toolUseId?: string,
) {
  if (toolUseId) {
    for (let i = questions.length - 1; i >= 0; i--) {
      const { id, row } = questions[i];
      if (id !== toolUseId) continue;
      return { anchor: keys[row], turn: turnKeyAt(keys, turns, row) };
    }
  }
  return tailPosition(keys, turns);
}

// Anchor UI-only decisions to the message present at request time. Do not
// write them into provider messages, history, export or model context.
export function useRequestRecords(
  session: string, keys: readonly string[], turns: readonly number[], questions: readonly QuestionCall[],
) {
  const { active, last } = useRequestJournal();
  const [state, setState] = useState(() => ({
    session, active, ...restoredPosition(keys, turns, questions, active?.toolUseId), last, detached: false,
    records: emptyEntries, slots: emptySlots,
  }));
  const view = useMemo(() => buildRecordViews(state.records, state.slots), [state.records, state.slots]);
  const tail = tailPosition(keys, turns);
  const restored = Boolean(!state.anchor && tail.anchor && session === state.session);
  const eventChanged = session !== state.session || active !== state.active || last !== state.last || restored;
  let nextRecords = session === state.session ? state.records : emptyEntries;
  if (eventChanged) {
    if (!state.detached && session === state.session && last && last !== state.last && state.active?.id === last.id
        && (state.anchor || last.toolUseId)) {
      nextRecords = [...nextRecords, { ...last, anchor: state.anchor, turn: state.turn }];
    }
    if (restored) {
      nextRecords = nextRecords.map(entry => entry.anchor
        ? entry : { ...entry, ...restoredPosition(keys, turns, questions, entry.toolUseId) });
    }
    // A rejected transport can reopen the exact same native request.
    if (active && nextRecords.some(entry => entry.id === active.id)) {
      nextRecords = nextRecords.filter(entry => entry.id !== active.id);
    }
  }
  // Text deltas rebuild the timeline array; retain equal slots inside state so context stays stable without an extra render.
  const nextSlots = questions.length && nextRecords.some(entry => entry.toolUseId)
    ? computeQuestionSlots(keys, turns, questions)
    : emptySlots;
  const slotsChanged = !sameQuestionSlots(state.slots, nextSlots);
  if (eventChanged || slotsChanged) {
    const detached = eventChanged
      ? Boolean(active && active === state.active && (session !== state.session || state.detached))
      : state.detached;
    const switchedWithDialog = session !== state.session && Boolean(active && active !== state.active);
    const position = eventChanged
      ? (restored || switchedWithDialog ? restoredPosition(keys, turns, questions, active?.toolUseId) : tail)
      : { anchor: state.anchor, turn: state.turn };
    setState({
      session, active, ...position, last, detached, records: nextRecords,
      slots: slotsChanged ? nextSlots : state.slots,
    });
  }
  return { ...view, pendingAt: active && !state.detached ? state.anchor : undefined };
}

export const QuestionRecordsContext = createContext<ReadonlyMap<string, Receipt>>(emptyRecords.questionRecords);

export const QuestionRecords = memo(function QuestionRecords({ slotKey }: { slotKey: string }) {
  const entry = useContext(QuestionRecordsContext).get(slotKey);
  return entry ? <div className="request-records inline-activity"><RequestRecord entry={entry} /></div> : null;
});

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

export function RequestRecords({ records, pending }: { records?: Receipt[]; pending: boolean }) {
  const { t } = useTranslation();
  const { active, queued, control } = useRequestJournal();
  return <div className="request-records inline-activity">
    {records?.map(entry => <RequestRecord key={entry.id} entry={entry} />)}
    {pending && active && control && <button className="activity-summary request-pending" type="button"
      aria-expanded={!control.collapsed} onClick={() => control.setCollapsed(value => !value)}>
      <span className={`codicon codicon-${symbols[active.kind]}`} />
      {t('permission.waiting.' + active.kind)}
      {queued > 0 && <small>{t('permission.waiting.queued', { count: queued })}</small>}
      <span className={`codicon codicon-chevron-${control.collapsed ? 'up' : 'down'}`} />
    </button>}
  </div>;
}
