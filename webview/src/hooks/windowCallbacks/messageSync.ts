/**
 * messageSync.ts
 *
 * Pure utility functions for message identity preservation, optimistic message
 * handling, and streaming content repair.  These functions have no React state
 * dependencies and receive everything they need via parameters.
 */

import type { MutableRefObject } from 'react';
import type { ClaudeContentOrResultBlock, ClaudeMessage, ClaudeRawMessage } from '../../types';
import { findLatestConversationTurnStart, isToolResultOnlyUserMessage } from '../../utils/turnScope';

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

/** A missing identity allows text fallback. A conflicting one rules it out. */
const sameUserIdentity = (
  a: Record<string, unknown> | null,
  b: Record<string, unknown> | null,
): boolean | undefined => {
  for (const key of ['clientMessageId', 'uuid']) {
    const left = a?.[key];
    const right = b?.[key];
    if (typeof left === 'string' && left && typeof right === 'string' && right) return left === right;
  }
  return undefined;
};

/** Keep a pending send until its confirmation arrives, including local file attachments. */
export const appendOptimisticMessageIfMissing = (
  prevList: ClaudeMessage[],
  nextList: ClaudeMessage[],
): ClaudeMessage[] => {
  const pending = prevList.at(-1);
  if (!pending?.isOptimistic || nextList.at(-1) === pending) return nextList;

  const pendingRaw = parseRawMessage(pending.raw);
  const text = getUserMessageComparableContent(pending);
  let matchedIndex = -1;
  for (let i = nextList.length - 1; i >= 0; i--) {
    const candidate = nextList[i];
    if (candidate.type !== 'user' || isToolResultOnlyUserMessage(candidate)) continue;
    const identity = sameUserIdentity(pendingRaw, parseRawMessage(candidate.raw));
    if (identity) {
      matchedIndex = i;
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
  if (matchedIndex < 0) return [...nextList, pending];

  const confirmed = nextList[matchedIndex];
  const raw = parseRawMessage(confirmed.raw);
  // A replay of an earlier send cannot confirm the pending one, even if
  // the provider doesn't echo clientMessageId on this path.
  if (sameUserIdentity(pendingRaw, raw) === undefined && (raw?.uuid || raw?.clientMessageId)
      && prevList.some(m => m !== pending && m.type === 'user' && sameUserIdentity(parseRawMessage(m.raw), raw))) {
    return [...nextList, pending];
  }

  const attachments = getRawBlocks(pendingRaw).filter(block =>
    block && typeof block === 'object' && 'type' in block && block.type === 'attachment');
  if (attachments.length === 0) return nextList;

  const content = getRawBlocks(raw);
  const existing = new Set(content.map(structuralBlockKey));
  const missing = attachments.filter(block => {
    const key = structuralBlockKey(block);
    return !key || !existing.has(key);
  });
  if (missing.length === 0) return nextList;
  const shape = raw && Array.isArray(raw.content) ? raw : { message: {}, ...raw };
  const merged = setRawBlocks(shape, [...missing, ...content]);
  const result = [...nextList];
  result[matchedIndex] = { ...confirmed, raw: merged };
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
 * Extract timestamp from a message, handling both formats:
 * - Java Message.timestamp: number (milliseconds)
 * - SDK message.raw.timestamp: string (ISO format)
 *
 * Returns milliseconds since epoch for consistent comparison.
 */
export const getMessageTimestampMs = (message: ClaudeMessage): number | undefined => {
  // First check the raw.timestamp field (SDK source, ISO string format)
  const rawTimestamp = (message.raw as any)?.timestamp;
  if (rawTimestamp != null) {
    if (typeof rawTimestamp === 'string') {
      const parsed = new Date(rawTimestamp).getTime();
      if (Number.isFinite(parsed)) return parsed;
    } else if (typeof rawTimestamp === 'number' && Number.isFinite(rawTimestamp)) {
      // Raw timestamp might already be milliseconds (numeric)
      return rawTimestamp;
    }
  }

  // Fall back to message.timestamp field (may be number from Java or string from frontend)
  const timestamp = message.timestamp;
  if (timestamp != null) {
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
      return timestamp;
    } else if (typeof timestamp === 'string') {
      const parsed = new Date(timestamp).getTime();
      if (Number.isFinite(parsed)) return parsed;
    }
  }

  return undefined;
};

/**
 * Preserve the identity (timestamp / uuid) of the last assistant message
 * across list updates.
 */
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
  // Guard: do not merge identity across different streaming turns
  // Block when either side has __turnId and they differ
  if ((prevAssistant.__turnId !== undefined || nextAssistant.__turnId !== undefined) &&
      prevAssistant.__turnId !== nextAssistant.__turnId) {
    return nextList;
  }
  const stabilized = preserveMessageIdentity(prevAssistant, nextAssistant);
  if (stabilized === nextAssistant) return nextList;

  const copy = [...nextList];
  copy[nextAssistantIdx] = stabilized;
  return copy;
};

// ---------------------------------------------------------------------------
// Raw blocks merging during streaming
// ---------------------------------------------------------------------------

const isTextLikeBlock = (block: unknown): block is Record<string, unknown> => {
  if (!block || typeof block !== 'object') return false;
  const t = (block as Record<string, unknown>).type;
  return t === 'text' || t === 'thinking';
};

const getTextLikeLength = (block: Record<string, unknown>): number => {
  if (block.type === 'text') return typeof block.text === 'string' ? block.text.length : 0;
  if (block.type === 'thinking') {
    const t = typeof block.thinking === 'string' ? block.thinking : typeof block.text === 'string' ? block.text : '';
    return t.length;
  }
  return 0;
};

const getTextLikeContent = (block: Record<string, unknown>): string => {
  if (block.type === 'text') return typeof block.text === 'string' ? block.text : '';
  if (block.type === 'thinking') {
    return typeof block.thinking === 'string' ? block.thinking : typeof block.text === 'string' ? block.text : '';
  }
  return '';
};

/**
 * Merge raw message blocks during active streaming so that the frontend's
 * accumulated segment text/thinking always wins over a stale backend snapshot,
 * while structural blocks (tool_use, tool_result, image, attachment) are
 * always taken from the backend (authoritative source for message structure).
 *
 * Match text and thinking separately so reordering the two types cannot leak
 * reasoning into visible text or discard a newer streamed suffix.
 *
 * Returns nextRaw unchanged (same reference) when no block needs protecting.
 */
export const mergeRawBlocksDuringStreaming = (
  prevRaw: unknown,
  nextRaw: unknown,
): unknown => {
  if (!prevRaw || typeof prevRaw !== 'object') return nextRaw;
  if (!nextRaw || typeof nextRaw !== 'object') return nextRaw;

  const prevObj = prevRaw as Record<string, unknown>;
  const nextObj = nextRaw as Record<string, unknown>;

  const prevMsg = prevObj.message as Record<string, unknown> | undefined;
  const nextMsg = nextObj.message as Record<string, unknown> | undefined;

  const prevBlocks: unknown[] = Array.isArray(prevMsg?.content)
    ? (prevMsg.content as unknown[])
    : Array.isArray(prevObj.content)
      ? (prevObj.content as unknown[])
      : [];

  const nextBlocks: unknown[] = Array.isArray(nextMsg?.content)
    ? (nextMsg.content as unknown[])
    : Array.isArray(nextObj.content)
      ? (nextObj.content as unknown[])
      : [];

  if (nextBlocks.length === 0) return nextRaw;

  const previousText = prevBlocks.filter((block) => isTextLikeBlock(block) && block.type === 'text');
  const previousThinking = prevBlocks.filter((block) => isTextLikeBlock(block) && block.type === 'thinking');
  let textIndex = 0;
  let thinkingIndex = 0;
  let changed = false;

  const mergedBlocks = nextBlocks.map((nextBlock) => {
    if (!isTextLikeBlock(nextBlock)) return nextBlock;

    const prevBlock = (nextBlock.type === 'text'
      ? previousText[textIndex++]
      : previousThinking[thinkingIndex++]) as Record<string, unknown> | undefined;

    if (!prevBlock) return nextBlock;

    const prevLen = getTextLikeLength(prevBlock);
    const nextLen = getTextLikeLength(nextBlock);
    if (prevLen <= nextLen) return nextBlock; // next is at least as long — keep it

    // prev is longer. Only let prev win when it is a prefix-extension of next
    // (prev starts with next: the same segment, grown further on the frontend).
    // When prev and next are unrelated content they belong to DIFFERENT segments —
    // e.g. a new post-tool_use assistant turn whose last block is shorter than the
    // previous turn's. Taking prev there would overwrite the new turn's text with
    // the old turn's, the "dedup merged into the wrong part" symptom seen when
    // several tabs stream concurrently and EDT coalescing delays the __turnId
    // commit that normally guards this path. Keep next instead. MarkdownBlock
    // renders from these raw blocks, so this guard directly protects the UI.
    const prevContent = getTextLikeContent(prevBlock);
    const nextContent = getTextLikeContent(nextBlock);
    // An empty next is a backend snapshot lagging to an empty block while the
    // frontend already accumulated content - the same segment, just behind - so
    // let prev fill it ("" is a prefix of every string, which the startsWith
    // check below already honours). Only NON-empty, non-prefix next belongs to a
    // different segment and must be kept as-is.
    if (nextContent && !prevContent.startsWith(nextContent)) {
      return nextBlock; // unrelated non-empty content - do not cross-merge segments
    }
    changed = true;
    if (nextBlock.type === 'thinking') {
      return { ...nextBlock, thinking: prevContent, text: prevContent };
    }
    return { ...nextBlock, text: prevContent };
  });

  if (!changed) return nextRaw;

  return setRawBlocks(nextObj, mergedBlocks);
};

/** Structural types mirrored by Java's MessageStructure. */
export const STRUCTURAL_BLOCK_TYPES = ['tool_use', 'tool_result', 'attachment', 'image'] as const;

/**
 * Return the identity of a structural block, or null when the block carries no
 * structure (text/thinking) or cannot be identified. Structural identity — never
 * payload — is what lets a lagging snapshot be compared against the blocks the
 * UI already holds.
 *
 * Java mirrors these rules in MessageStructure.structuralBlockKey; keep the two
 * in step via STRUCTURAL_BLOCK_TYPES above.
 */
const structuralBlockKey = (block: unknown): string | null => {
  if (!block || typeof block !== 'object') return null;
  const candidate = block as Record<string, unknown>;
  const type = candidate.type;
  if (type === 'tool_use' && typeof candidate.id === 'string' && candidate.id) {
    return `tool_use:${candidate.id}`;
  }
  if (type === 'tool_result'
    && typeof candidate.tool_use_id === 'string' && candidate.tool_use_id) {
    return `tool_result:${candidate.tool_use_id}`;
  }
  if (type === 'attachment' && typeof candidate.fileName === 'string' && candidate.fileName) {
    return `attachment:${candidate.fileName}`;
  }
  if (type === 'image' && typeof candidate.src === 'string' && candidate.src) {
    return `image:${candidate.src}`;
  }
  return null;
};

/**
 * Normalize a raw message that may arrive as an object or as a JSON string.
 * Returns null when it is neither, or when the string does not parse to an object.
 */
const parseRawMessage = (value: unknown): Record<string, unknown> | null => {
  if (!value || (typeof value !== 'object' && typeof value !== 'string')) return null;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return value as Record<string, unknown>;
};

/**
 * Read the content block array of a raw message, whichever shape it uses.
 *
 * Nested `message.content` wins over a flat `content` — the same order
 * MessageStructure.findContentArray uses on the Java side, so a raw carrying
 * both shapes resolves to the same blocks in the history guards and here.
 */
const getRawBlocks = (raw: Record<string, unknown> | null): unknown[] => {
  if (!raw) return [];
  const nested = raw.message as Record<string, unknown> | undefined;
  if (Array.isArray(nested?.content)) return nested.content;
  return Array.isArray(raw.content) ? raw.content : [];
};

/**
 * Write the content block array back into the shape the raw message already uses.
 *
 * A message-shaped raw whose `message` carries no content array yet — the
 * metadata-only snapshot `{uuid, type, message:{stop_reason}}` — has no existing
 * shape to follow, so the nested one is adopted: that is the shape the provider
 * uses for every other message, and the one the readers check first.
 */
const setRawBlocks = (
  raw: Record<string, unknown>,
  blocks: unknown[],
): Record<string, unknown> => {
  const nested = raw.message as Record<string, unknown> | undefined;
  if (nested && typeof nested === 'object') {
    if (Array.isArray(nested.content) || !Array.isArray(raw.content)) {
      return { ...raw, message: { ...nested, content: blocks } };
    }
  }
  return { ...raw, content: blocks };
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
 * Make the rendered text blocks show `fullContent` when they already are a
 * prefix of it. Markdown renders from raw blocks, so a longer `.content`
 * string alone stays invisible while a short text block is still there.
 * Divergent text is left untouched.
 */
export const ensureRawTextCovers = (raw: unknown, fullContent: string): unknown => {
  if (!fullContent) return raw;
  const parsed = parseRawMessage(raw);
  if (!parsed) {
    return { message: { content: [{ type: 'text', text: fullContent }] } };
  }
  const blocks = getRawBlocks(parsed).map((block) => (
    block && typeof block === 'object' ? { ...(block as Record<string, unknown>) } : block
  ));
  const joined = blocks
    .filter((block): block is Record<string, unknown> => (
      Boolean(block) && typeof block === 'object' && (block as Record<string, unknown>).type === 'text'
    ))
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('');
  if (!fullContent.startsWith(joined) || fullContent.length === joined.length) return raw;
  const suffix = fullContent.slice(joined.length);
  const last = blocks[blocks.length - 1] as Record<string, unknown> | undefined;
  if (last && last.type === 'text' && typeof last.text === 'string') {
    blocks[blocks.length - 1] = { ...last, text: last.text + suffix };
  } else {
    blocks.push({ type: 'text', text: suffix });
  }
  return setRawBlocks(parsed, blocks);
};

export const mergeRawBlocksForFinalization = (
  prevRaw: unknown,
  backendRaw: unknown,
): unknown => {
  const previous = parseRawMessage(prevRaw);
  const backend = parseRawMessage(backendRaw);
  if (!backend) return prevRaw;
  if (!previous) return backend;

  const previousBlocks = getRawBlocks(previous);
  const backendBlocks = getRawBlocks(backend);
  if (previousBlocks.length === 0 && backendBlocks.length === 0) {
    return backend;
  }

  const backendKeys = new Set<string>();
  let backendTextCount = 0;
  let backendThinkingCount = 0;
  for (const block of backendBlocks) {
    const key = structuralBlockKey(block);
    if (key) backendKeys.add(key);
    if (block && typeof block === 'object') {
      const type = (block as Record<string, unknown>).type;
      if (type === 'text') backendTextCount += 1;
      else if (type === 'thinking') backendThinkingCount += 1;
    }
  }

  // Keep blocks absent from a lagging snapshot in their previous relative order.
  // Text and thinking have no IDs, so pair occurrences within each type.
  let textSeen = 0;
  let thinkingSeen = 0;
  const survivors = previousBlocks.filter((block) => {
    const key = structuralBlockKey(block);
    if (key != null) return !backendKeys.has(key);
    if (!block || typeof block !== 'object') return false;
    const type = (block as Record<string, unknown>).type;
    if (type === 'text') {
      textSeen += 1;
      return textSeen > backendTextCount;
    }
    if (type === 'thinking') {
      thinkingSeen += 1;
      return thinkingSeen > backendThinkingCount;
    }
    return false;
  });
  if (survivors.length === 0) {
    return mergeRawBlocksDuringStreaming(previous, backend);
  }
  const mergedBlocks = mergeBlocksInPreviousOrder(previousBlocks, backendBlocks, survivors);
  return mergeRawBlocksDuringStreaming(previous, setRawBlocks(backend, mergedBlocks));
};

/** Anchor missing blocks after the nearest retained predecessor. */
const mergeBlocksInPreviousOrder = (
  previousBlocks: unknown[],
  backendBlocks: unknown[],
  survivors: unknown[],
): unknown[] => {
  // Survivors are references from previousBlocks.
  const survivorSet = new Set(survivors);
  // First occurrence wins: a duplicated key cannot anchor to two places.
  const backendAnchorIndex = new Map<string, number>();
  const backendTextIndexes: number[] = [];
  const backendThinkingIndexes: number[] = [];
  backendBlocks.forEach((block, index) => {
    const key = structuralBlockKey(block);
    if (key != null) {
      if (!backendAnchorIndex.has(key)) {
        backendAnchorIndex.set(key, index);
      }
      return;
    }
    if (!block || typeof block !== 'object') return;
    const type = (block as Record<string, unknown>).type;
    if (type === 'text') backendTextIndexes.push(index);
    else if (type === 'thinking') backendThinkingIndexes.push(index);
  });

  // Anchor index -> survivors that sat below it, in their previous relative order.
  // -1 collects survivors that sat above every backend block.
  const survivorsByAnchor = new Map<number, unknown[]>();
  let currentAnchor = -1;
  let textSeen = 0;
  let thinkingSeen = 0;
  for (const previousBlock of previousBlocks) {
    if (survivorSet.has(previousBlock)) {
      const bucket = survivorsByAnchor.get(currentAnchor);
      if (bucket) bucket.push(previousBlock);
      else survivorsByAnchor.set(currentAnchor, [previousBlock]);
      continue;
    }
    const key = structuralBlockKey(previousBlock);
    if (key != null) {
      const anchorIndex = backendAnchorIndex.get(key);
      if (anchorIndex !== undefined) currentAnchor = anchorIndex;
      continue;
    }
    if (!previousBlock || typeof previousBlock !== 'object') continue;
    const type = (previousBlock as Record<string, unknown>).type;
    if (type === 'text') {
      const partnerIndex = backendTextIndexes[textSeen];
      textSeen += 1;
      if (partnerIndex !== undefined) currentAnchor = partnerIndex;
    } else if (type === 'thinking') {
      const partnerIndex = backendThinkingIndexes[thinkingSeen];
      thinkingSeen += 1;
      if (partnerIndex !== undefined) currentAnchor = partnerIndex;
    }
  }

  const result: unknown[] = [];
  const emitSurvivors = (anchor: number): void => {
    const bucket = survivorsByAnchor.get(anchor);
    if (bucket) result.push(...bucket);
  };
  emitSurvivors(-1);
  backendBlocks.forEach((block, index) => {
    result.push(block);
    emitSurvivors(index);
  });
  return result;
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
  if (isCodexMessageSnapshot(nextAssistant)) return nextList;

  // Guard: do not merge content across different streaming turns
  // Block when either side has __turnId and they differ
  if ((prevAssistant.__turnId !== undefined || nextAssistant.__turnId !== undefined) &&
      prevAssistant.__turnId !== nextAssistant.__turnId) {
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
    if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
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
  snapshotCounts: Map<string, number>,
): number => {
  const raw = parseRawMessage(prompt.raw);
  if (prompt.isOptimistic || raw?.isCompactSummary) return -1;
  const text = getUserMessageComparableContent(prompt);
  let remaining = snapshotCounts.get(text) ?? 0;
  let byOccurrence = -1;
  for (let i = 0; i < previous.length; i++) {
    const candidate = previous[i];
    if (candidate.type !== 'user' || isToolResultOnlyUserMessage(candidate)) continue;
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
  // Always check for shrink regardless of provider
  if (nextList.length >= prevList.length) return nextList;
  if (prevList.length === 0 || nextList.length === 0) return nextList;

  const resultUserTextCounts = countUserTexts(nextList);
  const promptIndex = findLatestConversationTurnStart(nextList);
  const localPromptIndex = promptIndex < 0 ? -1
    : findLocalPrompt(prevList, nextList[promptIndex], resultUserTextCounts);
  // A positional slice alone can start inside an already merged reply, or
  // at an earlier send with the same text as the missing one.
  let localStart = localPromptIndex + 1;
  if (localPromptIndex >= 0 && promptIndex === nextList.length - 2) {
    localStart = endOfMergedReply(prevList, localStart, nextList[promptIndex + 1]);
  }
  let result = restorePreviousToolResults(prevList, localPromptIndex, nextList, promptIndex);
  const preservedTail = prevList.slice(Math.max(nextList.length, localStart));
  if (preservedTail.length === 0) return result;

  // Check if the preserved tail contains streaming/recent assistant messages
  const hasStreamingTail = preservedTail.some((msg) => msg.type === 'assistant' && (msg.isStreaming || !!msg.__turnId));
  const hasUserTail = preservedTail.some((msg) => msg.type === 'user');

  // A known prompt or tool result can be ahead of the persisted answer,
  // even after the streaming marker has been cleared.
  const awaitingReply = localPromptIndex >= 0 && nextList[nextList.length - 1].type === 'user'
    && preservedTail.some(msg => msg.type === 'assistant');
  if (provider !== 'codex' && !hasStreamingTail && !hasUserTail && !awaitingReply) {
    return result;
  }

  // FIX: Filter out messages from preservedTail that nextList already contains,
  // to avoid duplicate display when a shorter snapshot (compact / background
  // reload) still carries its own copy of the tail turn.
  const prevUserTextCounts = countUserTexts(prevList);
  const nextListAssistantTurnIds = new Set<number>();
  const nextListAssistantTexts = new Set<string>();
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
    if (i > promptIndex) {
      for (const key of getMessageToolEventKeys(msg)) toolEvents.set(key, i + result.length - nextList.length);
    }
    if (msg.type === 'assistant') {
      if (typeof msg.__turnId === 'number' && msg.__turnId > 0) {
        nextListAssistantTurnIds.add(msg.__turnId);
      }
      if (i >= assistantTextWindowStart) {
        const text = getAssistantComparableContent(msg);
        if (text) nextListAssistantTexts.add(text);
      }
    }
  }

  const filteredTail = preservedTail.filter((msg) => {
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
    // The tail is sliced by position, so it can hold a user row (optimistic or
    // already confirmed) that the snapshot also carries. Keep it only while the
    // result has fewer copies of that text than prev did, so a repeated text
    // ("continue") from a newer turn survives but a re-appended copy does not.
    if (msg.type === 'user') {
      const text = getUserMessageComparableContent(msg);
      if (text) {
        const kept = resultUserTextCounts.get(text) ?? 0;
        if (kept >= (prevUserTextCounts.get(text) ?? 0)) return false;
        resultUserTextCounts.set(text, kept + 1);
      }
      // A later turn can legitimately repeat the exact same answer.
      if (!isToolResultOnlyUserMessage(msg)) {
        nextListAssistantTexts.clear();
        toolEvents.clear();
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
      if (typeof msg.__turnId === 'number' && msg.__turnId > 0
          && nextListAssistantTurnIds.has(msg.__turnId)) {
        return false;
      }
      const text = getAssistantComparableContent(msg);
      if (text && nextListAssistantTexts.has(text)) {
        return false;
      }
      return true;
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
        streamingAssistant = prevList[i];
        break;
      }
    }

    // Match the current turn's assistant already in the snapshot. Prefer the exact turn-id match;
    // fall back to a text match only near the end of the list (the backend's persisted copy carries
    // no __turnId). Text is a weak identity, so bounding it to the tail avoids pointing the
    // streaming bubble at an older identical-text turn.
    const streamingText = streamingAssistant ? getAssistantComparableContent(streamingAssistant) : '';
    let existingIdx = resultList.findIndex(
      (m) => m.type === 'assistant' && m.__turnId === streamingTurnId,
    );
    if (existingIdx < 0 && streamingText) {
      const windowStart = Math.max(0, resultList.length - 3);
      for (let i = resultList.length - 1; i >= windowStart; i--) {
        const m = resultList[i];
        if (m.type === 'assistant' && getAssistantComparableContent(m) === streamingText) {
          existingIdx = i;
          break;
        }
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
