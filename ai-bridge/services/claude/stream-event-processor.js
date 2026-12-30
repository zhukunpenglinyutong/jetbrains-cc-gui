import { createHash } from 'node:crypto';
import { emitAccumulatedUsage, mergeUsage } from '../../utils/usage-utils.js';
import { truncateErrorContent, truncateToolResultBlock } from './message-output-filter.js';
import {
  deferAmbiguousDelta,
  normalizeStreamDelta,
  resolveSnapshotDelta,
  resetTurnBlockState,
  prepareAssistantSnapshotBlock,
  takePendingDelta,
} from './stream-delta-normalizer.js';

// Only final assistant snapshots carry a message ID. Intermediate deltas
// still update context occupancy without contributing a second request.
export function emitUsageTag(msg) {
  if (msg.type === 'assistant' && msg.message?.usage) {
    const {
      input_tokens = 0,
      output_tokens = 0,
      cache_creation_input_tokens = 0,
      cache_read_input_tokens = 0,
      cache_creation,
      speed,
    } = msg.message.usage;
    const hour = cache_creation?.ephemeral_1h_input_tokens;
    process.stdout.write('[USAGE] ' + JSON.stringify({
      input_tokens,
      output_tokens,
      cache_creation_input_tokens,
      cache_read_input_tokens,
      message_id: typeof msg.message.id === 'string' ? msg.message.id : undefined,
      speed: speed === 'fast' || speed === 'standard' ? speed : undefined,
      cache_creation: Number.isSafeInteger(hour) ? { ephemeral_1h_input_tokens: hour } : undefined,
    }) + '\n');
  }
}

export function createTurnState(requestContext, runtime) {
  return {
    streamingEnabled: requestContext.streamingEnabled,
    streamStarted: false,
    streamEnded: false,
    hasStreamEvents: false,
    lastAssistantContent: '',
    lastThinkingContent: '',
    textBlockContentByIndex: new Map(),
    thinkingBlockContentByIndex: new Map(),
    finalSessionId: requestContext.requestedSessionId || runtime?.sessionId || '',
    accumulatedUsage: null
  };
}

function emitLiveDelta(turnState, { kind, index, text }) {
  const delta = normalizeStreamDelta(turnState, kind, index, text);
  if (!delta) return;
  if (kind === 'text') {
    process.stdout.write(`[CONTENT_DELTA] ${JSON.stringify(delta)}\n`);
    turnState.lastAssistantContent += delta;
  } else {
    process.stdout.write(`[THINKING_DELTA] ${JSON.stringify(delta)}\n`);
    turnState.lastThinkingContent += delta;
  }
}

/** Emit a held fragment before any later block, snapshot, or stream end. */
export function flushPendingStreamDelta(turnState, next) {
  const pending = takePendingDelta(turnState, next);
  if (pending) emitLiveDelta(turnState, pending);
}

function resetAssistantMessage(turnState) {
  resetTurnBlockState(turnState);
  turnState.streamedKindsThisMessage = new Set();
}

/** Flush before a message or cut. Return false for an exact assistant replay after compaction. */
export function prepareMessageOutput(msg, turnState) {
  const compaction = (msg?.type === 'system' && msg.subtype === 'compact_boundary')
    || (msg?.type === 'user' && msg.isCompactSummary === true);
  // Java discards replayed marker UUIDs. Keep the matching snapshot cursor intact too.
  if (compaction && msg.uuid) {
    const seen = turnState.compactionIds ??= new Set();
    if (seen.has(msg.uuid)) return true;
    seen.add(msg.uuid);
  }
  if (turnState.compactionIds?.size && msg?.type === 'assistant' && msg.uuid && msg.message) {
    // The current block cursor only remembers the last segment. Retain a
    // per-turn fingerprint so replaying an older pair cannot rewind it.
    // A corrected snapshot with the same UUID must still reach the cursor.
    const records = turnState.compactedAssistantRecords ??= new Map();
    const fingerprint = createHash('sha256').update(JSON.stringify(msg.message)).digest('hex');
    if (records.get(msg.uuid) === fingerprint) return false;
    records.set(msg.uuid, fingerprint);
  }
  if (compaction || msg?.type === 'assistant' || msg?.type === 'result') {
    flushPendingStreamDelta(turnState);
  }
  if (compaction) resetAssistantMessage(turnState);
  return true;
}

export function processStreamEvent(msg, turnState) {
  const event = msg.event;
  if (!event) return;

  if (event.type === 'content_block_delta') {
    const { delta, index } = event;
    const kind = delta?.type === 'text_delta' ? 'text' : delta?.type === 'thinking_delta' ? 'thinking' : null;
    if (!kind) return;
    const text = delta[kind];
    if (typeof text !== 'string' || !text) return;
    const next = { kind, index, text };
    flushPendingStreamDelta(turnState, next);
    if (!deferAmbiguousDelta(turnState, next)) emitLiveDelta(turnState, next);
    return;
  }

  if (event.type === 'content_block_start' || event.type === 'content_block_stop'
      || event.type === 'message_start' || event.type === 'message_stop') {
    flushPendingStreamDelta(turnState);
  }

  if (event.type === 'message_start') {
    // Turn boundary: each assistant message (incl. every tool_use loop iteration)
    // re-numbers its content blocks from index 0. Clear the index-keyed block maps
    // so the prior turn's accumulator / locked stream-mode cannot corrupt or
    // duplicate this turn's index-0 block (see resetTurnBlockState). Usage still
    // accumulates across turns.
    resetAssistantMessage(turnState);
    // Emit BLOCK_RESET before subsequent deltas so the frontend can record the
    // new block's offset while retaining cumulative buffers for earlier blocks.
    // Emit it here, rather than in a delta handler, to guarantee ordering.
    if (turnState.streamingEnabled) {
      process.stdout.write('[BLOCK_RESET]\n');
    }
    if (event.message?.usage) {
      turnState.accumulatedUsage = mergeUsage(turnState.accumulatedUsage, event.message.usage);
    }
  }

  if (event.type === 'content_block_start' && event.content_block) {
    const hasPreviousBlock =
      (turnState.textBlockContentByIndex instanceof Map && turnState.textBlockContentByIndex.size > 0)
      || (turnState.thinkingBlockContentByIndex instanceof Map
        && turnState.thinkingBlockContentByIndex.size > 0);
    if (hasPreviousBlock) {
      resetTurnBlockState(turnState);
      process.stdout.write('[BLOCK_RESET]\n');
    }
  }

  if (event.type === 'message_delta' && event.usage) {
    turnState.accumulatedUsage = mergeUsage(turnState.accumulatedUsage, event.usage);
    emitAccumulatedUsage(turnState.accumulatedUsage);
  }
}

export function processMessageContent(msg, turnState, snapshotEmitted = false) {
  if (msg.type !== 'assistant') return;
  flushPendingStreamDelta(turnState);
  const content = msg.message?.content;

  // The full structural snapshot already sets Java's block boundaries. Its
  // replay cursor must survive until the matching snapshot deltas arrive.
  const resetSnapshotBlock = (kind, index, text) => {
    if (prepareAssistantSnapshotBlock(turnState, kind, index, text, msg) && !snapshotEmitted) {
      process.stdout.write('[BLOCK_RESET]\n');
    }
  };

  if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i += 1) {
      const block = content[i];
      if (block.type === 'text') {
        const text = block.text || '';
        resetSnapshotBlock('text', i, text);
        emitSnapshotText(text, turnState, i);
      } else if (block.type === 'thinking') {
        const thinking = block.thinking || block.text || '';
        resetSnapshotBlock('thinking', i, thinking);
        emitSnapshotThinking(thinking, turnState, i);
      }
    }
  } else if (typeof content === 'string') {
    resetSnapshotBlock('text', 0, content);
    emitSnapshotText(content, turnState, 0);
  }
}

/**
 * Emit a text block carried by an assistant snapshot.
 *
 * Routes the full snapshot through resolveSnapshotDelta — the same novelty/
 * correction engine the live delta path uses — so a mid-stream corrective
 * rewrite is absorbed rather than mis-sliced by a naive substring, and the
 * block map / mode bookkeeping stay single-sourced.
 *
 * Emit gate:
 *   - kind never streamed this message: the snapshot is the only source (no
 *     stream events, or a relay that streams thinking_delta but no text_delta)
 *   - hadPrevious: genuine tail-fill / snapshot correction
 *   - otherwise the stream already delivers this kind, suppress
 */
function emitSnapshotText(currentText, turnState, blockIndex) {
  if (!turnState.streamingEnabled) {
    console.log('[CONTENT]', truncateErrorContent(currentText));
    return;
  }
  const { delta, hadPrevious, kindStreamed, text } = resolveSnapshotDelta(turnState, 'text', blockIndex, currentText);
  if (delta && (!kindStreamed || hadPrevious)) {
    process.stdout.write(`[CONTENT_DELTA] ${JSON.stringify(delta)}\n`);
  }
  turnState.lastAssistantContent = text;
}

/** Thinking-block counterpart to {@link emitSnapshotText}. */
function emitSnapshotThinking(thinkingText, turnState, blockIndex) {
  if (!turnState.streamingEnabled) {
    console.log('[THINKING]', thinkingText);
    return;
  }
  const { delta, hadPrevious, kindStreamed, text } = resolveSnapshotDelta(turnState, 'thinking', blockIndex, thinkingText);
  if (delta && (!kindStreamed || hadPrevious)) {
    process.stdout.write(`[THINKING_DELTA] ${JSON.stringify(delta)}\n`);
  }
  turnState.lastThinkingContent = text;
}

export function processToolResultMessages(msg) {
  if (msg.type !== 'user') return;
  const content = msg.message?.content ?? msg.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block.type === 'tool_result') {
      console.log('[TOOL_RESULT]', JSON.stringify(truncateToolResultBlock(block)));
    }
  }
}

export function shouldOutputMessage(msg, turnState) {
  // Always output non-assistant messages
  if (msg.type !== 'assistant') {
    return true;
  }

  // Non-streaming mode: always output
  if (!turnState.streamingEnabled) {
    return true;
  }

  // Streaming mode: only emit [MESSAGE] when the snapshot carries tool_use blocks.
  // Pure text/thinking content is delivered via [CONTENT_DELTA] / [THINKING_DELTA]
  // (processStreamEvent for live deltas, processMessageContent for tail-fill).
  // Mirrors the legacy message-sender.js shouldOutput rule. Emitting redundant
  // [MESSAGE] for text-only assistants forces the Java ReplayDeduplicator to
  // reconcile the same content twice and was the upstream cause of duplicated
  // markdown blocks reported on v0.4.x streaming.
  const content = msg?.message?.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => block?.type === 'tool_use');
}
