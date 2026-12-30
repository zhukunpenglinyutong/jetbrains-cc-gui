/**
 * messageSync.ts
 *
 * Pure utility functions for message identity preservation, optimistic message
 * handling, and streaming content repair.  These functions have no React state
 * dependencies and receive everything they need via parameters.
 */

import type { MutableRefObject } from 'react';
import type { ClaudeContentOrResultBlock, ClaudeMessage, ClaudeRawMessage } from '../../types';
import { deepEqual } from '../../utils/deepEqual';
import { isCompactBoundaryMessage } from '../../utils/messageUtils';
import { parseRawMessage, sameUserIdentity, userIdentityPair } from '../../utils/rawMessage';
import {
  findLatestConversationTurnStart, findStreamingAssistantIndex, getStreamingTurnRole,
  isCompactionRow, isSteeredUserMessage, isToolResultOnlyUserMessage,
} from '../../utils/turnScope';
import {
  getRawBlocks,
  mergeRawBlocksDuringStreaming,
  mergeRawBlocksForFinalization,
  setRawBlocks,
  structuralBlockKey,
} from './rawMessageBlocks';

export { ensureRawTextCovers, mergeRawBlocksForFinalization, STRUCTURAL_BLOCK_TYPES } from './rawMessageBlocks';

/** Time window (ms) for matching optimistic messages with backend messages. */
export const OPTIMISTIC_MESSAGE_TIME_WINDOW = 5000;

export const getStreamEndHandlingMode = (
  provider: string,
  isStreaming: boolean,
  currentTurnId: number,
): 'full' | 'minimal' | 'skip' => {
  if (isStreaming || currentTurnId > 0) {
    return 'full';
  }
  if (provider === 'codex' || provider === 'grok' || provider === 'kimi' || provider === 'minimax' || provider === 'zcode' || provider === 'opencode' || provider === 'pi' || provider === 'omp' || provider === 'dsh' || provider === 'gemini') {
    return 'minimal';
  }
  return 'skip';
};

// ---------------------------------------------------------------------------
// Raw-field helpers
// ---------------------------------------------------------------------------

export const getRawUuid = (msg: ClaudeMessage | undefined): string | undefined => {
  const raw = parseRawMessage(msg?.raw);
  return typeof raw?.uuid === 'string' ? raw.uuid : undefined;
};

/** Native items carry full snapshots, including shorter terminal corrections. */
export const isCodexMessageSnapshot = (message: ClaudeMessage | undefined): boolean => {
  const raw = parseRawMessage(message?.raw);
  return message?.type === 'assistant' && (raw?.codexSnapshot === true || raw?.codexAuthoritative === true);
};

export const stripUuidFromRaw = (raw: unknown): unknown => {
  if (!raw || typeof raw !== 'object') return raw;
  const rawObj = raw as any;
  if (!('uuid' in rawObj)) return raw;
  const { uuid: _uuid, ...rest } = rawObj;
  return rest;
};

// ---------------------------------------------------------------------------
// Identity preservation
// ---------------------------------------------------------------------------

/**
 * Merge identity fields (timestamp, uuid) from prevMsg into nextMsg so that
 * React referential equality checks remain stable across backend re-sends.
 */
export const preserveMessageIdentity = (
  prevMsg: ClaudeMessage | undefined,
  nextMsg: ClaudeMessage,
): ClaudeMessage => {
  if (!prevMsg?.timestamp) return nextMsg;
  if (prevMsg.type !== nextMsg.type) return nextMsg;

  const prevUuid = getRawUuid(prevMsg);
  const nextUuid = getRawUuid(nextMsg);

  const nextWithStableTimestamp =
    nextMsg.timestamp === prevMsg.timestamp
      ? nextMsg
      : { ...nextMsg, timestamp: prevMsg.timestamp };

  if (!prevUuid && nextUuid) {
    return {
      ...nextWithStableTimestamp,
      raw: stripUuidFromRaw(nextWithStableTimestamp.raw) as any,
    };
  }

  return nextWithStableTimestamp;
};

/**
 * Read a steer field (`steerId` / `steerPending`) from either the message or
 * its raw. Java forwards the raw form on replayed rows, while the optimistic
 * bubble created by `steerCallbacks` sets both.
 */
const readSteerField = (message: ClaudeMessage, field: 'steerId' | 'steerPending'): unknown => {
  const raw = parseRawMessage(message.raw);
  if (raw && raw[field] !== undefined) return raw[field];
  return message[field];
};

/** Frontend steer attempt id carried by a user row, if any. */
export const getSteerIdOfMessage = (message: ClaudeMessage): string | undefined => {
  if (message.type !== 'user') return undefined;
  const steerId = readSteerField(message, 'steerId');
  return typeof steerId === 'string' && steerId ? steerId : undefined;
};

/** True while a steer bubble is still waiting for the CLI to fold it. */
export const isSteerPendingMessage = (message: ClaudeMessage): boolean =>
  message.type === 'user' && readSteerField(message, 'steerPending') === true;

// Local bubbles carry a top-level attempt ID. Persisted rows carry it in
// raw only, and consume a real Java index even when they replace a bubble.
export const isWebviewOnlySteerRow = (message: ClaudeMessage): message is ClaudeMessage & { steerId: string } =>
  message.type === 'user' && !!message.steerId;

/**
 * Slice `list` so it ends at Java's `backendIndex`, ignoring webview-only
 * steer bubbles when counting.
 *
 * `processMessageTail` receives an index into Java's list. Steer bubbles are
 * not in that list, so counting them shifts every later row by one and the
 * slice drops the user's next message until a full reload. `backendIndex` is
 * relative to `list.slice(prependedCount)`.
 *
 * Bubbles inside the kept range are RETAINED (they are still the only copy of
 * that steer in the transcript); they simply do not consume a backend index.
 *
 * @param list          the current webview transcript (prepended history included)
 * @param prependedCount rows prepended from paged history, which Java does not know
 * @param backendIndex  index into Java's message list
 * @param tail          incoming rows that may replace a bubble by attempt ID
 * @returns the retained prefix, or undefined when Java's baseline is missing
 */
export const sliceBackendPrefix = (
  list: ClaudeMessage[],
  prependedCount: number,
  backendIndex: number,
  tail?: ClaudeMessage[],
): ClaudeMessage[] | undefined => {
  let remaining = backendIndex;
  let cut = prependedCount;
  let hasBubbles = false;
  for (let i = prependedCount; i < list.length; i += 1) {
    const row = list[i];
    // A webview-only steer row consumes no backend index but is still kept.
    if (isWebviewOnlySteerRow(row)) {
      hasBubbles = true;
    } else {
      if (remaining === 0) break;
      remaining -= 1;
    }
    cut = i + 1;
  }
  if (remaining > 0) return undefined;
  const prefix = list.slice(0, cut);
  if (!hasBubbles || !tail?.length) return prefix;
  const persisted = new Set<string>();
  for (const row of tail) {
    const id = getSteerIdOfMessage(row);
    if (id) persisted.add(id);
  }
  return persisted.size ? prefix.filter(row => !isWebviewOnlySteerRow(row) || !persisted.has(row.steerId)) : prefix;
};

/**
 * Collect the rows at Java backend indices [startBackendIndex, startBackendIndex + length)
 * from a page window that begins at `windowStartBackendIndex`.
 *
 * Range updates keep an unchanged suffix on the page instead of resending the
 * whole tail. Webview-only steer bubbles consume no backend slot, so they are
 * carried along with the row that precedes them; any bubbles trailing the
 * window stay with it. Returns undefined when the page does not hold the whole
 * window, so the caller drops the update instead of corrupting the transcript.
 *
 * @param list                    the current webview transcript (prepended history included)
 * @param prependedCount          rows prepended from paged history, which Java does not know
 * @param windowStartBackendIndex Java index of the first non-prepended row on the page
 * @param startBackendIndex       Java index of the first row to collect
 * @param length                  number of backend rows to collect
 */
export const sliceBackendWindow = (
  list: ClaudeMessage[],
  prependedCount: number,
  windowStartBackendIndex: number,
  startBackendIndex: number,
  length: number,
): ClaudeMessage[] | undefined => {
  if (length <= 0) return [];
  const start = startBackendIndex - windowStartBackendIndex;
  if (start < 0) return undefined;
  const rows: ClaudeMessage[] = [];
  let index = 0;
  let collected = 0;
  let i = prependedCount;
  for (; i < list.length && collected < length; i += 1) {
    const row = list[i];
    if (isWebviewOnlySteerRow(row)) {
      if (collected > 0) rows.push(row);
      continue;
    }
    if (index >= start) {
      rows.push(row);
      collected += 1;
    }
    index += 1;
  }
  if (collected < length) return undefined;
  for (; i < list.length; i += 1) {
    const row = list[i];
    if (!isWebviewOnlySteerRow(row)) break;
    rows.push(row);
  }
  return rows;
};

const assistantVisibleText = (message: ClaudeMessage): string => {
  if (typeof message.content === 'string' && message.content) return message.content;
  const raw = parseRawMessage(message.raw) as ClaudeRawMessage | null;
  if (!raw) return '';
  const rawContent = raw.message?.content ?? raw.content;
  if (typeof rawContent === 'string') return rawContent;
  return getMessageContentArray(message)
    .map(block => block.type === 'text' ? (block.text ?? '') : '')
    .join('');
};

/**
 * Place a steer bubble where it actually happened.
 *
 * A steer bubble is a frontend-only row: while the turn is live the backend
 * never carries it, so every snapshot re-attaches it here. Appending it to the
 * end of the list sinks it below every row the backend added since — including
 * a normal message the user sent after the steer — which is what made the
 * "Inserted into this turn" rows pile up at the bottom of the transcript.
 *
 * The bubble carries the moment it was dispatched and every transcript row
 * carries the moment it happened, so the bubble is inserted before the first
 * row that is newer than it. Rows without a usable timestamp carry no opinion
 * and never move the bubble.
 *
 * Rows are ordered by their stable timestamp (see getSteerOrderTimestampMs):
 * a live streaming assistant row merges the whole turn, and its raw.timestamp
 * is the newest block's finish time, so using it would move the bubble above
 * the assistant row it is supposed to split at its steerBoundary.
 */
const findSteerInsertIndex = (
  list: ClaudeMessage[],
  bubble: ClaudeMessage,
): number => {
  const bubbleTime = getSteerOrderTimestampMs(bubble);
  if (bubbleTime === undefined) return list.length;
  const boundary = bubble.steerBoundary;
  let skippedBoundaryRow = false;
  for (let i = 0; i < list.length; i += 1) {
    const rowTime = getSteerOrderTimestampMs(list[i]);
    if (rowTime === undefined || rowTime <= bubbleTime) continue;
    // A delta can be visible before Java creates its first assistant row.
    // Keep that row available for the split at the captured text boundary,
    // but do not pass background follow-ups or later replies that repeat it.
    // A tool may be the first block, with no visible text at dispatch.
    if (boundary && !skippedBoundaryRow && list[i].type === 'assistant' && !list[i].__interTurn
        && (boundary.text ? assistantVisibleText(list[i]).startsWith(boundary.text)
          : bubble.steerPending || boundary.blockCount > 0)) {
      skippedBoundaryRow = true;
      continue;
    }
    return i;
  }
  return list.length;
};

/**
 * Stamp a settled steer bubble's attempt identity onto the snapshot row that
 * carries the same user text.
 *
 * A history reload normally restores the badge through the steer ledger (Java
 * rewrites `raw.steered`/`raw.steerId` when the persisted item's client id is a
 * recorded attempt). When the ledger entry is missing — e.g. the daemon wrote
 * the steer but its RPC timed out, so no attempt id was ever recorded — the
 * reloaded row arrives plain. Dropping the local bubble against it would then
 * silently erase a badge the user already saw. Carry the bubble's identity onto
 * exactly one plain text-matching user row (a second candidate makes the bind
 * ambiguous, so nothing is stamped). The unconfirmed backstop flag travels with
 * it so the badge stays honest about what was confirmed.
 */
const carrySteerIdentity = (
  list: ClaudeMessage[],
  bubble: ClaudeMessage,
): ClaudeMessage[] => {
  const steerId = getSteerIdOfMessage(bubble);
  if (!steerId) return list;
  const origin = parseRawMessage(bubble.raw);
  const text = getUserMessageComparableContent(bubble);
  if (!text) return list;
  let matchIndex = -1;
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    if (row.type !== 'user' || isToolResultOnlyUserMessage(row) || isCompactionRow(row)) continue;
    // A row that already names a steer keeps its own provenance.
    if (getSteerIdOfMessage(row) || isSteeredUserMessage(row)) continue;
    const candidate = parseRawMessage(row.raw);
    if (candidate?.clientMessageId && candidate.clientMessageId !== steerId) continue;
    if (candidate?.codexThreadId && candidate.codexThreadId !== origin?.codexThreadId) continue;
    if (candidate?.codexTurnId && candidate.codexTurnId !== origin?.codexTurnId) continue;
    if (sameUserIdentity(origin, candidate) === false) continue;
    if (getUserMessageComparableContent(row) !== text) continue;
    if (matchIndex >= 0) return list;
    matchIndex = i;
  }
  if (matchIndex < 0) return list;
  const row = list[matchIndex];
  const raw = parseRawMessage(row.raw);
  // Stamp the attempt identity in raw only (the same shape the ledger rewrite
  // produces): a top-level steerId would make this persisted backend row look
  // like a webview-only bubble and break the backend index accounting of the
  // tail-slice path.
  const next: ClaudeMessage = {
    ...row,
    steered: true,
    steerPending: false,
    ...(bubble.steerUnconfirmed === true ? { steerUnconfirmed: true } : {}),
    raw: { ...(raw && typeof raw === 'object' ? raw : {}), steered: true, steerId } as ClaudeRawMessage,
  };
  const result = list.slice();
  result[matchIndex] = next;
  return result;
};

/**
 * Keep every steer bubble that the snapshot does not carry.
 *
 * A steer bubble lives only in the transcript: the daemon drops the
 * `queued_command` attachment and Java inserts no live row, so a snapshot taken
 * before the history rewrite has no copy of it — neither while pending nor
 * after the fold. Pending bubbles are matched by `steerId` only (never by text,
 * since two steers can repeat the same words).
 *
 * Only legacy folds need text counts. A current steer, even before the first
 * delta, is replaced only by the persisted row carrying its attempt ID. When
 * the snapshot DOES carry a matching plain row (the ledger lost the attempt),
 * the bubble's identity is carried onto it instead of being dropped silently.
 */
const keepSteerBubbles = (
  prevList: ClaudeMessage[],
  nextList: ClaudeMessage[],
): ClaudeMessage[] => {
  let knownSteerIds: Set<string> | undefined;
  let previousTextCounts: Map<string, number> | undefined;
  let nextTextCounts: Map<string, number> | undefined;
  let previousOrder: Map<string, number> | undefined;
  let kept = nextList;
  const orderOf = (steerId: string): number | undefined => {
    if (!previousOrder) {
      previousOrder = new Map();
      for (let i = 0; i < prevList.length; i += 1) {
        const id = getSteerIdOfMessage(prevList[i]);
        if (id) previousOrder.set(id, i);
      }
    }
    return previousOrder.get(steerId);
  };
  for (let prevIndex = 0; prevIndex < prevList.length; prevIndex += 1) {
    const message = prevList[prevIndex];
    if (!isWebviewOnlySteerRow(message) && !isSteerPendingMessage(message)) continue;
    if (!knownSteerIds) {
      knownSteerIds = new Set();
      for (const row of nextList) {
        const id = getSteerIdOfMessage(row);
        if (id) knownSteerIds.add(id);
      }
    }
    const steerId = getSteerIdOfMessage(message);
    if (steerId ? knownSteerIds.has(steerId) : kept.includes(message)) continue;
    if (!message.steerBoundary && !isSteerPendingMessage(message)) {
      const text = getUserMessageComparableContent(message);
      if (text) {
        previousTextCounts ??= countUserTexts(prevList);
        nextTextCounts ??= countUserTexts(nextList);
        if ((nextTextCounts.get(text) ?? 0) >= (previousTextCounts.get(text) ?? 0)) {
          // The snapshot's plain copy supersedes the bubble. When the reload
          // replay could not stamp steer provenance onto that copy (the ledger
          // entry is missing — e.g. the daemon wrote the steer but its RPC
          // timed out, so no attempt id was recorded), dropping the bubble here
          // would silently erase the badge the user already saw. Carry the
          // attempt identity onto the matching row instead (opinion: keep the
          // steer badge across reload with a matching user item).
          kept = carrySteerIdentity(kept, message);
          continue;
        }
      }
    }
    let insertAt = findSteerInsertIndex(kept, message);
    if (steerId) {
      // Persisted steers in the snapshot anchor the local bubble's order even
      // when history rebuilt their row timestamps.
      let lower = 0;
      let upper: number | undefined;
      for (let i = 0; i < kept.length; i += 1) {
        const otherId = getSteerIdOfMessage(kept[i]);
        if (!otherId) continue;
        const otherOrder = orderOf(otherId);
        if (otherOrder === undefined) continue;
        if (otherOrder < prevIndex) lower = i + 1;
        else if (otherOrder > prevIndex && upper === undefined) upper = i;
      }
      if (upper !== undefined && insertAt > upper) insertAt = upper;
      if (insertAt < lower) insertAt = lower;
    }
    if (kept === nextList) kept = nextList.slice();
    kept.splice(insertAt, 0, message);
    if (steerId) knownSteerIds.add(steerId);
  }
  return kept;
};

/**
 * If the previous list ended with an optimistic user message that has not yet
 * been matched by a backend message, keep it appended to nextList.
 * Also merges attachment blocks from the optimistic message into the matched
 * backend message so non-image file attachments remain visible.
 *
 * Pending steer bubbles anywhere in the previous list are preserved by steerId
 * first, so a snapshot that has not folded them yet cannot drop them.
 */
export const appendOptimisticMessageIfMissing = (
  prevList: ClaudeMessage[],
  nextList: ClaudeMessage[],
): ClaudeMessage[] => {
  // Steer bubbles are re-appended before the optimistic-tail check, so a
  // snapshot that has not folded them yet can never drop them — not even when
  // the tail is a non-optimistic row (the early return below).
  const lastPrev = prevList[prevList.length - 1];
  const withSteers = preserveConfirmedAttachments(prevList, keepSteerBubbles(prevList, nextList));
  if (!lastPrev?.isOptimistic || isSteerPendingMessage(lastPrev)) return withSteers;
  return appendLastOptimisticMessage(prevList, withSteers);
};

/** Keep a pending send until its confirmation arrives, including local file attachments. */
const appendLastOptimisticMessage = (
  prevList: ClaudeMessage[],
  nextList: ClaudeMessage[],
): ClaudeMessage[] => {
  const pending = prevList.at(-1);
  // keepSteerBubbles may already have re-inserted this exact row.
  if (!pending?.isOptimistic || nextList.includes(pending)) return nextList;

  const pendingRaw = parseRawMessage(pending.raw);
  const text = getUserMessageComparableContent(pending);
  const pendingPair = userIdentityPair(pendingRaw);
  let partialMatch = -1;
  let matchedIndex = -1;
  for (let i = nextList.length - 1; i >= 0; i--) {
    const candidate = nextList[i];
    // A steer row (local bubble or persisted copy) is never the backend copy of a normal send.
    if (candidate.type !== 'user' || isToolResultOnlyUserMessage(candidate)
        || getSteerIdOfMessage(candidate)) continue;
    const candidateRaw = parseRawMessage(candidate.raw);
    const identity = sameUserIdentity(pendingRaw, candidateRaw);
    if (identity) {
      if (pendingPair && !userIdentityPair(candidateRaw)) {
        if (partialMatch < 0) partialMatch = i;
        continue;
      }
      matchedIndex = i;
      partialMatch = -1;
      break;
    }
    if (identity === false || matchedIndex >= 0 || getUserMessageComparableContent(candidate) !== text) continue;
    // Confirmations can be delayed or clock-skewed. Prefer the latest text
    // match, even when an older identical send is closer in time. Empty
    // prompts (e.g. image only) still need a timestamp match.
    if (!text) {
      const sent = getMessageTimestampMs(pending);
      const received = getMessageTimestampMs(candidate);
      if (sent == null || received == null || Math.abs(sent - received) >= OPTIMISTIC_MESSAGE_TIME_WINDOW) continue;
    }
    matchedIndex = i;
    if (!pendingRaw?.clientMessageId && !pendingRaw?.uuid) break;
  }
  if (partialMatch >= 0) matchedIndex = partialMatch;
  if (matchedIndex < 0) return [...nextList, pending];

  const confirmed = nextList[matchedIndex];
  const raw = parseRawMessage(confirmed.raw);
  // A replay of an earlier send cannot confirm the pending one, even if
  // the provider doesn't echo clientMessageId on this path.
  if (sameUserIdentity(pendingRaw, raw) === undefined) {
    const previous = prevList[matchedIndex];
    if ((previous && !previous.isOptimistic && sameConfirmedPrompt(previous, confirmed))
        || ((raw?.uuid || raw?.clientMessageId)
          && prevList.some(m => m !== pending && m.type === 'user' && sameUserIdentity(parseRawMessage(m.raw), raw)))) {
      return [...nextList, pending];
    }
  }

  const merged = withAttachments(confirmed, fileAttachments(pendingRaw), pendingRaw);
  if (merged === confirmed) return nextList;
  const result = [...nextList];
  result[matchedIndex] = merged;
  return result;
};

const fileAttachments = (raw: Record<string, unknown> | null) => getRawBlocks(raw).filter(block =>
  block && typeof block === 'object' && 'type' in block && block.type === 'attachment');

const withAttachments = (
  confirmed: ClaudeMessage, attachments: unknown[], source: Record<string, unknown> | null,
): ClaudeMessage => {
  if (!attachments.length) return confirmed;
  const raw = parseRawMessage(confirmed.raw);
  const content = getRawBlocks(raw);
  const existing = new Set(content.map(structuralBlockKey));
  const missing = attachments.filter(block => {
    const key = structuralBlockKey(block);
    return !key || !existing.has(key);
  });
  if (missing.length === 0) return confirmed;
  const shape = raw && Array.isArray(raw.content) ? raw : { message: {}, ...raw };
  const merged = setRawBlocks(shape, [...missing, ...content]);
  // Keep both confirmed IDs across partial snapshots so the next replay
  // cannot move this file to a different send that shares just one ID.
  if (source && sameUserIdentity(source, raw)) {
    for (const field of ['clientMessageId', 'uuid'] as const) {
      if (!merged[field] && typeof source[field] === 'string') merged[field] = source[field];
    }
  }
  return { ...confirmed, raw: merged };
};

/** Some Claude snapshots have no IDs. Only match those at the same position and timestamp. */
const sameConfirmedPrompt = (previous: ClaudeMessage, next: ClaudeMessage): boolean => {
  if (previous.type !== 'user' || next.type !== 'user') return false;
  const identity = sameUserIdentity(parseRawMessage(previous.raw), parseRawMessage(next.raw));
  if (identity !== undefined) return identity;
  const timestamp = getMessageTimestampMs(previous);
  return timestamp !== undefined && timestamp === getMessageTimestampMs(next)
    && getUserMessageComparableContent(previous) === getUserMessageComparableContent(next);
};

const isPlainUserRow = (msg: ClaudeMessage): boolean =>
  getStreamingTurnRole(msg) === 'user' && !getSteerIdOfMessage(msg);

function indexUserMessages(messages: ClaudeMessage[], promptsOnly = false): Map<string, number> {
  const positions = new Map<string, number>();
  for (const [i, row] of messages.entries()) {
    if (promptsOnly ? !isPlainUserRow(row) : row.type !== 'user') continue;
    const raw = parseRawMessage(row.raw);
    const pair = userIdentityPair(raw);
    if (pair) positions.set(pair, i);
    else if (promptsOnly) {
      // A full pair may match a partial row, but never a different full pair.
      if (raw?.clientMessageId) positions.set(`clientOnly:${raw.clientMessageId}`, i);
      if (raw?.uuid) positions.set(`uuidOnly:${raw.uuid}`, i);
    }
    if (raw?.clientMessageId) positions.set(`client:${raw.clientMessageId}`, i);
    if (raw?.uuid) positions.set(`uuid:${raw.uuid}`, i);
  }
  return positions;
}

function hasPromptIdentity(positions: Map<string, number>, raw: Record<string, unknown> | null): boolean {
  const pair = userIdentityPair(raw);
  if (pair && positions.has(pair)) return true;
  return !!(raw?.clientMessageId && positions.has(`${pair ? 'clientOnly' : 'client'}:${raw.clientMessageId}`))
    || !!(raw?.uuid && positions.has(`${pair ? 'uuidOnly' : 'uuid'}:${raw.uuid}`));
}

export function hasOverlappingUserIdentity(prefix: ClaudeMessage[], tail: ClaudeMessage[]): boolean {
  if (!prefix.length || !tail.length) return false;
  const positions = indexUserMessages(tail, true);
  return positions.size > 0 && prefix.some(row => isPlainUserRow(row) && hasPromptIdentity(positions, parseRawMessage(row.raw)));
}

/** Keep local filenames on their own row when the backend repeats a text-only snapshot. */
const preserveConfirmedAttachments = (previous: ClaudeMessage[], next: ClaudeMessage[]): ClaudeMessage[] => {
  let result = next;
  let positions: Map<string, number> | undefined;
  for (const [index, row] of previous.entries()) {
    if (row === next[index] || row.type !== 'user' || row.isOptimistic || getSteerIdOfMessage(row)) continue;
    const raw = parseRawMessage(row.raw);
    const files = fileAttachments(raw);
    if (!files.length) continue;
    const pair = userIdentityPair(raw);
    let target = index;
    if (pair && pair !== userIdentityPair(parseRawMessage(next[index]?.raw))) {
      positions ??= indexUserMessages(next);
      target = positions.get(pair) ?? index;
    }
    if (!next[target] || !sameConfirmedPrompt(row, next[target])) {
      if (!raw?.clientMessageId && !raw?.uuid) continue;
      positions ??= indexUserMessages(next);
      target = (raw.uuid ? positions.get(`uuid:${raw.uuid}`) : undefined)
        ?? (raw.clientMessageId ? positions.get(`client:${raw.clientMessageId}`) : undefined)
        ?? -1;
      if (target < 0 || !sameUserIdentity(raw, parseRawMessage(next[target].raw))) continue;
    }
    const confirmed = next[target];
    // A full match on a later source row supersedes a tentative weak match.
    if (result[target] !== confirmed && (!pair || pair !== userIdentityPair(parseRawMessage(confirmed.raw)))) continue;
    if (getSteerIdOfMessage(confirmed) || isToolResultOnlyUserMessage(confirmed)
        || fileAttachments(parseRawMessage(confirmed.raw)).length) continue;
    if (result === next) result = [...next];
    result[target] = withAttachments(confirmed, files, raw);
  }
  return result;
};

/**
 * Extract comparable text content from a user message for deduplication matching.
 * Handles both direct content string and raw.message.content array format.
 */
const getUserMessageComparableContent = (message: ClaudeMessage): string => {
  if (message.type !== 'user') return message.content || '';
  const rawTextParts: string[] = [];
  for (const block of getMessageContentArray(message)) {
    if (block.type === 'text' && typeof block.text === 'string') {
      rawTextParts.push(block.text);
    }
  }
  const rawText = rawTextParts.join('\n');
  return rawText || message.content || '';
};

/**
 * Extract comparable text from an assistant message for duplicate detection.
 * Prefers the top-level `content` string; falls back to concatenating the text
 * blocks in `raw` (object or JSON-string form). Trimmed; empty when no text.
 */
const getAssistantComparableContent = (message: ClaudeMessage): string => {
  if (typeof message.content === 'string' && message.content.trim()) {
    return message.content.trim();
  }
  let raw: unknown = message.raw;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return '';
    }
  }
  const content = (raw as any)?.message?.content ?? (raw as any)?.content;
  if (!Array.isArray(content)) return '';
  const textParts: string[] = [];
  for (const b of content) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') {
      textParts.push(b.text);
    }
  }
  const text = textParts.join('\n').trim();
  return text;
};

/**
 * Parse a timestamp value as milliseconds since epoch.
 */
const parseTimestampMs = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

/**
 * Extract timestamp from a message, handling both formats:
 * - Java Message.timestamp: number (milliseconds)
 * - SDK message.raw.timestamp: string (ISO format)
 *
 * Returns milliseconds since epoch for consistent comparison.
 */
export const getMessageTimestampMs = (message: ClaudeMessage): number | undefined => {
  // First check the raw.timestamp field (SDK source, ISO string format)
  const rawTimestamp = typeof message.raw === 'object' ? parseTimestampMs(message.raw?.timestamp) : undefined;
  if (rawTimestamp !== undefined) return rawTimestamp;

  // Fall back to message.timestamp field (may be number from Java or string from frontend)
  return parseTimestampMs(message.timestamp);
};

/**
 * Timestamp used to place a steer bubble among transcript rows.
 *
 * A live Java row predates its latest SDK block. On history reload Java
 * creates the row again, so the SDK timestamp is then the earlier one.
 */
const getSteerOrderTimestampMs = (message: ClaudeMessage): number | undefined => {
  if (message.type !== 'assistant') return getMessageTimestampMs(message);
  const created = parseTimestampMs(message.timestamp);
  const block = typeof message.raw === 'object' ? parseTimestampMs(message.raw?.timestamp) : undefined;
  if (created === undefined || block === undefined) return created ?? block;
  return Math.min(created, block);
};

export function hasCompactionInTurn(messages: ClaudeMessage[], turnId?: number): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (isCompactionRow(row) || (row.__compactClosed && (turnId == null || row.__turnId === turnId))) return true;
    if (getStreamingTurnRole(row) === 'user') break;
  }
  return false;
}

function countPromptTextsMatching(
  list: ClaudeMessage[],
  text: string,
  pendingRaw: Record<string, unknown> | null,
  hasId: boolean,
): number {
  let count = 0;
  for (const row of list) {
    if (row.type !== 'user' || isToolResultOnlyUserMessage(row) || isCompactionRow(row)
        || isSteeredUserMessage(row) || getSteerIdOfMessage(row)) continue;
    if (hasId && sameUserIdentity(pendingRaw, parseRawMessage(row.raw)) === false) continue;
    if (getUserMessageComparableContent(row) === text) count += 1;
  }
  return count;
}

function hasUnmatchedOptimisticPrompt(prev: ClaudeMessage[], rows: ClaudeMessage[]): boolean {
  const index = findLatestConversationTurnStart(prev);
  if (index < 0) return false;
  const pending = prev[index];
  if (!pending.isOptimistic || isSteerPendingMessage(pending)) return false;
  const pendingRaw = parseRawMessage(pending.raw);
  const hasId = Boolean(pendingRaw?.clientMessageId || pendingRaw?.uuid);
  if (hasId && rows.some(row =>
    row.type === 'user' && !isToolResultOnlyUserMessage(row) && !isCompactionRow(row) && !getSteerIdOfMessage(row)
      && sameUserIdentity(pendingRaw, parseRawMessage(row.raw)) === true,
  )) {
    return false;
  }
  const text = getUserMessageComparableContent(pending);
  if (!text) return hasId;
  return countPromptTextsMatching(rows, text, pendingRaw, hasId)
    < countPromptTextsMatching(prev, text, pendingRaw, hasId);
}

// A boundary followed immediately by its summary is one cut. Before the
// marker arrives, the callback has already closed the preceding assistant.
function compactionSegments(rows: readonly ClaudeMessage[], start: number) {
  const segments = [{ start, end: start, assistants: [] as number[] }];
  let segment = segments[0];
  for (let i = start; i < rows.length; i++) {
    const row = rows[i];
    if (getStreamingTurnRole(row) === 'user') break;
    if (isCompactionRow(row)) {
      if (isCompactBoundaryMessage(row) && rows[i + 1] && isCompactionRow(rows[i + 1])
          && !isCompactBoundaryMessage(rows[i + 1])) i++;
      segment = { start: i + 1, end: i + 1, assistants: [] };
      segments.push(segment);
      continue;
    }
    if (row.type === 'assistant') {
      const prior = segment.assistants.at(-1);
      if (prior != null && rows[prior].__compactClosed) {
        segment = { start: i, end: i, assistants: [] };
        segments.push(segment);
      }
      segment.assistants.push(i);
    }
    segment.end = i + 1;
  }
  return segments;
}

/** Count compaction cuts in the latest turn, returning 0 when it belongs to another turn ID. */
export function countCompactionCutsInTurn(messages: readonly ClaudeMessage[], turnId?: number): number {
  const start = findLatestConversationTurnStart(messages) + 1;
  if (turnId != null) {
    for (let i = start; i < messages.length; i++) {
      const row = messages[i];
      if (row.type === 'assistant' && row.__turnId != null && row.__turnId !== turnId) return 0;
    }
  }
  return compactionSegments(messages, start).length - 1;
}

function endsClosedSegment(rows: readonly ClaudeMessage[], end: number): boolean {
  for (let i = end - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.type === 'assistant') return row.__compactClosed === true;
    if (isCompactionRow(row) || getStreamingTurnRole(row) === 'user') return false;
  }
  return false;
}

// A prefix can end between a boundary and its summary. If only one copy
// contains the summary, compare the boundary UUIDs instead of unlike records.
function matchingMarkerEnd(
  local: ClaudeMessage[], previous: ReturnType<typeof compactionSegments>,
  snapshot: ClaudeMessage[], segments: ReturnType<typeof compactionSegments>,
) {
  const index = segments.length - 1;
  const last = snapshot.at(-1);
  if (!last || !isCompactionRow(last) || index < 1 || !previous[index]) return;
  // The boundary callback can be the only evidence of this cut, even after stop.
  // The incoming marker then consumes no local rows. Check the closed record
  // before restoring its continuation, since different prompts can share text.
  const prior = previous[index - 1];
  if (prior.end === previous[index].start) {
    const savedIndex = prior.assistants.at(-1);
    const incomingIndex = segments[index - 1].assistants.at(-1);
    if (savedIndex == null || incomingIndex == null) return;
    const closed = local[savedIndex];
    const row = snapshot[incomingIndex];
    const continuation = local[previous[index].assistants[0]];
    if (!closed.__compactClosed || closed.__turnId == null || closed.__turnId !== continuation?.__turnId) return;
    const uuid = getRawUuid(row);
    const savedUuid = getRawUuid(closed);
    if (uuid && savedUuid) return uuid === savedUuid ? prior.end : undefined;
    const text = getAssistantComparableContent(row);
    if (text !== getAssistantComparableContent(closed)) return;
    if (!text && !deepEqual(getMessageContentArray(row), getMessageContentArray(closed))) return;
    return prior.end;
  }
  const marker = isCompactBoundaryMessage(last) ? previous[index - 1].end : previous[index].start - 1;
  const saved = local[marker];
  if (!saved || !isCompactionRow(saved)) return;
  const incoming = isCompactBoundaryMessage(saved) && !isCompactBoundaryMessage(last) ? snapshot.at(-2) : last;
  if (!incoming || isCompactBoundaryMessage(saved) !== isCompactBoundaryMessage(incoming)) return;
  const uuid = getRawUuid(saved);
  const incomingUuid = getRawUuid(incoming);
  if (uuid && incomingUuid && uuid !== incomingUuid) return;
  // Un-UUID'd summaries paired with distinct boundaries still belong to different cuts.
  if (!isCompactBoundaryMessage(saved) && !isCompactBoundaryMessage(incoming)) {
    const savedBoundary = local[marker - 1];
    const incomingBoundary = snapshot.at(-2);
    if (savedBoundary && incomingBoundary && isCompactBoundaryMessage(savedBoundary) && isCompactBoundaryMessage(incomingBoundary)) {
      const savedBoundaryUuid = getRawUuid(savedBoundary);
      const incomingBoundaryUuid = getRawUuid(incomingBoundary);
      if (savedBoundaryUuid && incomingBoundaryUuid && savedBoundaryUuid !== incomingBoundaryUuid) return;
    }
  }
  return marker + 1;
}

export function reconcileCompactionRows(prev: ClaudeMessage[], rows: ClaudeMessage[], turnId: number) {
  const afterCompaction = hasCompactionInTurn(prev, turnId);
  if (!afterCompaction && (!hasCompactionInTurn(rows, turnId) || hasUnmatchedOptimisticPrompt(prev, rows))) {
    return { rows, afterCompaction };
  }
  const localPrompt = findLatestConversationTurnStart(prev);
  const prompt = findLatestConversationTurnStart(rows);
  if (afterCompaction && localPrompt >= 0 && prompt >= 0) {
    // Segment positions are relative to a prompt. A delayed prefix can end
    // several turns before the live cut, even if both prompts say "continue".
    const matched = findLocalPrompt(prev, rows[prompt], rows);
    if (matched >= 0 && matched < localPrompt) {
      let end = matched + 1;
      while (end < localPrompt && getStreamingTurnRole(prev[end]) !== 'user') end++;
      const prefix = preserveLatestMessagesOnShrink(prev.slice(0, end), rows, 'claude');
      return { rows: prefix.concat(prev.slice(end)), afterCompaction };
    }
    if (matched < 0 && !rows[prompt].isOptimistic) return { rows, afterCompaction: false };
  }
  const previous = compactionSegments(prev, localPrompt + 1);
  const incoming = compactionSegments(rows, prompt + 1);
  let next = rows;
  incoming.forEach((segment, index) => {
    const local = previous[index]?.assistants;
    segment.assistants.forEach((i, offset) => {
      const row = rows[i];
      if (row.__compactClosed) return;
      const uuid = getRawUuid(row);
      const slot = local?.[offset];
      const candidate = slot == null ? undefined : prev[slot];
      // A segment can have several persisted fragments. Only its last
      // assistant is a cut, otherwise the next replay splits every fragment.
      const lastAssistant = i === segment.assistants.at(-1);
      const sameRow = afterCompaction && candidate?.__turnId === turnId
        && (!candidate.__compactClosed || lastAssistant)
        && (!uuid || !getRawUuid(candidate) || uuid === getRawUuid(candidate));
      const closed = lastAssistant && (index < incoming.length - 1 || (sameRow && candidate.__compactClosed));
      if (!closed && (!sameRow || candidate === row)) return;
      const raw = sameRow ? mergeRawBlocksForFinalization(candidate.raw, row.raw) as ClaudeMessage['raw'] : row.raw;
      const content = sameRow && candidate.content?.startsWith(row.content ?? '') ? candidate.content : row.content;
      if (!closed && raw === row.raw && content === row.content) return;
      if (next === rows) next = rows.slice();
      next[i] = {
        ...row, raw, content,
        ...(closed ? { isStreaming: false, __compactClosed: true, __turnId: turnId } : {}),
      };
    });
  });
  // A delayed marker can occupy the array slot of an already rendered
  // continuation. Restore by segment before either full or tail reconciliation.
  const last = incoming.length - 1;
  const missing = previous[last]?.assistants[incoming[last].assistants.length];
  const continuation = missing ?? previous[last + 1]?.assistants[0];
  if (continuation != null && prev[continuation].__turnId === turnId) {
    const endsWithMarker = rows.length > 0 && isCompactionRow(rows.at(-1)!);
    const markerEnd = matchingMarkerEnd(prev, previous, rows, incoming);
    if (markerEnd != null || !endsWithMarker) {
      const sliceStart = markerEnd ?? missing ?? previous[last].end;
      // Keep tool_result rows between the last matched assistant and the restored continuation.
      let retainedPrefix: ClaudeMessage[] | undefined;
      if (!endsWithMarker && missing != null) {
        const lastIncoming = incoming[last].assistants.at(-1);
        const prevLastMatched = lastIncoming != null
          ? previous[last]?.assistants[incoming[last].assistants.length - 1]
          : undefined;
        if (lastIncoming != null && prevLastMatched != null && prevLastMatched + 1 < missing) {
          const trailingStart = lastIncoming + 1;
          const hasTrailingRows = trailingStart < incoming[last].end;
          const existingKeys = new Set<string>();
          for (let i = trailingStart; i < incoming[last].end; i++) {
            for (const key of getMessageToolEventKeys(rows[i])) existingKeys.add(key);
          }
          retainedPrefix = prev.slice(prevLastMatched + 1, missing).filter((row) => {
            if (!hasTrailingRows) return true;
            const keys = getMessageToolEventKeys(row);
            return keys.length > 0 && !keys.every(key => existingKeys.has(key));
          });
        }
      }
      next = retainedPrefix?.length
        ? next.concat(retainedPrefix, prev.slice(sliceStart))
        : next.concat(prev.slice(sliceStart));
    }
  }
  return { rows: next, afterCompaction };
}

/** Preserve the timestamp and UUID only within the same assistant segment. */
export const preserveLastAssistantIdentity = (
  prevList: ClaudeMessage[],
  nextList: ClaudeMessage[],
  findLastAssistantIndex: (messages: ClaudeMessage[]) => number,
): ClaudeMessage[] => {
  const prevAssistantIdx = findLastAssistantIndex(prevList);
  const nextAssistantIdx = findLastAssistantIndex(nextList);
  if (prevAssistantIdx < 0 || nextAssistantIdx < 0) return nextList;

  const prevAssistant = prevList[prevAssistantIdx];
  const nextAssistant = nextList[nextAssistantIdx];
  if (prevAssistant.__turnId !== nextAssistant.__turnId || prevAssistant.__compactClosed !== nextAssistant.__compactClosed) {
    return nextList;
  }
  // Without a turn ID only stabilize an in-place update. A new question
  // can arrive with its answer in the same snapshot or one snapshot earlier.
  if (prevAssistant.__turnId === undefined && (prevAssistantIdx !== nextAssistantIdx
      || findLatestConversationTurnStart(prevList) > prevAssistantIdx)) {
    return nextList;
  }
  const stabilized = preserveMessageIdentity(prevAssistant, nextAssistant);
  if (stabilized === nextAssistant) return nextList;

  const copy = [...nextList];
  copy[nextAssistantIdx] = stabilized;
  return copy;
};

/**
 * Pick the assistant text to keep when a stream ends.
 *
 * The local delta buffer is preferred when it is ahead of, or unrelated to,
 * the backend snapshot — a stale snapshot must not chop a newer suffix.
 * When the snapshot is the same text plus a tail the buffer never received,
 * the snapshot is the complete answer and wins.
 */
export const chooseEndedStreamingContent = (
  streamed: string,
  snapshot: string | undefined,
): string => {
  const pending = snapshot ?? '';
  if (!streamed) return pending;
  if (pending.startsWith(streamed) && pending.length > streamed.length) return pending;
  return streamed;
};

/**
 * When streaming is active, prevent the backend from replacing the streamed
 * content with a shorter (stale) snapshot.
 *
 * Guards both the top-level .content string AND .raw.message.content blocks:
 * - .content: protected when prev/buffered content is longer than backend's
 * - .raw blocks: text/thinking blocks are protected via mergeRawBlocksDuringStreaming
 *   regardless of .content string length, since MarkdownBlock renders from blocks.
 */
export const preserveStreamingAssistantContent = (
  prevList: ClaudeMessage[],
  nextList: ClaudeMessage[],
  isStreamingRef: MutableRefObject<boolean>,
  streamingContentRef: MutableRefObject<string>,
  findLastAssistantIndex: (messages: ClaudeMessage[]) => number,
  patchAssistantForStreaming: (msg: ClaudeMessage) => ClaudeMessage,
): ClaudeMessage[] => {
  if (!isStreamingRef.current) return nextList;

  const prevAssistantIdx = findLastAssistantIndex(prevList);
  const nextAssistantIdx = findLastAssistantIndex(nextList);
  if (prevAssistantIdx < 0 || nextAssistantIdx < 0) return nextList;

  const prevAssistant = prevList[prevAssistantIdx];
  const nextAssistant = nextList[nextAssistantIdx];
  if (prevAssistant.type !== 'assistant' || nextAssistant.type !== 'assistant') {
    return nextList;
  }
  if (isCodexMessageSnapshot(nextAssistant) || prevAssistant.__compactClosed || prevAssistant.__turnId !== nextAssistant.__turnId) {
    return nextList;
  }

  const previousContent = prevAssistant.content || '';
  const bufferedContent = streamingContentRef.current || '';
  const preferredContent =
    bufferedContent.length > previousContent.length ? bufferedContent : previousContent;
  const nextContent = nextAssistant.content || '';

  // Always protect raw blocks: text/thinking blocks use the longer value from prev,
  // structural blocks (tool_use etc.) always come from backend.
  const mergedRaw = mergeRawBlocksDuringStreaming(prevAssistant.raw, nextAssistant.raw);
  const rawChanged = mergedRaw !== nextAssistant.raw;

  if (!preferredContent || preferredContent.length <= nextContent.length) {
    // Content string doesn't need protection, but raw blocks might still be stale
    if (!rawChanged) return nextList;
    const copy = [...nextList];
    copy[nextAssistantIdx] = { ...nextAssistant, raw: mergedRaw as ClaudeMessage['raw'] };
    return copy;
  }

  const copy = [...nextList];
  // Carry the known live prefix into the block reconciler when a snapshot lags.
  copy[nextAssistantIdx] = patchAssistantForStreaming({
    ...nextAssistant,
    content: preferredContent,
    raw: mergedRaw as ClaudeMessage['raw'],
    isStreaming: true,
  });
  return copy;
};

const getMessageContentArray = (message: ClaudeMessage): ClaudeContentOrResultBlock[] => {
  const content = getRawBlocks(parseRawMessage(message.raw));
  return content.filter((entry): entry is ClaudeContentOrResultBlock => Boolean(entry) && typeof entry === 'object');
};

const getToolEventKey = (block: ClaudeContentOrResultBlock): string | null => {
  if (block.type === 'tool_use' && typeof block.id === 'string' && block.id) {
    return `tool_use:${block.id}`;
  }
  if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
    return `tool_result:${block.tool_use_id}`;
  }
  return null;
};

const getMessageToolEventKeys = (message: ClaudeMessage): string[] => {
  const keys = new Set<string>();
  for (const block of getMessageContentArray(message)) {
    const key = getToolEventKey(block);
    if (key) {
      keys.add(key);
    }
  }
  return [...keys];
};

const isToolOnlyMessage = (message: ClaudeMessage): boolean => {
  if (typeof message.content === 'string' && message.content.trim()) {
    return false;
  }
  const blocks = getMessageContentArray(message);
  return blocks.length > 0 && blocks.every((block) => block.type === 'tool_use' || block.type === 'tool_result');
};

export const stripDuplicateTrailingToolMessages = (
  nextList: ClaudeMessage[],
  provider: string,
): ClaudeMessage[] => {
  if (provider !== 'codex') return nextList;
  if (nextList.length === 0 || !isToolOnlyMessage(nextList[nextList.length - 1])) return nextList;

  // Pre-compute keys per message once, then use a reference-count map so we
  // can walk backwards from the tail in O(n) total instead of rebuilding a
  // Set on every iteration.
  const allKeys = nextList.map((msg) => getMessageToolEventKeys(msg));
  const keyCounts = new Map<string, number>();
  for (const keys of allKeys) {
    for (const key of keys) {
      keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
    }
  }

  let endIndex = nextList.length;
  while (endIndex > 0) {
    const lastMessage = nextList[endIndex - 1];
    if (endIndex < nextList.length && !isToolOnlyMessage(lastMessage)) break;

    const candidateKeys = allKeys[endIndex - 1];
    if (candidateKeys.length === 0) break;

    // A key is duplicated if it appears more than once across all remaining messages.
    if (!candidateKeys.every((key) => (keyCounts.get(key) ?? 0) > 1)) {
      break;
    }

    // Decrement counts for the removed message's keys.
    for (const key of candidateKeys) {
      const count = keyCounts.get(key) ?? 0;
      if (count <= 1) {
        keyCounts.delete(key);
      } else {
        keyCounts.set(key, count - 1);
      }
    }

    endIndex--;
  }

  return endIndex === nextList.length ? nextList : nextList.slice(0, endIndex);
};

const countUserTexts = (list: ClaudeMessage[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const msg of list) {
    if (msg.type !== 'user') continue;
    const text = getUserMessageComparableContent(msg);
    if (text || isPlainUserRow(msg)) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return counts;
};

/** Locate the snapshot's last prompt even when earlier assistant rows were coalesced.
 * IDs survive compaction. Without one, a lagging prefix contains the first N
 * occurrences of a repeated prompt, leaving later sends in the local suffix.
 */
const findLocalPrompt = (
  previous: ClaudeMessage[],
  prompt: ClaudeMessage,
  snapshot: ClaudeMessage[],
): number => {
  const raw = parseRawMessage(prompt.raw);
  if (prompt.isOptimistic || raw?.isCompactSummary) return -1;
  const latest = findLatestConversationTurnStart(previous);
  if (latest < 0) return -1;
  if (sameUserIdentity(raw, parseRawMessage(previous[latest].raw))) return latest;
  const text = getUserMessageComparableContent(prompt);
  let remaining = countPromptTextsMatching(snapshot, text, raw, false);
  let byOccurrence = -1;
  for (let i = 0; i <= latest; i++) {
    const candidate = previous[i];
    if (!isPlainUserRow(candidate)) continue;
    const identity = sameUserIdentity(raw, parseRawMessage(candidate.raw));
    if (identity) return i;
    if (remaining === 0 || getUserMessageComparableContent(candidate) !== text) continue;
    remaining--;
    if (remaining === 0 && identity === undefined) byOccurrence = i;
  }
  return byOccurrence;
};

/** Only advance past complete plain-text fragments covered by the merged reply. */
const endOfMergedReply = (local: ClaudeMessage[], start: number, reply: ClaudeMessage): number => {
  const plainText = (m: ClaudeMessage) => m.type === 'assistant' && !m.isStreaming
    && getMessageContentArray(m).every(b => b.type === 'text') ? m.content : undefined;
  const text = plainText(reply);
  if (!text) return start;
  let offset = 0;
  for (let i = start; i < local.length; i++) {
    const part = plainText(local[i]);
    if (!part || !text.startsWith(part, offset)) break;
    offset += part.length;
    if (offset === text.length) return i + 1;
  }
  return start;
};

/** A coalesced turn may include a call before its result has reached history.
 * Keep only results whose call is still in that turn, before the next prompt.
 */
const restorePreviousToolResults = (
  local: ClaudeMessage[], localPrompt: number, snapshot: ClaudeMessage[], prompt: number,
): ClaudeMessage[] => {
  if (prompt <= 0 || localPrompt <= prompt) return snapshot;
  const events = new Set<string>();
  for (let i = prompt - 1; i >= 0; i--) {
    const msg = snapshot[i];
    if (msg.type === 'user' && !isToolResultOnlyUserMessage(msg)) break;
    for (const key of getMessageToolEventKeys(msg)) events.add(key);
  }
  if (events.size === 0) return snapshot;
  const missing: ClaudeMessage[] = [];
  for (let i = localPrompt - 1; i >= 0; i--) {
    const msg = local[i];
    if (msg.type !== 'user') continue;
    if (!isToolResultOnlyUserMessage(msg)) break;
    const blocks = getMessageContentArray(msg);
    if (blocks.length && blocks.every(b => b.type === 'tool_result' && b.tool_use_id
        && events.has(`tool_use:${b.tool_use_id}`) && !events.has(`tool_result:${b.tool_use_id}`))) {
      missing.push(msg);
    }
  }
  return missing.length
    ? [...snapshot.slice(0, prompt), ...missing.reverse(), ...snapshot.slice(prompt)]
    : snapshot;
};

// Follow the same identity rules as onInterTurnMessage. One SDK message can
// span several records, and separate replies can have identical text.
function assistantRecordKeys(row: ClaudeMessage): string[] {
  const raw = parseRawMessage(row.raw);
  const id = (raw?.message as { id?: unknown } | undefined)?.id;
  const keys: string[] = [];
  if (typeof raw?.uuid === 'string' && raw.uuid) keys.push(`uuid:${raw.uuid}`);
  if (typeof id === 'string' && id) keys.push(`message:${id}`);
  return keys;
}

/** A partial compacted turn must match its marker or tool result before restoring a reply. */
export function endsAtCompactionMarkerOrResult(rows: ClaudeMessage[]): boolean {
  const last = rows.at(-1);
  return !!last && (isCompactionRow(last) || (isToolResultOnlyUserMessage(last) && hasCompactionInTurn(rows)));
}

/** Find the local end of a compacted prefix even when earlier rows split or coalesced. */
function compactedPrefixEnd(local: ClaudeMessage[], start: number, snapshot: ClaudeMessage[], prompt: number) {
  const segments = compactionSegments(snapshot, prompt + 1);
  const last = snapshot.at(-1)!;
  const incoming = segments.at(-1)!;
  const previous = compactionSegments(local, start);
  if (segments.length === 1 && previous.length === 1) return;
  const segment = previous[segments.length - 1];
  if (!segment) return;
  if (isCompactionRow(last)) return matchingMarkerEnd(local, previous, snapshot, segments);
  if (isToolResultOnlyUserMessage(last)) {
    // A split earlier in history can make a partial snapshot longer than
    // the local transcript. Locate its final result by call ID, not position.
    const keys = getMessageToolEventKeys(last);
    if (!keys.length) return;
    for (let i = segment.start; i < segment.end; i++) {
      if (!isToolResultOnlyUserMessage(local[i])) continue;
      const saved = getMessageToolEventKeys(local[i]);
      if (keys.length === saved.length && keys.every(key => saved.includes(key))) return i + 1;
    }
    return;
  }
  if (last.type !== 'assistant') return;
  const uuid = getRawUuid(last);
  const match = uuid ? segment.assistants.find(i => getRawUuid(local[i]) === uuid) : undefined;
  if (match != null && match + 1 === segment.end) return segment.end;
  // A merged row may inherit its first fragment's UUID. Count the other
  // fragments only when the complete segment contains the same plain text.
  const plain = (rows: ClaudeMessage[], from: number, to: number) => {
    let text = '';
    for (let i = from; i < to; i++) {
      const row = rows[i];
      if (row.type !== 'assistant' || !row.content || getMessageContentArray(row).some(b => b.type !== 'text')) return;
      text += row.content;
    }
    return text;
  };
  const text = plain(snapshot, incoming.start, incoming.end);
  if (text && text === plain(local, segment.start, segment.end)) return segment.end;
  // Without a UUID, match a closed segment carrying non-text blocks (tool_use, thinking) directly.
  if (!uuid && endsClosedSegment(local, segment.end)
      && segment.end - segment.start === incoming.end - incoming.start) {
    let matches = true;
    for (let offset = 0; offset < incoming.end - incoming.start; offset++) {
      const incomingRow = snapshot[incoming.start + offset];
      const localRow = local[segment.start + offset];
      if (incomingRow.type !== localRow.type || getRawUuid(incomingRow) || getRawUuid(localRow)) {
        matches = false;
        break;
      }
      if (incomingRow.type === 'assistant') {
        if (getAssistantComparableContent(incomingRow) !== getAssistantComparableContent(localRow)
            || !deepEqual(getMessageContentArray(incomingRow), getMessageContentArray(localRow))) {
          matches = false;
          break;
        }
      } else if (incomingRow !== localRow) {
        const incomingBlocks = getMessageContentArray(incomingRow);
        const localBlocks = getMessageContentArray(localRow);
        const sameNonAssistant = (incomingRow.content ?? '') === (localRow.content ?? '')
          && (incomingBlocks.length || localBlocks.length
            ? deepEqual(incomingBlocks, localBlocks)
            : deepEqual(incomingRow.raw, localRow.raw));
        if (!sameNonAssistant) {
          matches = false;
          break;
        }
      }
    }
    if (matches) return segment.end;
  }
  return match == null ? undefined : match + 1;
}

/**
 * When backend snapshots briefly shrink (e.g., Codex compaction or Claude
 * conversation summarization), preserve the newest in-memory turn locally
 * until the backend catches up, instead of wiping it from the UI.
 *
 * KEY FIX: Applies to all providers (not just Codex), and filters out
 * optimistic messages if nextList already contains a matching user message.
 * This prevents duplicate display after compact operation.
 */
export const preserveLatestMessagesOnShrink = (
  prevList: ClaudeMessage[],
  nextList: ClaudeMessage[],
  provider: string,
): ClaudeMessage[] => {
  if (!prevList.length || !nextList.length) return nextList;
  // Splitting earlier fragments can increase the row count of a stale prefix.
  const shorter = nextList.length < prevList.length;
  if (!shorter && (provider !== 'claude'
      || (!hasCompactionInTurn(nextList) && !hasCompactionInTurn(prevList)))) return nextList;

  const promptIndex = findLatestConversationTurnStart(nextList);
  const localPromptIndex = promptIndex < 0 ? -1
    : findLocalPrompt(prevList, nextList[promptIndex], nextList);
  // A different prompt can legitimately have a shorter transcript. Its
  // assistant must not inherit the previous prompt's cut or continuation.
  if (provider === 'claude' && promptIndex >= 0 && localPromptIndex < 0
      && !nextList[promptIndex].isOptimistic && hasCompactionInTurn(prevList)) return nextList;
  // A positional slice alone can start inside an already merged reply, or
  // at an earlier send with the same text as the missing one.
  let localStart = localPromptIndex + 1;
  const compactEnd = provider === 'claude' && localPromptIndex >= 0
    ? compactedPrefixEnd(prevList, localStart, nextList, promptIndex) : undefined;
  if (!shorter && compactEnd == null) return nextList;
  let result = restorePreviousToolResults(prevList, localPromptIndex, nextList, promptIndex);
  // A positional slice can attach another tool call's answer to an unmatched record.
  if (provider === 'claude' && localPromptIndex >= 0 && compactEnd == null
      && endsAtCompactionMarkerOrResult(nextList)) {
    return result;
  }
  if (compactEnd == null && localPromptIndex >= 0 && promptIndex === nextList.length - 2) {
    localStart = endOfMergedReply(prevList, localStart, nextList[promptIndex + 1]);
  } else if (compactEnd == null && localPromptIndex >= 0 && promptIndex < nextList.length - 2) {
    // Tool rows can sit between the prompt and the merged reply; find the local fragments
    // that compose it within the same turn, so they are not kept as a tail beside it.
    const reply = nextList[nextList.length - 1];
    for (let i = localStart; i < prevList.length; i++) {
      const msg = prevList[i];
      if (msg.type === 'user' && !isToolResultOnlyUserMessage(msg)) break;
      const end = endOfMergedReply(prevList, i, reply);
      if (end > i) {
        localStart = end;
        break;
      }
    }
  }
  const preservedTail = prevList.slice(compactEnd ?? Math.max(nextList.length, localStart));
  if (preservedTail.length === 0) return result;

  // Check if the preserved tail contains streaming/recent assistant messages
  const hasStreamingTail = preservedTail.some((msg) => msg.type === 'assistant' && (msg.isStreaming || !!msg.__turnId));
  const hasUserTail = preservedTail.some((msg) => msg.type === 'user');

  // Restored replies have no turn stamp. The cut may be on either side of a summary-less boundary.
  const last = nextList[nextList.length - 1];
  const awaitingReply = localPromptIndex >= 0
    && (compactEnd != null || last.type === 'user' || isCompactionRow(last) || isCompactionRow(preservedTail[0]))
    && preservedTail.some(msg => msg.type === 'assistant');
  if (provider !== 'codex' && !hasStreamingTail && !hasUserTail && !awaitingReply) {
    return result;
  }

  // FIX: Filter out messages from preservedTail that nextList already contains,
  // to avoid duplicate display when a shorter snapshot (compact / background
  // reload) still carries its own copy of the tail turn.
  const resultUserTextCounts = countUserTexts(nextList);
  const prevUserTextCounts = countUserTexts(prevList);
  const snapshotPrompts = localPromptIndex < 0 && hasUserTail ? indexUserMessages(nextList, true) : undefined;
  const nextListUsersByText = new Map<string, ReturnType<typeof parseRawMessage>[]>();
  const nextListAssistantTurnIds = new Set<number>();
  const nextListAssistantTexts = new Set<string>();
  // Closed rows never match the live continuation they split from.
  const closedAssistantMatches = new Set<number | string>();
  const resetAssistantMatches = () => {
    nextListAssistantTexts.clear();
    nextListAssistantTurnIds.clear();
    closedAssistantMatches.clear();
  };
  const records = preservedTail.some(msg => msg.__interTurn) ? new Set<string>() : undefined;
  const toolEvents = new Map<string, number>();
  // Assistant text is a weak identity — two distinct turns can share short text like "Done." or
  // "ok". Only treat a text match as a duplicate within a recency window at the END of nextList,
  // where a genuinely re-appended tail turn would live; otherwise an older turn with identical
  // text could cause the newest turn to be dropped. Turn ids are exact and collected unbounded.
  const assistantTextWindowStart = Math.max(
    localPromptIndex >= 0 ? promptIndex + 1 : 0,
    nextList.length - (preservedTail.length + 2),
  );
  for (let i = 0; i < nextList.length; i++) {
    const msg = nextList[i];
    if (snapshotPrompts && isPlainUserRow(msg)) {
      const raw = parseRawMessage(msg.raw);
      const text = getUserMessageComparableContent(msg);
      const matchingText = nextListUsersByText.get(text);
      if (matchingText) matchingText.push(raw);
      else nextListUsersByText.set(text, [raw]);
    }
    // A repeated answer after a steer or compaction is a separate segment even
    // though both segments share the same conversation turn.
    if (isCompactionRow(msg) || getSteerIdOfMessage(msg) || isSteeredUserMessage(msg)) {
      resetAssistantMatches();
    }
    if (i > promptIndex) {
      for (const key of getMessageToolEventKeys(msg)) toolEvents.set(key, i + result.length - nextList.length);
    }
    if (msg.type === 'assistant') {
      if (records) for (const key of assistantRecordKeys(msg)) records.add(key);
      // Keep closed pre-compaction segments isolated from post-compaction rows even before the boundary row arrives.
      if (msg.__compactClosed) {
        if (typeof msg.__turnId === 'number' && msg.__turnId > 0) closedAssistantMatches.add(msg.__turnId);
        if (i >= assistantTextWindowStart) {
          const text = getAssistantComparableContent(msg);
          if (text) closedAssistantMatches.add(text);
        }
      } else {
        if (typeof msg.__turnId === 'number' && msg.__turnId > 0) nextListAssistantTurnIds.add(msg.__turnId);
        if (i >= assistantTextWindowStart) {
          const text = getAssistantComparableContent(msg);
          if (text) nextListAssistantTexts.add(text);
        }
      }
    }
  }

  // When nextList ends at a segment that prevList already closed, preservedTail
  // starts after the cut even if trailing tool results sit before the marker row.
  if (compactEnd != null && endsClosedSegment(prevList, compactEnd)) {
    resetAssistantMatches();
  }

  const filteredTail = preservedTail.filter((msg) => {
    // The cut can be in the retained suffix instead of the incoming prefix.
    if (isCompactionRow(msg)) resetAssistantMatches();
    // One turn can contain several calls with the same label and turn id.
    // Key pure event rows by the call or result they represent.
    const keys = getMessageToolEventKeys(msg);
    if (keys.length) {
      if (!keys.every(key => toolEvents.has(key))) return true;
      if (getMessageContentArray(msg).every(b => getToolEventKey(b) !== null)) {
        // A tool-only raw block can still have visible top-level text.
        const index = toolEvents.get(keys[0]);
        if (index !== undefined && msg.type === 'assistant' && msg.content && !getAssistantComparableContent(result[index])) {
          if (result === nextList) result = [...nextList];
          result[index] = { ...result[index], content: msg.content };
        }
        return false;
      }
    }
    // A matched snapshot prompt already accounts for every earlier send.
    // Only an unanchored slice can still contain the snapshot's own prompt.
    if (msg.type === 'user') {
      const plainUser = isPlainUserRow(msg);
      const text = getUserMessageComparableContent(msg);
      let useOccurrenceCounts = plainUser ? localPromptIndex < 0 : !!text;
      if (plainUser && snapshotPrompts) {
        const raw = parseRawMessage(msg.raw);
        if (hasPromptIdentity(snapshotPrompts, raw)) return false;
        if (raw?.clientMessageId || raw?.uuid) {
          useOccurrenceCounts = nextListUsersByText.get(text)?.some(
            candidate => sameUserIdentity(raw, candidate) === undefined,
          ) ?? false;
        }
      }
      if (useOccurrenceCounts) {
        const kept = resultUserTextCounts.get(text) ?? 0;
        if (kept >= (prevUserTextCounts.get(text) ?? 0)) return false;
        resultUserTextCounts.set(text, kept + 1);
      }
      // A later turn can legitimately repeat the exact same answer.
      if (!isToolResultOnlyUserMessage(msg)) {
        nextListAssistantTexts.clear();
        closedAssistantMatches.clear();
        toolEvents.clear();
        if (getSteerIdOfMessage(msg) || isSteeredUserMessage(msg)) {
          nextListAssistantTurnIds.clear();
        }
      }
      return true;
    }
    // Don't re-append an assistant turn the snapshot already contains. A
    // finalized streaming bubble keeps its __turnId for the merge-guard window,
    // so hasStreamingTail pulls it into the preserved tail even though the same
    // turn is already present in the (shorter) snapshot. Re-appending it renders
    // the answer twice, and the __turnId merge-guard then refuses to collapse the
    // two — so drop it here, matched by turn id or by identical text.
    if (msg.type === 'assistant') {
      if (msg.__interTurn && records?.size) {
        const ids = assistantRecordKeys(msg);
        if (ids.length) return !ids.some(id => records.has(id));
      }
      const closed = msg.__compactClosed;
      if (typeof msg.__turnId === 'number' && msg.__turnId > 0
          && (closed ? closedAssistantMatches.has(msg.__turnId) : nextListAssistantTurnIds.has(msg.__turnId))) {
        return false;
      }
      const text = getAssistantComparableContent(msg);
      return !text || !(closed ? closedAssistantMatches.has(text) : nextListAssistantTexts.has(text));
    }
    // Preserve all other message types (tool results, notifications, …).
    return true;
  });

  if (filteredTail.length === 0) return result;
  return [...result, ...filteredTail];
};

// ---------------------------------------------------------------------------
// Streaming assistant preservation
// ---------------------------------------------------------------------------

/**
 * Ensure a streaming assistant message is not lost when updateMessages replaces
 * the entire message list.  Returns the (possibly amended) result list and the
 * index of the streaming assistant inside it.
 *
 * The function has two paths:
 * 1. Primary — refs are valid (normal streaming).
 * 2. Fallback — refs already cleared (race condition). Uses message-level
 *    `isStreaming` + `__turnId` markers to recover.
 */
export const ensureStreamingAssistantInList = (
  prevList: ClaudeMessage[],
  resultList: ClaudeMessage[],
  isStreaming: boolean,
  streamingTurnId: number,
): { list: ClaudeMessage[]; streamingIndex: number } => {
  // Primary path: refs are still valid
  if (isStreaming && streamingTurnId > 0) {
    let streamingAssistant: ClaudeMessage | undefined;
    for (let i = prevList.length - 1; i >= 0; i--) {
      if (prevList[i].__turnId === streamingTurnId && prevList[i].type === 'assistant') {
        const candidate = prevList[i];
        const candidateUuid = getRawUuid(candidate);
        const slotRow = resultList[i];
        const slotClosed = slotRow?.__compactClosed && slotRow.__turnId === streamingTurnId
          && (!candidateUuid || !getRawUuid(slotRow) || candidateUuid === getRawUuid(slotRow));
        // A structural snapshot can precede its boundary callback. Never
        // re-append a closed row or the placeholder replaced by the boundary.
        if (candidate.__compactClosed || slotClosed) break;
        const gainedCompaction = countCompactionCutsInTurn(resultList, streamingTurnId)
          > countCompactionCutsInTurn(prevList, streamingTurnId);
        if (gainedCompaction) {
          if (!candidate.content && !getMessageContentArray(candidate).length) break;
          const candidateText = getAssistantComparableContent(candidate);
          const matchedClosed = resultList.some((row) => {
            if (row.type !== 'assistant' || !row.__compactClosed || row.__turnId !== streamingTurnId) return false;
            const rowUuid = getRawUuid(row);
            if (candidateUuid && rowUuid) return candidateUuid === rowUuid;
            return getAssistantComparableContent(row) === candidateText
              && deepEqual(getMessageContentArray(row), getMessageContentArray(candidate));
          });
          if (matchedClosed) break;
        }
        streamingAssistant = candidate;
        break;
      }
    }

    // Match the current turn's assistant already in the snapshot. Prefer the exact turn-id match;
    // fall back to a text match only near the end of the list (the backend's persisted copy carries
    // no __turnId). Identical text before the current prompt belongs to an earlier reply.
    const streamingText = streamingAssistant ? getAssistantComparableContent(streamingAssistant) : '';
    let existingIdx = resultList.findIndex(
      (m) => m.type === 'assistant' && m.__turnId === streamingTurnId && m.__compactClosed !== true,
    );
    if (existingIdx < 0 && streamingText) {
      const candidate = findStreamingAssistantIndex(resultList);
      if (candidate >= 0 && resultList[candidate].__turnId == null
          && getAssistantComparableContent(resultList[candidate]) === streamingText) {
        existingIdx = candidate;
      }
    }
    if (existingIdx >= 0) {
      return { list: resultList, streamingIndex: existingIdx };
    }

    if (streamingAssistant) {
      const result = [...resultList, streamingAssistant];
      return { list: result, streamingIndex: result.length - 1 };
    }

    return { list: resultList, streamingIndex: -1 };
  }

  // Fallback path: refs already cleared (race condition).
  // Only consider the most recent streaming assistant in prevList.
  for (let i = prevList.length - 1; i >= 0; i--) {
    const msg = prevList[i];
    if (msg.type === 'assistant' && msg.isStreaming && msg.__turnId && msg.__turnId > 0) {
      const msgText = getAssistantComparableContent(msg);
      const textWindowStart = Math.max(0, resultList.length - 3);
      const alreadyPresent = resultList.some((m, idx) => {
        if (m.type !== 'assistant') return false;
        if (m.__turnId === msg.__turnId) return true;
        if (msg.timestamp && m.timestamp === msg.timestamp) return true;
        // Backend copy carries a fresh timestamp and no __turnId — match by text so the finalized
        // bubble is not appended on top of its persisted copy, but only near the tail so an older
        // identical-text turn can't suppress recovery of the current one.
        if (msgText && idx >= textWindowStart && getAssistantComparableContent(m) === msgText) return true;
        return false;
      });
      const assistantAlreadyAtOrAfterPosition =
        i < resultList.length && resultList.slice(i).some((m) => m.type === 'assistant');

      if (!alreadyPresent && !assistantAlreadyAtOrAfterPosition) {
        const result = [...resultList, msg];
        return { list: result, streamingIndex: result.length - 1 };
      }
      // Already in resultList — no recovery needed
      break;
    }
  }

  return { list: resultList, streamingIndex: -1 };
};

// ---------------------------------------------------------------------------
// Re-export ClaudeRawMessage so callers can use it without an extra import
// ---------------------------------------------------------------------------
export type { ClaudeRawMessage };
