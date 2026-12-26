import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { DialogContext } from '../contexts/DialogContext';
import type { ClaudeMessage } from '../types';
import type { AssistantLayout } from './MessageItem/activityTimeline';
import { buildPermissionGroupBreakdown } from './permissionReceipt';

export type Kind = 'permission' | 'question' | 'plan';
export interface ReceiptMeta {
  tool?: string;
  target?: string;
}
export interface Receipt extends ReceiptMeta {
  id: string;
  kind: Kind;
  label: string;
  detail?: string;
}

/**
 * Consecutive permission receipts at or above this threshold collapse into a
 * single expandable summary row so long approval chains do not flood the chat.
 * Runs of 1–2 receipts stay ungrouped so distinct outcomes (e.g. a timeout
 * followed by a retry) remain directly visible.
 */
export const PERMISSION_GROUP_THRESHOLD = 3;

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
  record: (label: string, detail?: string, meta?: ReceiptMeta) => void;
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
    record(label: string, detail?: string, meta?: ReceiptMeta) {
      if (active) setLast({ ...active, label, detail, ...meta });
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

/**
 * Render-time projection: when `activityTimeline` merges tool-only assistant
 * messages into an earlier group so intermediate `MessageItem` rows render
 * nothing, receipts anchored to those elided rows would otherwise stack as
 * separate `<RequestRecords>` blocks with nothing between them. Project them
 * onto the preceding visible message slot (never mutating `records` and never
 * crossing user messages or visible assistant replies) so consecutive
 * permission receipts collapse together into one summary row.
 */
export function projectRequestRecords(
  visibleMessages: readonly ClaudeMessage[],
  offset: number,
  messageKeys: readonly string[],
  layouts: Map<number, AssistantLayout>,
  records: Map<string, Receipt[]>,
  pendingAt?: string,
): { records: Map<string, Receipt[]>; pendingAt?: string } {
  if (records.size === 0 && !pendingAt) {
    return { records, pendingAt };
  }
  const projected = new Map<string, Receipt[]>();
  let projectedPendingAt = pendingAt;
  let lastVisibleKey: string | undefined;

  for (let visibleIndex = 0; visibleIndex < visibleMessages.length; visibleIndex++) {
    const messageIndex = offset + visibleIndex;
    const message = visibleMessages[visibleIndex];
    const messageKey = messageKeys[messageIndex];
    const layout = layouts.get(messageIndex);
    // Must mirror the exact elision guard in MessageItem.tsx.
    const isElidedAssistant =
      message.type === 'assistant'
      && Boolean(layout)
      && layout!.blocks.length > 0
      && layout!.groups.length === 0
      && typeof message.durationMs !== 'number';

    if (!isElidedAssistant) {
      lastVisibleKey = messageKey;
    }

    const targetKey = isElidedAssistant && lastVisibleKey ? lastVisibleKey : messageKey;
    const entries = records.get(messageKey);
    if (entries && entries.length > 0) {
      const existing = projected.get(targetKey);
      if (existing) {
        existing.push(...entries);
      } else {
        projected.set(targetKey, [...entries]);
      }
    }
    if (pendingAt === messageKey) {
      projectedPendingAt = targetKey;
    }
  }

  return { records: projected, pendingAt: projectedPendingAt };
}

type RenderSegment =
  | { type: 'single'; receipt: Receipt }
  | { type: 'permission_group'; key: string; receipts: Receipt[] };

function segmentReceipts(records?: Receipt[]): RenderSegment[] {
  if (!records || records.length === 0) return [];
  const segments: RenderSegment[] = [];
  let permissionRun: Receipt[] = [];

  const flushPermissions = () => {
    if (permissionRun.length === 0) return;
    if (permissionRun.length >= PERMISSION_GROUP_THRESHOLD) {
      segments.push({
        type: 'permission_group',
        key: `group:${permissionRun[0].id}`,
        receipts: permissionRun,
      });
    } else {
      for (const receipt of permissionRun) {
        segments.push({ type: 'single', receipt });
      }
    }
    permissionRun = [];
  };

  for (const receipt of records) {
    if (receipt.kind === 'permission') {
      permissionRun.push(receipt);
    } else {
      flushPermissions();
      segments.push({ type: 'single', receipt });
    }
  }
  flushPermissions();
  return segments;
}

const symbols = { permission: 'shield', plan: 'checklist', question: 'comment' };
export function RequestRecords({ records, pending }: { records?: Receipt[]; pending: boolean }) {
  const { t } = useTranslation();
  const { active, queued, control } = useRequestJournal();
  const segments = useMemo(() => segmentReceipts(records), [records]);

  return <div className="request-records inline-activity">
    {segments.map((segment) => {
      if (segment.type === 'single') {
        const { id, kind, label, detail } = segment.receipt;
        return <details key={id} className="request-record">
          <summary className="activity-summary">
            <span className={`codicon codicon-${symbols[kind]}`} />
            <span className="activity-label">{label}</span>
            <span className="codicon codicon-chevron-right" />
          </summary>
          <div className="activity-list">{detail || label}</div>
        </details>;
      }
      const breakdown = buildPermissionGroupBreakdown(segment.receipts);
      const groupTitle = t('permission.receiptGroup', {
        count: segment.receipts.length,
        defaultValue: '{{count}} permission decisions',
      });
      const summaryLabel = breakdown ? `${groupTitle} · ${breakdown}` : groupTitle;
      return <details key={segment.key} className="request-record request-record-group">
        <summary className="activity-summary">
          <span className="codicon codicon-shield" />
          <span className="activity-label">{summaryLabel}</span>
          <span className="codicon codicon-chevron-right" />
        </summary>
        <div className="activity-list request-record-group-list">
          {segment.receipts.map((item) => {
            const secondary = item.target || (item.detail && item.detail !== item.label ? item.detail : '');
            return <div key={item.id} className="request-record-item">
              <span className="request-record-item-label">{item.label}</span>
              {secondary && (
                <span className="request-record-item-target" title={item.detail || secondary}>
                  {secondary}
                </span>
              )}
            </div>;
          })}
        </div>
      </details>;
    })}
    {pending && active && control && <button className="activity-summary request-pending" type="button"
      aria-expanded={!control.collapsed} onClick={() => control.setCollapsed(value => !value)}>
      <span className={`codicon codicon-${symbols[active.kind]}`} />
      {t('permission.waiting.' + active.kind)}
      {queued > 0 && <small>{t('permission.waiting.queued', { count: queued })}</small>}
      <span className={`codicon codicon-chevron-${control.collapsed ? 'up' : 'down'}`} />
    </button>}
  </div>;
}
