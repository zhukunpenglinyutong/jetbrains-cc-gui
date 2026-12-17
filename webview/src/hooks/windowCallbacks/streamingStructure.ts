import type { ClaudeMessage } from '../../types';
import { deepEqual } from '../../utils/deepEqual';
import { parseRawMessage } from '../../utils/rawMessage';

type ExtractRawBlocks = (raw: ClaudeMessage['raw']) => Record<string, unknown>[];

/** Build a bounded signature for a structural JSON value. */
function getStructuralValueSignature(value: unknown): string {
  let serialized: string;
  try {
    serialized = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
  // Two independent hashes (Java-style + FNV-1a) make a collision-driven
  // missed structural change practically impossible.
  let hash = 0;
  let fnv = 0x811c9dc5;
  for (let i = 0; i < serialized.length; i += 1) {
    const code = serialized.charCodeAt(i);
    hash = ((hash << 5) - hash + code) | 0;
    fnv = Math.imul(fnv ^ code, 0x01000193);
  }
  return `${serialized.length}:${hash}:${fnv}`;
}

/**
 * Build a lightweight signature from non-text raw blocks so structural changes
 * can be detected without retaining another full JSON snapshot.
 */
function getStructuralRawBlockSignature(
  message: ClaudeMessage,
  extractRawBlocks: ExtractRawBlocks,
): string {
  const blocks = extractRawBlocks(message.raw);
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return '';
  }

  const parts: string[] = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    const type = typeof block.type === 'string' ? block.type : '';
    if (type === 'text' || type === 'thinking') continue;

    if (type === 'tool_use') {
      parts.push(`tu:${block.id ?? ''}:${block.name ?? ''}:${getStructuralValueSignature(block.input)}`);
    } else if (type === 'tool_result') {
      parts.push(`tr:${block.tool_use_id ?? ''}:${block.is_error === true ? '1' : '0'}:${getStructuralValueSignature(block.content)}`);
    } else if (type === 'attachment') {
      parts.push(`at:${block.fileName ?? ''}:${block.mediaType ?? ''}`);
    } else if (type === 'image') {
      parts.push(`im:${getStructuralValueSignature(block.src)}:${block.mediaType ?? ''}`);
    } else {
      parts.push(`${type}:${getStructuralValueSignature(block)}`);
    }
  }

  return parts.join('|');
}

// Text deltas render separately. Thinking edits and structural block changes
// still require the new snapshot even when the number of messages is stable.
export function hasStreamingStructureChanged(
  prev: readonly ClaudeMessage[],
  patched: readonly ClaudeMessage[],
  extractRawBlocks: ExtractRawBlocks,
): boolean {
  return patched.length !== prev.length ||
    patched.some((msg, i) => {
      const prevMsg = prev[i];
      if (msg.type !== prevMsg.type || msg.timestamp !== prevMsg.timestamp) {
        return true;
      }
      // For assistant messages during streaming, also check thinking block changes
      if (msg.type === 'assistant' && prevMsg.type === 'assistant') {
        // Turn totals may arrive after the last text delta, without a new block.
        const prevRaw = parseRawMessage(prevMsg.raw);
        const nextRaw = parseRawMessage(msg.raw);
        if (prevRaw?.turnCostUsd !== nextRaw?.turnCostUsd || !deepEqual(prevRaw?.turnUsage, nextRaw?.turnUsage)) {
          return true;
        }
        const prevBlocks = extractRawBlocks(prevMsg.raw);
        const newBlocks = extractRawBlocks(msg.raw);
        // Check if thinking block content changed
        const prevThinkingBlocks = prevBlocks.filter(
          (b): b is { type: 'thinking'; thinking?: string } => b?.type === 'thinking'
        );
        const newThinkingBlocks = newBlocks.filter(
          (b): b is { type: 'thinking'; thinking?: string } => b?.type === 'thinking'
        );
        if (prevThinkingBlocks.length !== newThinkingBlocks.length) return true;
        for (let j = 0; j < prevThinkingBlocks.length; j++) {
          const prevThinking = prevThinkingBlocks[j]?.thinking ?? '';
          const newThinking = newThinkingBlocks[j]?.thinking ?? '';
          if (prevThinking !== newThinking) return true;
        }
        // Check total block count change (new tool_use added)
        if (prevBlocks.length !== newBlocks.length) return true;
      }
      return getStructuralRawBlockSignature(msg, extractRawBlocks) !==
        getStructuralRawBlockSignature(prevMsg, extractRawBlocks);
    });
}
