import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { DialogContext } from '../contexts/DialogContext';

type Kind = 'permission' | 'question' | 'plan';
interface Receipt { id: string; kind: Kind; label: string; detail?: string }
interface SheetControl {
  collapsed: boolean;
  setCollapsed: Dispatch<SetStateAction<boolean>>;
}
interface Journal {
  control?: SheetControl;
  register?: (control?: SheetControl) => void;
  active?: Pick<Receipt, 'id' | 'kind'>;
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
    const entries: Array<Pick<Receipt, 'id' | 'kind'>> = [];
    if (permission) entries.push({ kind: 'permission', id: 'permission:' + (permission.dialogToken ?? permission.channelId) });
    if (plan) entries.push({ kind: 'plan', id: 'plan:' + (plan.dialogToken ?? plan.requestId) });
    if (question) entries.push({ kind: 'question', id: 'question:' + (question.dialogToken ?? question.requestId) });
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

// Anchor UI-only decisions to the message present at request time. Do not
// write them into provider messages, history, export or model context.
export function useRequestRecords(session: string, anchor?: string) {
  const { active, last } = useRequestJournal();
  const [state, setState] = useState(() => ({
    session, active, anchor, last, detached: false, records: new Map<string, Receipt[]>(),
  }));
  if (session !== state.session || active !== state.active || last !== state.last || (!state.anchor && anchor)) {
    const records = session === state.session ? new Map(state.records) : new Map<string, Receipt[]>();
    if (!state.detached && session === state.session && last && last !== state.last && state.active?.id === last.id && state.anchor) {
      records.set(state.anchor, [...(records.get(state.anchor) ?? []), last]);
    }
    if (active) {
      // A rejected transport can reopen the exact same native request.
      for (const [key, entries] of records) {
        if (entries.some(entry => entry.id === active.id)) records.set(key, entries.filter(entry => entry.id !== active.id));
      }
    }
    const detached = Boolean(active && active === state.active && (session !== state.session || state.detached));
    setState({ session, active, anchor, last, records, detached });
  }
  return { records: state.records, pendingAt: active && !state.detached ? state.anchor : undefined };
}

const symbols = { permission: 'shield', plan: 'checklist', question: 'comment' };
export function RequestRecords({ records, pending }: { records?: Receipt[]; pending: boolean }) {
  const { t } = useTranslation();
  const { active, queued, control } = useRequestJournal();
  return <div className="request-records inline-activity">
    {records?.map(({ id, kind, label, detail }) => <details key={id} className="request-record">
      <summary className="activity-summary">
        <span className={`codicon codicon-${symbols[kind]}`} />
        <span className="activity-label">{label}</span>
        <span className="codicon codicon-chevron-right" />
      </summary>
      <div className="activity-list">{detail || label}</div>
    </details>)}
    {pending && active && control && <button className="activity-summary request-pending" type="button"
      aria-expanded={!control.collapsed} onClick={() => control.setCollapsed(value => !value)}>
      <span className={`codicon codicon-${symbols[active.kind]}`} />
      {t('permission.waiting.' + active.kind)}
      {queued > 0 && <small>{t('permission.waiting.queued', { count: queued })}</small>}
      <span className={`codicon codicon-chevron-${control.collapsed ? 'up' : 'down'}`} />
    </button>}
  </div>;
}
