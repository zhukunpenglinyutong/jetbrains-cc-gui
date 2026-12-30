import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { DialogContext } from '../contexts/DialogContext';
import type { ClaudeMessage, CodexRequestOrigin } from '../types';
import type { MessageKeySnapshot } from '../utils/messageUtils';
import { getTranscriptIdentity, subscribeTranscript } from '../utils/sessionTransitionState';
import { deepEqual } from '../utils/deepEqual';
import { FILE_MODIFY_TOOL_NAMES, normalizeToolName } from '../utils/toolConstants';
import type { AssistantLayout } from './MessageItem/activityTimeline';
import { activityKind, groupSlotIndex, groupToolBlocks, type GroupedBlock } from './MessageItem/groupBlocks';
import { buildPermissionGroupBreakdown, buildPermissionReceipt, extractSafeExecutable } from './permissionReceipt';

export type Kind = 'permission' | 'question' | 'plan';
interface RequestIdentity {
  id: string;
  kind: Kind;
  toolName: string;
  toolUseId?: string;
  codexOrigin?: CodexRequestOrigin;
}
export interface ReceiptMeta {
  outcome?: 'denied' | 'timedOut' | 'cancelled';
  tool?: string;
  target?: string;
  detailItems?: string[];
}
export interface Receipt extends RequestIdentity, ReceiptMeta {
  label: string;
  detail?: string;
  callHint?: string;
}
interface NativeReceipt extends Receipt {
  rootThreadId: string;
  toolUseId: string;
  codexOrigin: Required<CodexRequestOrigin>;
}
interface Position {
  anchor?: string;
  turn?: string;
  matched?: boolean;
  // Codex may append more tools and paragraphs to the same assistant row.
  after?: string;
}
type RecordedRequest = Receipt & Position;
interface FallbackSlot {
  requestId: string;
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
  fallbacks: FallbackSlot[];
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
  expanded: Set<string>;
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
  /** Delivered file decisions from both the native diff and the webview fallback. */
  externalReceipts: readonly NativeReceipt[];
  record: (label: string, detail?: string, meta?: ReceiptMeta) => void;
}
const emptyReceipts: readonly NativeReceipt[] = [];
const MAX_EXTERNAL_RECEIPTS = 128;
const JournalContext = createContext<Journal>({ queued: 0, externalReceipts: emptyReceipts, record: () => {} });
export const useRequestJournal = () => useContext(JournalContext);

function firstNonEmptyId(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim();
}

interface NativeDecisionRecordedEvent {
  kind?: string;
  rootThreadId?: string | null;
  threadId?: string | null;
  turnId?: string | null;
  itemId?: string | null;
  interactionKey?: string;
  deliverySequence?: number;
  decision?: string;
  timedOut?: boolean;
  payload?: {
    method?: string;
    params?: Record<string, unknown>;
  };
}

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
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const identity = useSyncExternalStore(subscribeTranscript, getTranscriptIdentity);
  const cache = useMemo<JournalCache>(() => ({ keys: { current: undefined }, expanded: new Set() }), [identity, provider]);
  const dialogs = useContext(DialogContext);
  const permission = dialogs?.currentPermissionRequest;
  const question = dialogs?.currentAskUserQuestionRequest;
  const plan = dialogs?.currentPlanApprovalRequest;
  const waiting = useMemo(() => {
    const entries: RequestIdentity[] = [];
    if (permission) entries.push({
      kind: 'permission', id: 'permission:' + (permission.dialogToken ?? permission.channelId),
      toolName: permission.toolName, toolUseId: permission.toolUseId, codexOrigin: permission.codexOrigin,
    });
    if (plan) entries.push({
      kind: 'plan', id: 'plan:' + (plan.dialogToken ?? plan.requestId),
      toolName: plan.toolName, toolUseId: plan.toolUseId,
    });
    if (question) entries.push({
      kind: 'question', id: 'question:' + (question.dialogToken ?? question.requestId),
      toolName: question.toolName, toolUseId: question.toolUseId, codexOrigin: question.codexOrigin,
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
  // Java can replay native decisions before React restores the provider and session.
  // Buffer within this transcript, then project only onto the confirmed Codex root.
  const [externalState, setExternalState] = useState<{ identity: string; items: readonly NativeReceipt[] }>({
    identity,
    items: emptyReceipts,
  });
  if (externalState.identity !== identity) setExternalState({ identity, items: emptyReceipts });
  const externalReceipts = externalState.identity === identity && (!provider || provider === 'codex')
    ? externalState.items : emptyReceipts;
  useLayoutEffect(() => {
    const handleNativeDecision = (event: Event) => {
      const detail = (event as CustomEvent<NativeDecisionRecordedEvent>).detail;
      if (!detail || detail.kind !== 'interactionDecisionRecorded' || !detail.interactionKey) return;
      const translate = tRef.current;
      const method = detail.payload?.method || 'item/fileChange/requestApproval';
      const params = detail.payload?.params && typeof detail.payload.params === 'object'
        ? detail.payload.params
        : {};
      const toolUseId = firstNonEmptyId(detail.itemId, params.itemId, params.item_id, params.callId, params.call_id);
      const threadId = firstNonEmptyId(detail.threadId, params.threadId, params.thread_id);
      const turnId = firstNonEmptyId(detail.turnId, params.turnId, params.turn_id);
      if (!toolUseId || !threadId || !turnId || method !== 'item/fileChange/requestApproval') return;
      const rootThreadId = firstNonEmptyId(detail.rootThreadId) ?? threadId;
      const timedOut = detail.timedOut === true;
      const decision = detail.decision;
      let decisionLabel: string;
      let outcome: ReceiptMeta['outcome'];
      let granted: boolean;
      if (timedOut) {
        decisionLabel = translate('permission.timedOut');
        outcome = 'timedOut';
        granted = false;
      } else if (decision === 'accept') {
        decisionLabel = translate('permission.allow');
        granted = true;
      } else if (decision === 'acceptForSession') {
        decisionLabel = translate('permission.allowSession');
        granted = true;
      } else if (decision === 'cancel') {
        decisionLabel = translate('common.cancel');
        outcome = 'cancelled';
        granted = false;
      } else if (decision === 'decline') {
        decisionLabel = translate('permission.deny');
        outcome = 'denied';
        granted = false;
      } else return;
      const formatted = buildPermissionReceipt(
        { toolName: method, codexMethod: method, inputs: params },
        decisionLabel,
        translate,
        { granted },
      );
      const receipt: NativeReceipt = {
        id: 'permission:native:' + JSON.stringify([
          rootThreadId, threadId, turnId, toolUseId, detail.interactionKey, detail.deliverySequence ?? 0,
        ]),
        kind: 'permission',
        toolName: method,
        toolUseId,
        rootThreadId,
        codexOrigin: { threadId, turnId },
        label: formatted.label,
        detail: formatted.detail,
        outcome,
        tool: formatted.tool,
        target: formatted.target,
        detailItems: formatted.detailItems,
      };
      const transcript = getTranscriptIdentity();
      setExternalState((prev) => {
        const base = prev.identity === transcript ? prev.items : emptyReceipts;
        if (base.some((entry) => entry.id === receipt.id)) return prev;
        const next = base.length >= MAX_EXTERNAL_RECEIPTS
          ? [...base.slice(base.length - MAX_EXTERNAL_RECEIPTS + 1), receipt]
          : [...base, receipt];
        return { identity: transcript, items: next };
      });
    };
    window.addEventListener('codex-runtime-event', handleNativeDecision);
    return () => window.removeEventListener('codex-runtime-event', handleNativeDecision);
  }, []);
  const queued = ordered.length - (active ? 1 : 0);
  // A stale preview can turn an attempted approval into a decline. Only Java
  // knows which file decision reached the runtime, even for the webview fallback.
  const waitForFileDecision = active?.kind === 'permission' && permission?.provider === 'codex'
    && permission.codexMethod === 'item/fileChange/requestApproval';
  const journal = useMemo(() => ({
    active, queued, last, externalReceipts, control, register,
    record(label: string, detail?: string, meta?: ReceiptMeta) {
      if (active && !waitForFileDecision) setLast({ ...active, label, detail, ...meta });
    },
  }), [active, queued, last, externalReceipts, control, register, waitForFileDecision]);
  return <JournalCacheContext.Provider value={cache}>
    <JournalContext.Provider value={journal}>{children}</JournalContext.Provider>
  </JournalCacheContext.Provider>;
}

interface CallSlot {
  origin?: CodexRequestOrigin;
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
const emptyFallbacks: FallbackSlot[] = [];
const emptyMessages: ClaudeMessage[] = [];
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

function nativeOrigin(message?: ClaudeMessage): CodexRequestOrigin | undefined {
  const raw = message?.raw;
  if (!raw || typeof raw !== 'object') return;
  return {
    threadId: typeof raw.codexThreadId === 'string' ? raw.codexThreadId : undefined,
    turnId: typeof raw.codexTurnId === 'string' ? raw.codexTurnId : undefined,
  };
}

function matchesOrigin(request: RequestIdentity, origin?: CodexRequestOrigin) {
  const scope = request.codexOrigin;
  return (!scope?.threadId || scope.threadId === origin?.threadId)
    && (!scope?.turnId || scope.turnId === origin?.turnId);
}

function matchesCall(request: RequestIdentity, slot: CallSlot) {
  return request.toolUseId === slot.toolUseId && matchesOrigin(request, slot.origin)
    && matchesCallTool(request.toolName, slot.toolName);
}

function callIdKey(turn: string | undefined, toolUseId: string) {
  return JSON.stringify([turn, toolUseId]);
}

// Read the final groups so calls spanning multiple rows use their visible owner.
function collectSlots(
  layouts: ReadonlyMap<number, AssistantLayout>, keys: readonly string[], turns: readonly number[],
  tracked: ReadonlySet<string>, messages: readonly ClaudeMessage[],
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
        const executable = extractSafeExecutable(block.input?.command, block.name);
        const callHint = blocks.length > 1 ? '#' + (index + 1) + (executable ? ' · ' + executable : '') : undefined;
        slots.push({
          callHint, origin: nativeOrigin(messages[row]),
          toolUseId: block.id, toolName: block.name, row: rowKey, turn: rowTurn,
          blockIndex: groupSlotIndex(group),
        });
      }
    }
  }
  return slots;
}

// Use the leading call when available so adding calls to a group keeps its identity.
// Text is not stored in the journal. Its visible index separates successive paragraphs.
function boundaryKey(group: GroupedBlock): string {
  const id = groupToolBlocks(group)[0]?.id;
  return id ? 'tool:' + id : group.type + ':' + groupSlotIndex(group);
}

function collectFallbacks(
  layouts: ReadonlyMap<number, AssistantLayout>, keys: readonly string[], messages: readonly ClaudeMessage[],
  entries: readonly RecordedRequest[], active: RequestIdentity | undefined, position: Position,
): FallbackSlot[] {
  const waiting = new Map<string, Array<{ request: RequestIdentity; after?: string }>>();
  function track(request: RequestIdentity, { anchor, after, matched }: Position) {
    if (!anchor || matched) return;
    const list = waiting.get(anchor) ?? [];
    list.push({ request, after });
    waiting.set(anchor, list);
  }
  for (const entry of entries) track(entry, entry);
  if (active) track(active, position);
  if (!waiting.size) return emptyFallbacks;

  const fallbacks: FallbackSlot[] = [];
  for (const [row, { groups }] of layouts) {
    const ownerRow = keys[row];
    const local = waiting.get(ownerRow);
    const origin = nativeOrigin(messages[row]);
    if (local) {
      const boundaries = new Map(groups.map(group => [boundaryKey(group), groupSlotIndex(group)]));
      for (const { request, after } of local) {
        const blockIndex = after === undefined ? undefined : boundaries.get(after);
        if (blockIndex !== undefined && matchesOrigin(request, origin)) {
          fallbacks.push({ requestId: request.id, ownerRow, blockIndex });
        }
      }
    }
    for (const group of groups) {
      if (group.type !== 'activity' && group.type !== 'edit_group') continue;
      // sourceIndexes is per tool. Only a fully hidden row can move to its owner.
      if (!group.sourceIndexes) continue;
      for (const source of new Set(group.sourceIndexes)) {
        if (source === row || layouts.get(source)?.groups.length !== 0
            || typeof messages[source]?.durationMs === 'number') continue;
        for (const { request } of waiting.get(keys[source]) ?? []) {
          if (matchesOrigin(request, origin)) {
            fallbacks.push({ requestId: request.id, ownerRow, blockIndex: groupSlotIndex(group) });
          }
        }
      }
    }
  }
  return fallbacks;
}

function buildRecordViews(
  entries: readonly RecordedRequest[], callSlots: readonly CallSlot[], keys: readonly string[],
  position: Position, active: RequestIdentity | undefined, fallbacks: readonly FallbackSlot[],
  nativeReceipts: readonly NativeReceipt[],
) {
  if (!entries.length && !active && !nativeReceipts.length) return emptyRows;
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
  const fallbackById = new Map(fallbacks.map(slot => [slot.requestId, slot]));

  function takeMatchingCall(turn: string | undefined, request: RequestIdentity): CallSlot | undefined {
    if (!request.toolUseId) return undefined;
    const list = slots.get(callIdKey(turn, request.toolUseId));
    if (!list || list.length === 0) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      if (matchesCall(request, list[i])) {
        // Sandbox retries and subcommand approvals have distinct callbacks for one item.
        if (request.toolName === 'item/commandExecution/requestApproval') return list[i];
        return list.splice(i, 1)[0];
      }
    }
    return undefined;
  }

  function slotFor(row: string, index: number | typeof FALLBACK_SLOT) {
    const groups: RowRequests = rows.get(row) ?? new Map();
    rows.set(row, groups);
    const slot = groups.get(index) ?? { records: [], pending: false };
    groups.set(index, slot);
    return slot;
  }

  function locate(request: RequestIdentity, { anchor, turn }: Position) {
    const call = takeMatchingCall(turn, request);
    // A streaming placeholder can disappear before its tool arrives.
    if (!call && anchor && turn && anchor !== turn && !keys.includes(anchor)) anchor = turn;
    const fallback = fallbackById.get(request.id);
    const row = call?.row ?? fallback?.ownerRow ?? anchor;
    if (!row) return;
    const index = call?.blockIndex ?? fallback?.blockIndex ?? FALLBACK_SLOT;
    return { slot: slotFor(row, index), callHint: call?.callHint };
  }
  for (const entry of entries) {
    const target = locate(entry, entry);
    if (target) target.slot.records.push(target.callHint ? { ...entry, callHint: target.callHint } : entry);
  }
  // A native decision can arrive before its tool, after later turns, or during
  // pagination. It has an exact origin, so never attach it to a fallback row.
  for (const entry of nativeReceipts) {
    const call = callSlots.find(slot => matchesCall(entry, slot));
    if (!call) continue;
    slotFor(call.row, call.blockIndex).records.push(call.callHint ? { ...entry, callHint: call.callHint } : entry);
  }
  if (active) {
    const open = locate(active, position);
    if (open) open.slot.pending = true;
  }
  return rows.size ? rows : emptyRows;
}

function tailPosition(
  keys: readonly string[], turns: readonly number[], layouts: ReadonlyMap<number, AssistantLayout>,
  messages: readonly ClaudeMessage[], request?: RequestIdentity,
): Position {
  const lastTurn = turns.at(-1);
  const tail: Position = { anchor: keys.at(-1), turn: lastTurn === undefined ? undefined : keys[lastTurn] };
  const row = keys.length - 1;
  const layout = layouts.get(row);
  if (!request?.codexOrigin || !layout || typeof messages[row]?.durationMs === 'number'
      || !matchesOrigin(request, nativeOrigin(messages[row]))) return tail;
  const group = layout.groups.at(-1);
  if (group) return { ...tail, after: boundaryKey(group) };

  // Capture the visible group now. A later paragraph can make the source row visible again.
  for (const [owner, { groups }] of layouts) {
    if (owner >= row || !matchesOrigin(request, nativeOrigin(messages[owner]))) continue;
    for (const candidate of groups) {
      if ((candidate.type === 'activity' || candidate.type === 'edit_group') && candidate.sourceIndexes?.includes(row)) {
        return { ...tail, anchor: keys[owner], after: boundaryKey(candidate) };
      }
    }
  }
  return tail;
}

// Only recovery may look beyond the current turn. A live request keeps its
// original fallback row even if a previous call reused the same ID.
function restoredPosition(slots: readonly CallSlot[], request: RequestIdentity, tail: Position): Position {
  for (let i = slots.length - 1; i >= 0; i--) {
    const slot = slots[i];
    if (matchesCall(request, slot)) {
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
  const matches = slots.filter(slot => matchesCall(request, slot));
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
  messages: readonly ClaudeMessage[] = emptyMessages,
) {
  const { active, last, externalReceipts } = useRequestJournal();
  const nativeReceipts = useMemo(
    () => externalReceipts.filter(entry => session === `session:codex:${entry.rootThreadId}`),
    [session, externalReceipts],
  );
  const cache = useContext(JournalCacheContext);
  const [state, setState] = useState<RecordState>(() => {
    if (cache?.state?.session === session) return cache.state;
    const tail = tailPosition(keys, turns, layouts, messages, active);
    const tracked = new Set(active?.toolUseId ? [active.toolUseId] : []);
    for (const entry of nativeReceipts) tracked.add(entry.toolUseId);
    const slots = collectSlots(layouts, keys, turns, tracked, messages);
    const position = active ? restoredPosition(slots, active, tail) : tail;
    const records = emptyEntries;
    return {
      session, active, last, detached: false, records, slots, position,
      fallbacks: collectFallbacks(layouts, keys, messages, records, active, position),
    };
  });
  useLayoutEffect(() => {
    if (!cache) return;
    if (cache.state && cache.state.session !== state.session) cache.expanded.clear();
    cache.state = state;
  }, [cache, state]);
  const restored = Boolean(!state.position.anchor && keys.length && session === state.session);
  const eventChanged = session !== state.session || active !== state.active
    || last !== state.last || restored;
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
    for (const entry of nativeReceipts) ids.add(entry.toolUseId);
    if (active?.toolUseId) ids.add(active.toolUseId);
    return ids;
  }, [nextRecords, active, nativeReceipts]);
  const slots = useMemo(() => collectSlots(layouts, keys, turns, trackedIds, messages),
    [layouts, keys, turns, trackedIds, messages]);
  const moved = !deepEqual(state.slots, slots);
  let position = state.position;
  if (eventChanged || moved) {
    const tail = tailPosition(keys, turns, layouts, messages, active);
    if (restored && nextRecords.length) {
      nextRecords = nextRecords.map(entry => entry.anchor
        ? entry : { ...entry, ...restoredPosition(slots, entry, tailPosition(keys, turns, layouts, messages, entry)) });
    }
    if (restored || session !== state.session) {
      position = active ? restoredPosition(slots, active, tail) : tail;
    } else if (active !== state.active) {
      position = tail;
    }
    if (active) position = resolvePosition(position, active, slots, keys);
    if (nextRecords.some(entry => !entry.matched && entry.toolUseId)) {
      nextRecords = nextRecords.map(entry => resolvePosition(entry, entry, slots, keys));
    }
  }
  const fallbacks = useMemo(() => collectFallbacks(layouts, keys, messages, nextRecords, active, position),
    [layouts, keys, messages, nextRecords, active, position]);
  if (eventChanged || moved || !deepEqual(state.fallbacks, fallbacks)) {
    const detached = Boolean(active && active === state.active && (session !== state.session || state.detached));
    setState({
      session, active, position, last,
      detached, records: nextRecords, slots, fallbacks,
    });
  }
  return useMemo(() => buildRecordViews(
    state.records, state.slots, keys, state.position,
    state.detached ? undefined : state.active, state.fallbacks, nativeReceipts,
  ), [state, keys, nativeReceipts]);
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

// A late tool can reparent an open group. Keep only recently opened IDs in this transcript.
function rememberExpansion(choices: Set<string> | undefined, key: string, open: boolean) {
  if (!choices) return;
  if (!open) {
    choices.delete(key);
    return;
  }
  choices.add(key);
  if (choices.size > 128) choices.delete(choices.values().next().value!);
}

const RequestGroupItem = memo(function RequestGroupItem({ entry, ordinal }: { entry: Receipt; ordinal: number }) {
  const choices = useContext(JournalCacheContext)?.expanded;
  const key = 'files:' + entry.id;
  const [expanded, setExpanded] = useState(() => choices?.has(key) ?? false);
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
            onClick={() => {
              rememberExpansion(choices, key, !expanded);
              setExpanded(!expanded);
            }}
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
  const choices = useContext(JournalCacheContext)?.expanded;
  const segments = useMemo(() => segmentReceipts(records), [records]);
  return <div className="request-records inline-activity">
    {segments.map((segment) => {
      if (segment.type === 'single') {
        return <RequestRecord key={segment.entry.id} entry={segment.entry} />;
      }
      const breakdown = buildPermissionGroupBreakdown(segment.entries);
      const counts = { denied: 0, timedOut: 0, cancelled: 0 };
      for (const { outcome } of segment.entries) {
        if (outcome) counts[outcome]++;
      }
      const groupTitle = t('permission.receiptGroup', {
        count: segment.entries.length,
        defaultValue: '{{count}} permission decisions',
      });
      const summaryLabel = [
        groupTitle,
        counts.denied && `${t('permission.deny')} ×${counts.denied}`,
        counts.timedOut && `${t('permission.timedOut')} ×${counts.timedOut}`,
        counts.cancelled && `${t('common.cancel')} ×${counts.cancelled}`,
        breakdown,
      ].filter(Boolean).join(' · ');
      return <details key={segment.key} className="request-record request-record-group"
        open={choices?.has(segment.key)}
        onToggle={event => rememberExpansion(choices, segment.key, event.currentTarget.open)}>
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
