import type { ClaudeMessage } from '../../types';
import { deepEqual } from '../../utils/deepEqual';
import { parseRawMessage } from '../../utils/rawMessage';

type Block = Record<string, unknown>;
type ExtractRawBlocks = (raw: ClaudeMessage['raw']) => Block[];

// Text deltas render separately, but their position relative to tools still matters.
function sameBlock(previous: Block, next: Block, assistant: boolean): boolean {
  if (previous === next) return true;
  if (previous?.type !== next?.type) return false;
  switch (next?.type) {
    case 'text':
      return true;
    case 'thinking':
      return !assistant || (previous.thinking ?? previous.text ?? '') === (next.thinking ?? next.text ?? '');
    case 'tool_use':
      return previous.id === next.id && previous.name === next.name && deepEqual(previous.input, next.input);
    case 'tool_result':
      return previous.tool_use_id === next.tool_use_id && (previous.is_error === true) === (next.is_error === true)
        && deepEqual(previous.content, next.content);
    case 'attachment':
      return previous.fileName === next.fileName && previous.mediaType === next.mediaType;
    case 'image':
      return previous.mediaType === next.mediaType && deepEqual(previous.src, next.src);
    default:
      return deepEqual(previous, next);
  }
}

export function hasStreamingStructureChanged(
  prev: readonly ClaudeMessage[],
  patched: readonly ClaudeMessage[],
  extractRawBlocks: ExtractRawBlocks,
): boolean {
  return patched.length !== prev.length || patched.some((msg, i) => {
    const previous = prev[i];
    if (msg.type !== previous.type || msg.timestamp !== previous.timestamp
        || msg.__compactClosed !== previous.__compactClosed) return true;
    if (msg.raw === previous.raw) return false;
    const before = extractRawBlocks(previous.raw);
    const after = extractRawBlocks(msg.raw);
    if (before.length !== after.length) return true;
    const assistant = msg.type === 'assistant';
    if (assistant) {
      // Turn totals may arrive after the last text delta, without a new block.
      const prevRaw = parseRawMessage(previous.raw);
      const nextRaw = parseRawMessage(msg.raw);
      if (prevRaw?.turnCostUsd !== nextRaw?.turnCostUsd || !deepEqual(prevRaw?.turnUsage, nextRaw?.turnUsage)) return true;
    }
    return after.some((block, j) => !sameBlock(before[j], block, assistant));
  });
}
