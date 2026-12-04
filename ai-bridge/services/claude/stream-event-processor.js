import { emitAccumulatedUsage, mergeUsage } from '../../utils/usage-utils.js';
import { truncateErrorContent, truncateToolResultBlock } from './message-output-filter.js';
import {
  normalizeStreamDelta,
  resolveSnapshotDelta,
  resetTurnBlockState,
  prepareAssistantSnapshotBlock,
} from './stream-delta-normalizer.js';

export function emitUsageTag(msg) {
  if (msg.type === 'assistant' && msg.message?.usage) {
    const {
      input_tokens = 0,
      output_tokens = 0,
      cache_creation_input_tokens = 0,
      cache_read_input_tokens = 0
    } = msg.message.usage;
    console.log('[USAGE]', JSON.stringify({
      input_tokens,
      output_tokens,
      cache_creation_input_tokens,
      cache_read_input_tokens
    }));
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

export function processStreamEvent(msg, turnState) {
  const event = msg.event;
  if (!event) return;

  if (event.type === 'message_start') {
    // Turn boundary: each assistant message (incl. every tool_use loop iteration)
    // re-numbers its content blocks from index 0. Clear the index-keyed block maps
    // so the prior turn's accumulator / locked stream-mode cannot corrupt or
    // duplicate this turn's index-0 block (see resetTurnBlockState). Usage still
    // accumulates across turns.
    resetTurnBlockState(turnState);
    turnState.streamedKindsThisMessage = new Set();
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

  if (event.type === 'content_block_delta' && event.delta) {
    if (event.delta.type === 'text_delta' && event.delta.text) {
      const delta = normalizeStreamDelta(turnState, 'text', event.index, event.delta.text);
      if (delta) {
        process.stdout.write(`[CONTENT_DELTA] ${JSON.stringify(delta)}\n`);
        turnState.lastAssistantContent += delta;
      }
    } else if (event.delta.type === 'thinking_delta' && event.delta.thinking) {
      const delta = normalizeStreamDelta(turnState, 'thinking', event.index, event.delta.thinking);
      if (delta) {
        process.stdout.write(`[THINKING_DELTA] ${JSON.stringify(delta)}\n`);
        turnState.lastThinkingContent += delta;
      }
    }
  }
}

export function processMessageContent(msg, turnState, snapshotEmitted = false) {
  if (msg.type !== 'assistant') return;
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
  const { delta, hadPrevious, kindStreamed } = resolveSnapshotDelta(turnState, 'text', blockIndex, currentText);
  if (delta && (!kindStreamed || hadPrevious)) {
    process.stdout.write(`[CONTENT_DELTA] ${JSON.stringify(delta)}\n`);
  }
  turnState.lastAssistantContent = currentText;
}

/** Thinking-block counterpart to {@link emitSnapshotText}. */
function emitSnapshotThinking(thinkingText, turnState, blockIndex) {
  if (!turnState.streamingEnabled) {
    console.log('[THINKING]', thinkingText);
    return;
  }
  const { delta, hadPrevious, kindStreamed } = resolveSnapshotDelta(turnState, 'thinking', blockIndex, thinkingText);
  if (delta && (!kindStreamed || hadPrevious)) {
    process.stdout.write(`[THINKING_DELTA] ${JSON.stringify(delta)}\n`);
  }
  turnState.lastThinkingContent = thinkingText;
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
