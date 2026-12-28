import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { DialogContext } from '../contexts/DialogContext';
import type { MessageKeySnapshot } from '../utils/messageUtils';
import { getTranscriptIdentity, subscribeTranscript } from '../utils/sessionTransitionState';
import { deepEqual } from '../utils/deepEqual';
import { FILE_MODIFY_TOOL_NAMES, normalizeToolName } from '../utils/toolConstants';
import type { AssistantLayout } from './MessageItem/activityTimeline';
import { activityKind, groupSlotIndex, groupToolBlocks } from './MessageItem/groupBlocks';
import { buildPermissionGroupBreakdown, extractSafeExecutable } from './permissionReceipt';

export type Kind = 'permission' | 'question' | 'plan';
interface RequestIdentity { id: string; kind: Kind; toolName: string; toolUseId?: string }
export interface ReceiptMeta {
  tool?: string;
  target?: string;
  detailItems?: string[];
}
export interface Receipt extends RequestIdentity, ReceiptMeta {
  label: string;
  detail?: string;
  callHint?: string;
}
interface Position { anchor?: string; turn?: string; matched?: boolean }
type RecordedRequest = Receipt & Position;
interface AbsorbedRowOwner {
  sourceRow: string;
  ownerRow: string;
  blockIndex: number;
}
interface RecordState {
  session: string;
  active?: RequestIdentity;
  last?: Receipt;
  detached: boolean;
  records: RecordedRequest[];
  slots: CallSlot[];
  absorbedOwners: AbsorbedRowOwner[];
  position: Position;
}

/**
 * Consecutive permission receipts at or above this threshold collapse into a
 * single expandable summary row within their resolved `RequestSlot`. Runs of
 * 1–2 receipts stay ungrouped so distinct outcomes (e.g. a timeout followed by
 * an approval) remain directly visible.
 */
export const PERMISSION_GROUP_THRESHOLD = 3;

// Settings unmounts the message list. Keep its committed snapshot only for
// the lifetime of this transcript, never in persistent history.
interface JournalCache {
  keys: { current: MessageKeySnapshot | undefined };
  state?: RecordState;
}
const JournalCacheContext = createContext<JournalCache | null>(null);
export function useJournalKeys() {
  const local = useRef<MessageKeySnapshot | undefined>(undefined);
  return useContext(JournalCacheContext)?.keys ?? local;
}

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
export function RequestJournalProvider({ children, provider }: { children: ReactNode; provider?: string }) {
  const identity = useSyncExternalStore(subscribeTranscript, getTranscriptIdentity);
  const cache = useMemo<JournalCache>(() => ({ keys: { current: undefined } }), [identity, provider]);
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
    record(label: string, detail?: string, meta?: ReceiptMeta) {
      if (active) setLast({ ...active, label, detail, ...meta });
    },
  }), [active, queued, last, control, register]);
  return <JournalCacheContext.Provider value={cache}>
    <JournalContext.Provider value={journal}>{children}</JournalContext.Provider>
  </JournalCacheContext.Provider>;
}

interface CallSlot {
  turn?: string;
  toolUseId: string;
  toolName: string;
  row: string;
  blockIndex: number;
  callHint?: string;
}

export interface RequestSlot {
  records: Receipt[];
  pending: boolean;
}

export const FALLBACK_SLOT = 'fallback';
export type RowRequests = Map<number | typeof FALLBACK_SLOT, RequestSlot>;
const emptySlots: CallSlot[] = [];
const emptyAbsorbedOwners: AbsorbedRowOwner[] = [];
const emptyEntries: RecordedRequest[] = [];
const emptyRows = new Map<string, RowRequests>();

function matchesCallTool(requestToolName: string, blockToolName: string): boolean {
  if (requestToolName === blockToolName) return true;
  const normalizedBlock = normalizeToolName(blockToolName);
  if (requestToolName === 'item/commandExecution/requestApproval') {
    return activityKind(normalizedBlock) === 'command' || normalizedBlock === 'exec';
  }
  if (requestToolName === 'item/fileChange/requestApproval') {
    return FILE_MODIFY_TOOL_NAMES.has(normalizedBlock);
  }
  if (requestToolName.includes('requestUserInput')) {
    return normalizedBlock === 'codex_user_input' || normalizedBlock === 'request_user_input';
  }
  return false;
}

function callIdKey(turn: string | undefined, toolUseId: string) {
  return JSON.stringify([turn, toolUseId]);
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
      const blocks = groupToolBlocks(group);
      for (const [index, block] of blocks.entries()) {
        if (!block.id || !tracked.has(block.id) || !block.name) continue;
        // The ordinal disambiguates even identical commands. Do not copy
        // arguments, paths or environment assignments into the receipt.
        const executable = extractSafeExecutable(block.input?.command);
        const callHint = blocks.length > 1 ? '#' + (index + 1) + (executable ? ' · ' + executable : '') : undefined;
        slots.push({
          callHint,
          toolUseId: block.id, toolName: block.name, row: rowKey, turn: rowTurn,
          blockIndex: groupSlotIndex(group),
        });
      }
    }
  }
  return slots;
}

// Track only rows explicitly absorbed into a same-turn activityTimeline group via `sourceIndexes`.
// A hidden row that starts a new turn (e.g. a new codexTurnId beginning with `write_stdin`
// and no intervening visible user row) is never listed in an earlier turn's `sourceIndexes`,
// so its pending and completed requests remain in their own turn.
function collectAbsorbedOwners(
  layouts: ReadonlyMap<number, AssistantLayout>,
  keys: readonly string[],
): AbsorbedRowOwner[] {
  const owners: AbsorbedRowOwner[] = [];
  for (const [ownerRowIndex, { groups }] of layouts) {
    const ownerRow = keys[ownerRowIndex];
    if (!ownerRow) continue;
    for (const group of groups) {
      if ((group.type !== 'activity' && group.type !== 'edit_group') || !group.sourceIndexes) continue;
      const blockIndex = groupSlotIndex(group);
      for (const sourceRowIndex of group.sourceIndexes) {
        if (sourceRowIndex === ownerRowIndex) continue;
        const sourceRow = keys[sourceRowIndex];
        if (sourceRow) owners.push({ sourceRow, ownerRow, blockIndex });
      }
    }
  }
  return owners.length ? owners : emptyAbsorbedOwners;
}

function buildRecordViews(
  entries: readonly RecordedRequest[], callSlots: readonly CallSlot[], keys: readonly string[],
  position: Position, active: RequestIdentity | undefined, absorbedOwners: readonly AbsorbedRowOwner[],
) {
  if (!entries.length && !active) return emptyRows;
  const rows = new Map<string, RowRequests>();
  const slots = new Map<string, CallSlot[]>();
  // Match repeated IDs in display order, with the open dialog after past decisions.
  for (let i = callSlots.length - 1; i >= 0; i--) {
    const slot = callSlots[i];
    const key = callIdKey(slot.turn, slot.toolUseId);
    const list = slots.get(key) ?? [];
    list.push(slot);
    slots.set(key, list);
  }
  const ownerByRow = absorbedOwners.length
    ? new Map(absorbedOwners.map((item) => [item.sourceRow, item]))
    : null;

  function takeMatchingCall(turn: string | undefined, request: RequestIdentity): CallSlot | undefined {
    if (!request.toolUseId) return undefined;
    const list = slots.get(callIdKey(turn, request.toolUseId));
    if (!list || list.length === 0) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      if (matchesCallTool(request.toolName, list[i].toolName)) {
        return list.splice(i, 1)[0];
      }
    }
    return undefined;
  }

  function locate(request: RequestIdentity, { anchor, turn }: Position) {
    const call = takeMatchingCall(turn, request);
    // A streaming placeholder can disappear before its tool arrives.
    if (!call && anchor && turn && anchor !== turn && !keys.includes(anchor)) anchor = turn;
    const absorbed = !call && anchor ? ownerByRow?.get(anchor) : undefined;
    const row = call?.row ?? absorbed?.ownerRow ?? anchor;
    if (!row) return;
    const groups: RowRequests = rows.get(row) ?? new Map();
    rows.set(row, groups);
    const index = call?.blockIndex ?? absorbed?.blockIndex ?? FALLBACK_SLOT;
    const slot = groups.get(index) ?? { records: [], pending: false };
    groups.set(index, slot);
    return { slot, callHint: call?.callHint };
  }
  for (const entry of entries) {
    const target = locate(entry, entry);
    if (target) target.slot.records.push(target.callHint ? { ...entry, callHint: target.callHint } : entry);
  }
  if (active) {
    const open = locate(active, position);
    if (open) open.slot.pending = true;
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
    if (slot.toolUseId === request.toolUseId && matchesCallTool(request.toolName, slot.toolName)) {
      return { anchor: slot.row, turn: slot.turn, matched: true };
    }
  }
  return tail;
}

// A partial replay can expose only the preceding turn at first. Once
// matched, a later turn reusing the same tool ID cannot steal the decision.
function resolvePosition<T extends Position>(
  position: T, request: RequestIdentity, slots: readonly CallSlot[], keys: readonly string[],
): T {
  if (position.matched || !request.toolUseId) return position;
  const matches = slots.filter(slot => slot.toolUseId === request.toolUseId && matchesCallTool(request.toolName, slot.toolName));
  if (matches.some(slot => slot.turn === position.turn)) return { ...position, matched: true };
  if (matches.length !== 1) return position;
  const call = matches[0];
  const previousTurn = position.turn ? keys.indexOf(position.turn) : -1;
  if (position.turn && previousTurn < 0) return position;
  if (!call.turn || keys.indexOf(call.turn) <= previousTurn) return position;
  return { ...position, anchor: call.row, turn: call.turn, matched: true };
}

// Anchor UI-only decisions to the message present at request time. Do not
// write them into provider messages, history, export or model context.
export function useRequestRecords(
  session: string, keys: readonly string[], turns: readonly number[], layouts: ReadonlyMap<number, AssistantLayout>,
) {
  const { active, last } = useRequestJournal();
  const cache = useContext(JournalCacheContext);
  const [state, setState] = useState<RecordState>(() => {
    if (cache?.state?.session === session) return cache.state;
    const tail = tailPosition(keys, turns);
    const tracked = new Set(active?.toolUseId ? [active.toolUseId] : []);
    const slots = collectSlots(layouts, keys, turns, tracked);
    const absorbedOwners = collectAbsorbedOwners(layouts, keys);
    return {
      session, active, last, detached: false, records: emptyEntries, slots, absorbedOwners,
      position: active ? restoredPosition(slots, active, tail) : tail,
    };
  });
  useLayoutEffect(() => {
    if (cache) cache.state = state;
  }, [cache, state]);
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
  const absorbedOwners = useMemo(() => collectAbsorbedOwners(layouts, keys), [layouts, keys]);
  if (eventChanged || !deepEqual(state.slots, slots) || !deepEqual(state.absorbedOwners, absorbedOwners)) {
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
    if (active) position = resolvePosition(position, active, slots, keys);
    if (nextRecords.some(entry => !entry.matched && entry.toolUseId)) {
      nextRecords = nextRecords.map(entry => resolvePosition(entry, entry, slots, keys));
    }
    setState({ session, active, position, last, detached, records: nextRecords, slots, absorbedOwners });
  }
  return useMemo(() => buildRecordViews(
    state.records, state.slots, keys, state.position,
    state.detached ? undefined : state.active, state.absorbedOwners,
  ), [state, keys]);
}

type RenderSegment =
  | { type: 'single'; entry: Receipt }
  | { type: 'permission_group'; key: string; entries: Receipt[] };

function segmentReceipts(records: readonly Receipt[]): RenderSegment[] {
  if (!records.length) return [];
  const segments: RenderSegment[] = [];
  let permissionRun: Receipt[] = [];

  const flushPermissions = () => {
    if (!permissionRun.length) return;
    if (permissionRun.length >= PERMISSION_GROUP_THRESHOLD) {
      segments.push({
        type: 'permission_group',
        key: `group:${permissionRun[0].id}`,
        entries: permissionRun,
      });
    } else {
      for (const entry of permissionRun) {
        segments.push({ type: 'single', entry });
      }
    }
    permissionRun = [];
  };

  for (const entry of records) {
    if (entry.kind === 'permission') {
      permissionRun.push(entry);
    } else {
      flushPermissions();
      segments.push({ type: 'single', entry });
    }
  }
  flushPermissions();
  return segments;
}

const symbols = { permission: 'shield', plan: 'checklist', question: 'comment' };
const RequestRecord = memo(function RequestRecord({ entry }: { entry: Receipt }) {
  const { kind, label, detail, detailItems } = entry;
  return <details className="request-record">
    <summary className="activity-summary">
      <span className={`codicon codicon-${symbols[kind]}`} />
      <span className="activity-label">{label}{entry.callHint && ' · ' + entry.callHint}</span>
      <span className="codicon codicon-chevron-right" />
    </summary>
    <div className="activity-list">
      {detailItems && detailItems.length > 1
        ? <>
          <div>{detail || label}</div>
          <ul className="request-record-item-files">
            {detailItems.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </>
        : (detail || label)}
    </div>
  </details>;
});

const RequestGroupItem = memo(function RequestGroupItem({ entry, ordinal }: { entry: Receipt; ordinal: number }) {
  const [expanded, setExpanded] = useState(false);
  const fullItems = entry.detailItems && entry.detailItems.length > 0 ? entry.detailItems : undefined;
  const primaryText = entry.target || (entry.detail && entry.detail !== entry.label ? entry.detail : '');
  const hasExpandableDetails = Boolean(
    fullItems && (fullItems.length > 1 || (fullItems.length === 1 && fullItems[0] !== primaryText)),
  );
  const callTag = entry.callHint || `#${ordinal}`;
  const showPrimary = Boolean(
    primaryText && (hasExpandableDetails || !entry.callHint || !entry.callHint.endsWith(` · ${primaryText}`)),
  );

  return <div className="request-record-item">
    <div className="request-record-item-row">
      <span className="request-record-item-label">{entry.label} · {callTag}</span>
      {showPrimary && (
        hasExpandableDetails
          ? <button
            type="button"
            className="request-record-item-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            <span className="request-record-item-target">{primaryText}</span>
            <span className={`codicon codicon-chevron-${expanded ? 'down' : 'right'}`} aria-hidden="true" />
          </button>
          : <span className="request-record-item-target">{primaryText}</span>
      )}
    </div>
    {expanded && fullItems && (
      <ul className="request-record-item-files">
        {fullItems.map((item) => <li key={item}>{item}</li>)}
      </ul>
    )}
  </div>;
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
  const { t } = useTranslation();
  const segments = useMemo(() => segmentReceipts(records), [records]);
  return <div className="request-records inline-activity">
    {segments.map((segment) => {
      if (segment.type === 'single') {
        return <RequestRecord key={segment.entry.id} entry={segment.entry} />;
      }
      const breakdown = buildPermissionGroupBreakdown(segment.entries);
      const groupTitle = t('permission.receiptGroup', {
        count: segment.entries.length,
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
          {segment.entries.map((entry, index) => (
            <RequestGroupItem key={entry.id} entry={entry} ordinal={index + 1} />
          ))}
        </div>
      </details>;
    })}
    {pending ? <RequestPendingButton /> : null}
  </div>;
});
