import type { TFunction } from 'i18next';
import { shouldRevealThinking } from './thinkingVisibility';
import type { ClaudeContentBlock, ClaudeContentOrResultBlock, ClaudeMessage, ClaudeRawMessage, CompactNotificationItem } from '../types';
import { isCompactSummaryMetadata } from '../types';
import { hasCompactionTime } from './chatTimestamp';
import {
  containsAnyTag,
  createTaskNotificationBlock,
  extractCommandMessageContent,
  formatCommandForDisplay,
  formatTaskNotificationForDisplay,
  hasCommandMessageTag,
  hasTaskNotificationTag,
  hasVisibleMessageText,
  isSyntheticToolMessageContent,
  HIDDEN_OUTPUT_TAGS,
  INTERNAL_METADATA_TAGS,
  MESSAGE_TYPES,
  ORIGIN_KINDS,
  type LocalizeMessageFn,
} from './contentBlockNormalize';
import { MESSAGE_MERGE_CACHE_LIMIT } from './messageMergeCache';
import { clearStaleStreamEndedMarker, hasRecentlyEndedTurnId } from './streamMarkers';
import { stripDesktopAttachmentEnvelope } from './desktopAttachmentEnvelope';
import { parseRawMessage, sameUserIdentity, userIdentityPair } from './rawMessage';

// ---------------------------------------------------------------------------
// Re-exports — keep messageUtils.ts as the public barrel so existing imports
// (from hooks, components, tests) keep working.
// ---------------------------------------------------------------------------

export {
  MESSAGE_TYPES,
  ORIGIN_KINDS,
  HIDDEN_OUTPUT_TAGS,
  INTERNAL_METADATA_TAGS,
  FILTERED_NORMALIZE_TAGS,
  TASK_STATUS_COLORS,
  containsAnyTag,
  hasCommandMessageTag,
  formatCommandForDisplay,
  formatCommandForResubmit,
  hasTaskNotificationTag,
  formatTaskNotificationForDisplay,
  createTaskNotificationBlock,
  extractCommandMessageContent,
  isSyntheticToolMessageContent,
  normalizeBlocks,
} from './contentBlockNormalize';
export type { LocalizeMessageFn } from './contentBlockNormalize';

/**
 * Generate a stable key for a message, used for React list keys and anchor navigation.
 * Prefer the user submission ID, then the UUID, turn ID, timestamp, or index.
 */
export function getMessageKey(message: ClaudeMessage, index: number): string {
  return messageBaseKey(message, index, getMessageKeyAliases(message));
}

const aliasPriority = ['pair', 'clientMessageId', 'uuid', 'turn', 'id', 'timestamp'] as const;
type MessageAliases = ReturnType<typeof getMessageKeyAliases>;

interface MessageKeyRecord {
  message: ClaudeMessage;
  key: string;
  aliases: MessageAliases;
}

export interface MessageKeySnapshot {
  scope: string;
  keys: string[];
  records: MessageKeyRecord[];
}

function getMessageKeyAliases(message: ClaudeMessage) {
  const raw = parseRawMessage(message.raw);
  return {
    pair: message.type === 'user' ? userIdentityPair(raw) : undefined,
    // Confirmation can replace the browser timestamp before Claude assigns a UUID.
    clientMessageId: message.type === 'user' && typeof raw?.clientMessageId === 'string' && raw.clientMessageId
      ? raw.clientMessageId : undefined,
    uuid: typeof raw?.uuid === 'string' && raw.uuid ? raw.uuid : undefined,
    turn: typeof message.__turnId === 'number' ? message.__turnId : undefined,
    id: typeof message.id === 'string' && message.id ? message.id : undefined,
    timestamp: message.timestamp !== '' && message.timestamp != null ? message.timestamp : undefined,
  };
}

function messageBaseKey(message: ClaudeMessage, index: number, { clientMessageId, uuid, turn }: MessageAliases): string {
  if (clientMessageId) return `client:${clientMessageId}`;
  if (uuid) return uuid;
  if (turn !== undefined) return `turn-${turn}`;
  return `${message.type}-${message.timestamp || index}`;
}

// Two submissions can share a timestamp. Never override conflicting submission identities.
function canReuseMessageKey(previous: MessageKeyRecord, message: ClaudeMessage, aliases: MessageAliases): boolean {
  return previous.message.type === message.type
    && (message.type !== 'user' || sameUserIdentity(previous.aliases, aliases) !== false);
}

// A partial replay must not erase a previously confirmed identity.
function retainUserAliases(previous: MessageKeyRecord, aliases: MessageAliases): MessageAliases {
  if (previous.message.type !== 'user' || aliases.pair) return aliases;
  aliases.clientMessageId ??= previous.aliases.clientMessageId;
  aliases.uuid ??= previous.aliases.uuid;
  aliases.pair = userIdentityPair(aliases);
  return aliases;
}

// On a streaming edit each unchanged prefix row already owns its exact
// identity match. Only the final record is still available for alias matching.
function reconcileTailEdit(
  messages: ClaudeMessage[],
  previous: MessageKeySnapshot,
): MessageKeySnapshot | undefined {
  if (messages.length !== previous.records.length) return;
  const last = messages.length - 1;
  for (let i = 0; i < last; i++) {
    if (messages[i] !== previous.records[i].message) return;
  }
  if (last < 0 || messages[last] === previous.records[last].message) return previous;
  const old = previous.records[last];
  const aliases = getMessageKeyAliases(messages[last]);
  if (!canReuseMessageKey(old, messages[last], aliases)) return;
  if (!aliasPriority.some(field => aliases[field] !== undefined && aliases[field] === old.aliases[field])) return;
  const records = previous.records.slice();
  records[last] = { message: messages[last], key: old.key, aliases: retainUserAliases(old, aliases) };
  return { ...previous, records };
}

/**
 * Reconcile one unique message key per array item while retaining keys across
 * streaming identity enrichment and history prepends. The returned snapshot is
 * shared by MessageList and TurnDirectory so DOM registration and anchor
 * navigation always use the same identifiers.
 */
export function reconcileMessageKeys(
  messages: ClaudeMessage[],
  previous: MessageKeySnapshot | undefined,
  scope: string,
): MessageKeySnapshot {
  const reusablePrevious = previous?.scope === scope ? previous : undefined;
  if (reusablePrevious) {
    const updated = reconcileTailEdit(messages, reusablePrevious);
    if (updated) return updated;
  }
  const records: MessageKeyRecord[] = messages.map((message) => ({
    message,
    key: '',
    aliases: getMessageKeyAliases(message),
  }));
  const usedPreviousRecords = new Set<MessageKeyRecord>();
  const usedKeys = new Set<string>();

  if (reusablePrevious) {
    const previousByMessage = new Map<ClaudeMessage, MessageKeyRecord[]>();
    for (const record of reusablePrevious.records) {
      // UUID-only replays can still own the original client key.
      if (record.message.type === 'user' && (record.aliases.clientMessageId || record.aliases.uuid)) {
        usedKeys.add(record.key);
      }
      const candidates = previousByMessage.get(record.message) ?? [];
      candidates.push(record);
      previousByMessage.set(record.message, candidates);
    }
    for (const record of records) {
      const matched = previousByMessage.get(record.message)
        ?.find((candidate) => !usedPreviousRecords.has(candidate));
      // A reused partial object can coexist with its fully identified
      // confirmation after a prepend. Reserve the pair before matching it.
      if (!matched || (matched.aliases.pair && !record.aliases.pair)) continue;
      record.key = matched.key;
      record.aliases = matched.aliases;
      usedPreviousRecords.add(matched);
      usedKeys.add(matched.key);
    }

    for (const field of aliasPriority) {
      if (usedPreviousRecords.size === reusablePrevious.records.length) break;
      const previousByAlias = new Map<string | number, MessageKeyRecord[]>();
      for (const record of reusablePrevious.records) {
        const alias = record.aliases[field];
        if (alias === undefined || usedPreviousRecords.has(record)) continue;
        const candidates = previousByAlias.get(alias) ?? [];
        candidates.push(record);
        previousByAlias.set(alias, candidates);
      }
      if (!previousByAlias.size) continue;
      for (const record of records) {
        const alias = record.aliases[field];
        if (record.key || alias === undefined) continue;
        const matched = previousByAlias.get(alias)?.find(candidate => !usedPreviousRecords.has(candidate)
          && canReuseMessageKey(candidate, record.message, record.aliases));
        if (!matched) continue;
        record.key = matched.key;
        retainUserAliases(matched, record.aliases);
        usedPreviousRecords.add(matched);
        usedKeys.add(matched.key);
      }
    }
  }

  records.forEach((record, index) => {
    if (record.key) return;
    const base = `${scope}:${messageBaseKey(record.message, index, record.aliases)}`;
    let key = base;
    let occurrence = 1;
    while (usedKeys.has(key)) {
      key = `${base}-${occurrence}`;
      occurrence += 1;
    }
    record.key = key;
    usedKeys.add(key);
  });

  return { scope, keys: records.map((record) => record.key), records };
}

// ---------------------------------------------------------------------------
// Type guards - safer than type assertions
// ---------------------------------------------------------------------------

/**
 * Type guard: check if raw message has valid origin field
 */
function hasOriginField(raw: unknown): raw is { origin: { kind: string } } {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  const origin = r.origin;
  if (!origin || typeof origin !== 'object') return false;
  const o = origin as Record<string, unknown>;
  return typeof o.kind === 'string';
}

/**
 * Check if a message has non-human origin (should be rendered as system notification, not user message).
 * CLI uses origin.kind to distinguish synthetic messages from human input.
 */
export function hasNonHumanOrigin(message: ClaudeMessage): boolean {
  if (message.type !== MESSAGE_TYPES.USER) return false;

  const raw = message.raw;
  if (!hasOriginField(raw)) return false;

  // If origin.kind exists and is not 'human', this is a synthetic message
  return raw.origin.kind !== ORIGIN_KINDS.HUMAN;
}

// Command and task markers can occur in either payload, including when both
// are present. Check individual blocks so tags cannot span block boundaries.
function someRawText(raw: ClaudeMessage['raw'], matches: (text: string) => boolean): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const contains = (content: ClaudeRawMessage['content']) =>
    typeof content === 'string' ? matches(content) : Array.isArray(content)
      && content.some(block => block?.type === 'text' && typeof block.text === 'string' && matches(block.text));
  return contains(raw.content) || contains(raw.message?.content);
}

/**
 * Check if a message is a task_notification only message (should be rendered as system notification, not user message).
 * This is used to change message type from 'user' to 'task_notification' for proper rendering.
 */
export function isTaskNotificationOnlyMessage(message: ClaudeMessage): boolean {
  if (message.type !== 'user') return false;

  // Check raw content structures for task-notification tag
  if (someRawText(message.raw, hasTaskNotificationTag)) return true;

  // Fallback: check message.content (may differ from raw when set independently)
  return typeof message.content === 'string' && hasTaskNotificationTag(message.content);
}

// ---------------------------------------------------------------------------
// Compact commands and summary metadata
// ---------------------------------------------------------------------------

/**
 * Check if a message is a compact command message.
 * Only detects backend/history messages containing <command-name>/compact</command-name>
 * XML tags. Optimistic streaming messages (plain "/compact" text without tags) are
 * NOT detected — they render as normal user messages until the backend responds.
 */
export function isCompactCommandMessage(message: ClaudeMessage): boolean {
  if (message.type !== MESSAGE_TYPES.USER) return false;
  return someRawText(message.raw, text => text.includes('<command-name>/compact</command-name>'));
}

/**
 * Check if a message is a compact-boundary system line. The CLI writes the real
 * compaction metadata ({ trigger, preTokens, postTokens, durationMs, … }) on a
 * separate `type: 'system', subtype: 'compact_boundary'` JSONL line, NOT on the
 * compact-summary user line itself.
 */
export function isCompactBoundaryMessage(message: ClaudeMessage): boolean {
  const raw = message.raw;
  if (!raw || typeof raw !== 'object') return false;
  const rawObj = raw as Record<string, unknown>;
  const type = message.type === 'system' || rawObj.type === 'system';
  return type && rawObj.subtype === 'compact_boundary';
}

function pairSummary(message: ClaudeMessage, raw: ClaudeRawMessage, boundary: ClaudeRawMessage): ClaudeMessage {
  const embedded = isCompactSummaryMetadata(raw.compactMetadata) ? raw.compactMetadata : undefined;
  const legacy = isCompactSummaryMetadata(raw.summarizeMetadata) ? raw.summarizeMetadata : undefined;
  const stats = isCompactSummaryMetadata(boundary.compactMetadata) ? boundary.compactMetadata : undefined;
  const existing = embedded ?? legacy;
  const boundaryTime = hasCompactionTime(boundary.timestamp) ? boundary.timestamp : stats?.timestamp;
  const fillTime = !hasCompactionTime(existing?.timestamp) && hasCompactionTime(boundaryTime);
  if (!fillTime && (embedded || !stats)) return message;

  // A timestamp-only boundary must not displace the summary's count, direction or user context.
  const metadata = { ...legacy, ...stats, ...embedded };
  if (hasCompactionTime(existing?.timestamp)) {
    metadata.timestamp = existing.timestamp;
    metadata.timestampSource = existing.timestampSource;
  } else if (fillTime) {
    metadata.timestamp = boundaryTime;
    metadata.timestampSource = boundaryTime === boundary.timestamp ? 'item' : stats?.timestampSource;
  }
  return { ...message, raw: { ...raw, compactMetadata: metadata } };
}

export interface CompactPair {
  boundary: ClaudeRawMessage;
  paired: ClaudeMessage;
}

/** Drop boundary rows after pairing each with the following summary, even across intervening rows. */
export function attachCompactBoundaryMetadata(
  messages: ClaudeMessage[],
  cache?: WeakMap<ClaudeMessage, CompactPair>,
): ClaudeMessage[] {
  if (!messages.some(isCompactBoundaryMessage)) return messages;

  const result: ClaudeMessage[] = [];
  let boundary: ClaudeRawMessage | undefined;
  for (const message of messages) {
    if (isCompactBoundaryMessage(message)) {
      // A newer boundary supersedes any unpaired one, even if it has no stats.
      boundary = message.raw as ClaudeRawMessage;
      continue;
    }
    if (boundary && typeof message.raw === 'object' && message.raw?.isCompactSummary) {
      // Both immutable source rows must match. A history prepend can change the pairing.
      const cached = cache?.get(message);
      if (cached?.boundary === boundary) {
        result.push(cached.paired);
      } else {
        const paired = pairSummary(message, message.raw, boundary);
        cache?.set(message, { boundary, paired });
        result.push(paired);
      }
      boundary = undefined;
    } else {
      result.push(message);
    }
  }
  return result;
}

function joinTextBlocks(blocks: ClaudeContentOrResultBlock[], purpose: 'message' | 'summary' = 'message'): string {
  const parts: string[] = [];
  for (const block of blocks) {
    // Legacy summaries treat false and zero from malformed history as missing prose.
    if (block?.type === 'text') parts.push(purpose === 'summary' ? block.text || '' : block.text ?? '');
  }
  return parts.join('\n');
}

// Flat content wins even when empty. Nested strings are checked for command
// tags but are rendered by normalizeBlocks, not used as display text here.
function readMessageText(message: ClaudeMessage, purpose: 'display' | 'tags'): string | undefined {
  if (message.content) return message.content;
  const raw = message.raw;
  if (!raw) return undefined;
  if (typeof raw === 'string') return raw;
  if (typeof raw.content === 'string') return raw.content;
  if (Array.isArray(raw.content)) return joinTextBlocks(raw.content);
  const nested = raw.message?.content;
  if (Array.isArray(nested)) return joinTextBlocks(nested);
  return purpose === 'tags' && typeof nested === 'string' ? nested : undefined;
}

/**
 * Get text content from a message
 */
export function getMessageText(
  message: ClaudeMessage,
  localizeMessage: LocalizeMessageFn,
  t: TFunction
): string {
  const text = readMessageText(message, 'display');
  if (text === undefined) return `(${t('chat.emptyMessage')})`;
  let result = localizeMessage(text);

  // Format <command-message> content using formatCommandForDisplay
  // Only apply to user messages - assistant messages may contain these tags in code examples
  if (message.type === 'user' && hasCommandMessageTag(result)) {
    const displayContent = formatCommandForDisplay(result);
    if (displayContent) {
      result = displayContent;
    } else {
      // Fallback to old extraction
      result = extractCommandMessageContent(result);
    }
  }

  // Format <task-notification> for copy/resubmit purposes
  if (hasTaskNotificationTag(result)) {
    const notification = formatTaskNotificationForDisplay(result);
    if (notification) {
      result = `${notification.icon} ${notification.summary}`;
    }
  }

  return message.type === 'user' ? stripDesktopAttachmentEnvelope(result) : result;
}

/**
 * Determine if a message should be shown in the UI
 */
export function shouldShowMessage(
  message: ClaudeMessage,
  getMessageTextFn: (msg: ClaudeMessage) => string,
  normalizeBlocksFn: (raw?: ClaudeRawMessage | string) => ClaudeContentBlock[] | null,
  t: TFunction
): boolean {
  const raw = typeof message.raw === 'object' ? message.raw : undefined;
  if (raw?.isMeta === true || raw?.toolUseResult || raw?.isCompactSummary) return false;

  const rawText = readMessageText(message, 'tags');
  if (rawText) {
    // A displayable command takes priority over the command metadata it carries.
    if (hasCommandMessageTag(rawText)) return true;
    // Assistant prose can include examples of these tags.
    if (message.type === 'user'
      && (containsAnyTag(rawText, HIDDEN_OUTPUT_TAGS) || containsAnyTag(rawText, INTERNAL_METADATA_TAGS))) {
      return false;
    }
    if (hasTaskNotificationTag(rawText)) return true;
  }

  if (message.type === 'assistant') {
    const rawBlocks = normalizeBlocksFn(message.raw);
    if (Array.isArray(rawBlocks) && rawBlocks.length > 0 && !rawBlocks.some(shouldRevealThinking)) {
      // Retain native item state in the transcript without exposing placeholder-only rows.
      return hasVisibleMessageText(message.content);
    }
    return true;
  }
  if (message.type === 'user' || message.type === 'error') {
    const text = getMessageTextFn(message);
    if (message.type === 'user' && text === '[tool_result]') return false;
    // Both localized placeholders are parenthesized. Ordinary history rows
    // need neither translation lookup during the visibility check.
    const placeholder = text?.startsWith('(') && text.endsWith(')')
      && (text === `(${t('chat.emptyMessage')})` || text === `(${t('chat.parseError')})`);
    if (text?.trim() && !placeholder) {
      return true;
    }
    // Check if there are valid content blocks (like images)
    const rawBlocks = normalizeBlocksFn(message.raw);
    if (Array.isArray(rawBlocks) && rawBlocks.length > 0) {
      // Ensure at least one non-empty content block
      const hasValidBlock = rawBlocks.some(block => {
        if (block.type === 'text') {
          return block.text && block.text.trim().length > 0;
        }
        if (block.type === 'task_notification') {
          return block.summary && block.summary.trim().length > 0;
        }
        // Images, tool_use and other block types should be shown
        return true;
      });
      return hasValidBlock;
    }
    return false;
  }
  return true;
}

/**
 * Get content blocks from a message for rendering
 */
export function getContentBlocks(
  message: ClaudeMessage,
  normalizeBlocksFn: (raw?: ClaudeRawMessage | string) => ClaudeContentBlock[] | null,
  localizeMessage: LocalizeMessageFn
): ClaudeContentBlock[] {
  // Older snapshots may already contain a grouped compact notification.
  const raw = typeof message.raw === 'object' ? message.raw : undefined;
  if (message.type === MESSAGE_TYPES.COMPACT_NOTIFICATION) {
    const items = raw?.compactItems as CompactNotificationItem[] | undefined;
    return [{ type: 'compact_notification', headerText: message.content || '', items: items || [] }];
  }

  if (message.type === MESSAGE_TYPES.NOTIFICATION && raw?.isCompactSummary) {
    // Boundary metadata takes precedence over the legacy summary metadata.
    const meta = isCompactSummaryMetadata(raw.compactMetadata)
      ? raw.compactMetadata
      : isCompactSummaryMetadata(raw.summarizeMetadata) ? raw.summarizeMetadata : undefined;
    const nested = raw.message?.content;
    const summary = Array.isArray(nested) ? joinTextBlocks(nested, 'summary') : typeof nested === 'string' ? nested : '';
    const title = meta?.native ? `chat.compactSummary.native${meta.status === 'inProgress' ? 'InProgress'
      : meta.status === 'failed' ? 'Failed' : meta.status === 'interrupted' || meta.status === 'cancelled' ? 'Interrupted' : 'Completed'}`
      : typeof meta?.messagesSummarized === 'number'
        ? 'chat.compactSummary.summarizedConversation'
        : 'chat.compactSummary.compactSummary';
    return [{ type: 'compact_summary', title, content: summary || message.content || '', metadata: meta }];
  }

  const rawBlocks = normalizeBlocksFn(message.raw);
  if (rawBlocks && rawBlocks.length > 0) {
    // Don't add message.content if we have task_notification blocks
    // (those are formatted from the raw XML content).
    // Note: command-message text blocks are already formatted by normalizeBlocks
    // (e.g., "/opsx:ff hello") and no longer contain raw XML tags.
    const hasSpecialBlock = rawBlocks.some((block) => block.type === 'task_notification');
    if (hasSpecialBlock) {
      return rawBlocks;
    }
    // Streaming/tool scenario: if raw doesn't have text but message.content has text, still need to show text
    const hasTextBlock = rawBlocks.some(
      (block) => block.type === 'text' && hasVisibleMessageText(block.text),
    );
    if (
      !hasTextBlock &&
      hasVisibleMessageText(message.content) &&
      !isSyntheticToolMessageContent(message.content, rawBlocks)
    ) {
      return [...rawBlocks, { type: 'text', text: localizeMessage(message.content) }];
    }
    return rawBlocks;
  }
  // If no raw blocks, check if content needs special handling
  if (hasVisibleMessageText(message.content)) {
    // Handle task-notification in message.content directly
    if (hasTaskNotificationTag(message.content)) {
      const block = createTaskNotificationBlock(message.content);
      if (block) return [block];
    }
    // Handle command-message in message.content directly
    if (hasCommandMessageTag(message.content)) {
      const displayContent = formatCommandForDisplay(message.content);
      if (displayContent) {
        return [{ type: 'text' as const, text: localizeMessage(displayContent) }];
      }
    }
    return [{ type: 'text', text: localizeMessage(message.content) }];
  }
  // If no content at all, return empty array instead of showing "(empty message)"
  // shouldShowMessage will filter out these messages
  return [];
}

/**
 * Merge consecutive assistant messages to fix style inconsistencies in history
 * where Thinking and ToolUse are separated.
 */
export function mergeConsecutiveAssistantMessages(
  messages: ClaudeMessage[],
  normalizeBlocksFn: (raw?: ClaudeRawMessage | string) => ClaudeContentBlock[] | null,
  cache?: Map<string, { source: ClaudeMessage[]; merged: ClaudeMessage }>
): ClaudeMessage[] {
  if (messages.length === 0) return [];

  // Clear stale stream-ended markers once at entry (5 second timeout)
  clearStaleStreamEndedMarker();

  const getStableId = (message: ClaudeMessage, index: number): string => {
    const rawObj = typeof message.raw === 'object' ? (message.raw as Record<string, unknown> | null) : null;
    const uuid = rawObj?.uuid;
    if (typeof uuid === 'string' && uuid) return uuid;
    if (message.timestamp) return `${message.type}-${message.timestamp}`;
    return `${message.type}-${index}`;
  };

  const getAssistantBlockSummary = (message: ClaudeMessage): { hasToolUse: boolean; hasText: boolean } => {
    const blocks = normalizeBlocksFn(message.raw) || [];
    return {
      hasToolUse: blocks.some((block) => block.type === 'tool_use'),
      hasText: blocks.some((block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
        || Boolean(message.content && message.content.trim()),
    };
  };

  const shouldMergeAssistantMessage = (previous: ClaudeMessage, next: ClaudeMessage): boolean => {
    // The boundary callback can precede the snapshot containing its row.
    if (previous.__compactClosed) return false;
    const previousRaw = typeof previous.raw === 'object' ? previous.raw : null;
    const nextRaw = typeof next.raw === 'object' ? next.raw : null;
    const previousNativeTurn = previousRaw?.codexTurnId;
    const nextNativeTurn = nextRaw?.codexTurnId;
    if (typeof previousNativeTurn === 'string' || typeof nextNativeTurn === 'string') {
      // Native identity survives item snapshots, reloads and stream-end markers.
      // Runtime-only markers can be stamped on just the latest item in a turn.
      return typeof previousNativeTurn === 'string' && previousNativeTurn.length > 0
        && previousNativeTurn === nextNativeTurn
        && typeof previousRaw?.codexThreadId === 'string' && previousRaw.codexThreadId.length > 0
        && previousRaw.codexThreadId === nextRaw?.codexThreadId;
    }
    // Distinct streaming turns must stay visually separated even when the
    // backend emits adjacent assistant fragments during synchronization.
    // Block merge when either side has a __turnId and they differ.
    // This prevents streaming messages from merging with history messages.
    // FIX: Also check __lastStreamEndedTurnId to distinguish recently-ended
    // streaming messages from true history messages.
    const prevTurnId = previous.__turnId;
    const nextTurnId = next.__turnId;

    // If either message has the recently-ended turn ID, block merging
    if (hasRecentlyEndedTurnId(prevTurnId) || hasRecentlyEndedTurnId(nextTurnId)) {
      return false;
    }

    // Block merge when either side has a __turnId and they differ
    if ((prevTurnId !== undefined || nextTurnId !== undefined) &&
        prevTurnId !== nextTurnId) {
      return false;
    }

    const previousSummary = getAssistantBlockSummary(previous);
    const nextSummary = getAssistantBlockSummary(next);

    // For messages without __turnId (loaded from history), allow merging across
    // tool_use boundary so that tool-execution and final answer appear as one block.
    // Inter-turn follow-up steps sharing one __turnId behave identically to history
    // rows so multi-step background turns stay in a single bubble instead of splitting
    // every text/tool round with message dividers.
    // For regular streaming messages (with __turnId), keep tool_use separated from answer.
    const bothLackTurnId = prevTurnId === undefined && nextTurnId === undefined;
    const sameInterTurnFollowUp =
      previous.__interTurn === true && next.__interTurn === true && prevTurnId === nextTurnId;
    if (!bothLackTurnId && !sameInterTurnFollowUp && previousSummary.hasToolUse !== nextSummary.hasToolUse) {
      return false;
    }

    return true;
  };

  const isToolResultOnlyUserMessage = (message: ClaudeMessage): boolean => {
    if (message.type !== 'user') {
      return false;
    }

    if ((message.content ?? '').trim() === '[tool_result]') {
      return true;
    }

    const raw = message.raw;
    if (!raw || typeof raw === 'string') {
      return false;
    }

    const content = raw.content ?? raw.message?.content;
    if (!Array.isArray(content) || content.length === 0) {
      return false;
    }

    return content.every((block) => block && block.type === 'tool_result');
  };

  const buildMergedAssistantMessage = (group: ClaudeMessage[]): ClaudeMessage => {
    const first = group[0];

    const combinedBlocks: ClaudeContentBlock[] = [];
    const contentParts: string[] = [];

    for (const msg of group) {
      const blocks = normalizeBlocksFn(msg.raw) || [];
      if (blocks.length > 0) {
        combinedBlocks.push(...blocks);
      }
      if (msg.content) {
        const trimmed = msg.content.trim();
        if (trimmed) {
          contentParts.push(msg.content);
        }
      }
    }

    const rawBase: ClaudeRawMessage =
      (typeof first.raw === 'object' && first.raw ? { ...(first.raw as ClaudeRawMessage) } : ({} as ClaudeRawMessage));

    const nextRaw: ClaudeRawMessage = {
      ...rawBase,
      content: combinedBlocks,
      message: rawBase.message ? { ...rawBase.message, content: combinedBlocks } : rawBase.message,
    };

    const mergedContent = contentParts.join('\n');
    let turnId = first.__turnId;
    let durationMs = first.durationMs;
    // Turn-end footer data (duration, usage, cost) lives on the turn's last row,
    // both for native Codex items and for restored turns rebuilt by
    // reconstructTurnMetadata, while the first row's identity keeps the
    // combined message stable as more rows arrive.
    for (const message of group) {
      turnId = message.__turnId ?? turnId;
      durationMs = message.durationMs ?? durationMs;
      const raw = typeof message.raw === 'object' ? message.raw : null;
      for (const field of ['turnUsage', 'turnCostUsd']) {
        if (raw?.[field] !== undefined) nextRaw[field] = raw[field];
      }
    }

    return {
      ...first,
      content: mergedContent,
      raw: nextRaw,
      isStreaming: group.some(message => message.isStreaming),
      __turnId: turnId,
      ...(durationMs != null ? { durationMs } : {}),
    };
  };

  const result: ClaudeMessage[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg.type !== 'assistant') {
      result.push(msg);
      i += 1;
      continue;
    }

    const assistantGroup: ClaudeMessage[] = [msg];
    let j = i + 1;
    let previousAssistant = msg;

    while (j < messages.length) {
      const candidate = messages[j];

      if (isToolResultOnlyUserMessage(candidate)) {
        j += 1;
        continue;
      }

      if (candidate.type === 'assistant' && shouldMergeAssistantMessage(previousAssistant, candidate)) {
        assistantGroup.push(candidate);
        previousAssistant = candidate;
        j += 1;
        continue;
      }

      break;
    }

    const group = messages.slice(i, j);
    if (assistantGroup.length <= 1) {
      result.push(msg);
      i = j;
      continue;
    }

    const groupKey = `${getStableId(group[0], i)}..${getStableId(group[group.length - 1], j - 1)}#${group.length}`;

    if (cache) {
      const cached = cache.get(groupKey);
      if (
        cached &&
        cached.source.length === group.length &&
        cached.source.every((m, idx) => m === group[idx])
      ) {
        result.push(cached.merged);
        i = j;
        continue;
      }
    }

    const merged = buildMergedAssistantMessage(assistantGroup);
    if (cache) {
      cache.set(groupKey, { source: group, merged });
      if (cache.size > MESSAGE_MERGE_CACHE_LIMIT) {
        cache.clear();
      }
    }
    result.push(merged);
    i = j;
  }

  return result;
}
