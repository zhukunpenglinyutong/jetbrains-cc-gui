import { useRef } from 'react';
import type { ClaudeMessage } from '../types';
import { findStreamingAssistantIndex } from '../utils/turnScope';

/** A single block inside `raw.message.content`. */
interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  [key: string]: unknown;
}

// Match backend StreamDeltaThrottler interval (33ms) so frontend renders
// each backend flush batch without extra accumulation lag.
export const THROTTLE_INTERVAL = 33;

interface StreamingBlockBoundary {
  contentLength: number;
  thinkingLength: number;
}

interface PendingStreamingBlock {
  block: ContentBlock;
  closedAt: number;
}

export type ReplaySnapshotState = 'waiting' | 'timedOut' | null;

/** Create a row for deltas that arrive before the backend assistant snapshot. */
export function createStreamingAssistantMessage(): ClaudeMessage {
  return {
    type: 'assistant',
    content: '',
    isStreaming: true,
    timestamp: new Date().toISOString(),
    raw: { message: { content: [] } },
  };
}

interface UseStreamingMessagesReturn {
  // Content refs
  streamingContentRef: React.MutableRefObject<string>;
  streamingThinkingRef: React.MutableRefObject<string>;
  isStreamingRef: React.MutableRefObject<boolean>;
  useBackendStreamingRenderRef: React.MutableRefObject<boolean>;
  streamingMessageIndexRef: React.MutableRefObject<number>;

  // Throttle control refs (stores timer IDs)
  contentUpdateTimeoutRef: React.MutableRefObject<number | null>;
  thinkingUpdateTimeoutRef: React.MutableRefObject<number | null>;
  lastContentUpdateRef: React.MutableRefObject<number>;
  lastThinkingUpdateRef: React.MutableRefObject<number>;

  // Auto-expanded thinking keys
  autoExpandedThinkingKeysRef: React.MutableRefObject<Set<string>>;

  // Turn tracking
  streamingTurnIdRef: React.MutableRefObject<number>;
  turnIdCounterRef: React.MutableRefObject<number>;
  recordStreamingBlockReset: () => void;
  clearStreamingBlockResets: () => void;
  replaySnapshotStateRef: React.MutableRefObject<ReplaySnapshotState>;
  seedReplayStreamingBaseline: (baselineJson: string) => void;

  // Helper functions
  findLastAssistantIndex: (list: ClaudeMessage[]) => number;
  extractRawBlocks: (raw: unknown) => ContentBlock[];
  getOrCreateStreamingAssistantIndex: (list: ClaudeMessage[]) => number;
  patchAssistantForStreaming: (assistant: ClaudeMessage) => ClaudeMessage;
  captureStreamingAssistantPatch: () => (assistant: ClaudeMessage) => ClaudeMessage;

  // Reset function
  resetStreamingState: () => void;
}

/**
 * Hook for managing streaming message state and helper functions
 */
export function useStreamingMessages(): UseStreamingMessagesReturn {
  // Content refs
  const streamingContentRef = useRef('');
  const streamingThinkingRef = useRef('');
  const isStreamingRef = useRef(false);
  const useBackendStreamingRenderRef = useRef(false);
  const streamingMessageIndexRef = useRef<number>(-1);

  // Throttle control refs
  const contentUpdateTimeoutRef = useRef<number | null>(null);
  const thinkingUpdateTimeoutRef = useRef<number | null>(null);
  const lastContentUpdateRef = useRef(0);
  const lastThinkingUpdateRef = useRef(0);

  // Auto-expanded thinking keys
  const autoExpandedThinkingKeysRef = useRef<Set<string>>(new Set());

  // Turn tracking
  const streamingTurnIdRef = useRef(-1);
  const turnIdCounterRef = useRef(0);
  const streamingBlockBoundariesRef = useRef<StreamingBlockBoundary[]>([]);
  const replaySnapshotStateRef = useRef<ReplaySnapshotState>(null);

  const recordStreamingBlockReset = (): void => {
    streamingBlockBoundariesRef.current.push({
      contentLength: streamingContentRef.current.length,
      thinkingLength: streamingThinkingRef.current.length,
    });
  };

  const clearStreamingBlockResets = (): void => {
    streamingBlockBoundariesRef.current = [];
  };

  const getBlockText = (block: ContentBlock, kind: 'text' | 'thinking'): string => {
    if (kind === 'thinking') {
      if (typeof block.thinking === 'string') return block.thinking;
      return typeof block.text === 'string' ? block.text : '';
    }
    return typeof block.text === 'string' ? block.text : '';
  };

  const getTextContent = (blocks: ContentBlock[]): string => blocks
    .map(block => block?.type === 'text' ? getBlockText(block, 'text') : '')
    .join('');

  // Backend snapshots can lag behind the boundary marker. Treat the recorded
  // offsets as the partition for this stream and align the available same-kind
  // blocks to those segments. This both splits a merged snapshot block and fills
  // a short block without inventing an extra fragment for its missing suffix.
  const materializePendingStreamingBlocks = (
    blocks: ContentBlock[],
    kind: 'text' | 'thinking',
    cumulative: string,
    blockBoundaries: readonly StreamingBlockBoundary[],
    pendingBlocks: PendingStreamingBlock[],
  ): ContentBlock[] => {
    if (!cumulative || blockBoundaries.length === 0) {
      return blocks;
    }

    const blockIndexes: number[] = [];
    const blockTexts: string[] = [];
    blocks.forEach((block, index) => {
      if (block?.type !== kind) {
        return;
      }
      blockIndexes.push(index);
      blockTexts.push(getBlockText(block, kind));
    });

    const boundaries: number[] = [0];
    const closingOrder = new Map<number, number>();
    blockBoundaries.forEach((item, index) => {
      const offset = kind === 'thinking' ? item.thinkingLength : item.contentLength;
      if (offset <= 0 || offset > cumulative.length || closingOrder.has(offset)) return;
      closingOrder.set(offset, index);
      if (offset < cumulative.length) boundaries.push(offset);
    });

    const segments = boundaries.map((start, index) => ({
      start,
      end: boundaries[index + 1] ?? cumulative.length,
    }));
    // A snapshot with more same-kind blocks than the observed boundaries already
    // carries richer structure; leave it to the backend and normal sync guards.
    if (blockIndexes.length > segments.length) {
      return blocks;
    }

    const setBlockText = (block: ContentBlock, text: string): ContentBlock => {
      if (kind === 'thinking') {
        return { ...block, thinking: text, text };
      }
      return { ...block, text };
    };

    if (!cumulative.startsWith(blockTexts.join(''))) {
      // Revisions to closed blocks can invalidate the cumulative prefix. The
      // recorded edges still locate the active block when the counts agree.
      const last = segments.length - 1;
      const blockIndex = blockIndexes[last];
      if (last === 0 || blockIndexes.length !== segments.length || blockIndex !== blocks.length - 1) {
        return blocks;
      }
      const snapshotText = blockTexts[last];
      const tail = cumulative.slice(segments[last].start);
      if (!snapshotText || tail.length <= snapshotText.length || !tail.startsWith(snapshotText)) {
        return blocks;
      }
      return [...blocks.slice(0, blockIndex), setBlockText(blocks[blockIndex], tail)];
    }

    // Fill the blocks the backend has already exposed by ordinal. Assigning the
    // complete segment, rather than only an empty placeholder, repairs snapshots
    // that are shorter than the block boundary without creating a false split.
    let nextBlocks = blocks;
    for (let i = 0; i < blockIndexes.length; i += 1) {
      const segment = segments[i];
      const expectedText = cumulative.slice(segment.start, segment.end);
      const blockIndex = blockIndexes[i];
      const snapshotText = blockTexts[i];
      if (snapshotText === expectedText) {
        continue;
      }
      // A marker recorded from a short delta buffer can fall inside a block
      // the snapshot already closed with a tool. Keep that text before the tool.
      if (!expectedText.startsWith(snapshotText) && blocks.slice(blockIndex + 1, blockIndexes[i + 1])
        .some((block) => block?.type === 'tool_use' || block?.type === 'tool_result')) {
        return blocks;
      }
      nextBlocks = [...nextBlocks];
      nextBlocks[blockIndex] = setBlockText(nextBlocks[blockIndex], expectedText);
    }

    // Keep unmaterialized segments in their shared boundary order. Processing
    // text and thinking separately must not move later reasoning before prose.
    for (let i = blockIndexes.length; i < segments.length; i += 1) {
      const { start, end } = segments[i];
      const segment = cumulative.slice(start, end);
      const newBlock: ContentBlock = kind === 'thinking'
        ? { type: 'thinking', thinking: segment, text: segment }
        : { type: 'text', text: segment };
      pendingBlocks.push({ block: newBlock, closedAt: closingOrder.get(end) ?? Infinity });
    }

    return nextBlocks;
  };

  // Helper: Find last assistant message index
  const findLastAssistantIndex = (list: ClaudeMessage[]): number => {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.type === 'assistant') return i;
    }
    return -1;
  };

  // Helper: Extract raw blocks from message
  const extractRawBlocks = (raw: unknown): ContentBlock[] => {
    if (!raw || typeof raw !== 'object') return [];
    const rawObj = raw as Record<string, unknown>;
    const msg = rawObj.message as Record<string, unknown> | undefined;
    const blocks = Array.isArray(rawObj.content) ? rawObj.content : msg?.content;
    return Array.isArray(blocks) ? blocks : [];
  };

  const syncTextBlocksWithContent = (blocks: ContentBlock[], content: string): ContentBlock[] => {
    if (!content) return blocks;

    const textIndices: number[] = [];
    blocks.forEach((block, index) => {
      if (block?.type === 'text') textIndices.push(index);
    });

    if (textIndices.length === 0) {
      return [...blocks, { type: 'text', text: content }];
    }

    const lastTextIdx = textIndices[textIndices.length - 1];
    const prefixText = textIndices
      .slice(0, -1)
      .map((index) => (typeof blocks[index]?.text === 'string' ? blocks[index].text : ''))
      .join('');
    const allText = textIndices
      .map((index) => (typeof blocks[index]?.text === 'string' ? blocks[index].text : ''))
      .join('');
    const hasTrailingStructure = blocks.slice(lastTextIdx + 1)
      .some((block) => block?.type !== 'text' && block?.type !== 'thinking');
    // The current snapshot closes the pre-tool prefix. Computing its boundary
    // here also lets a fuller snapshot repair earlier prose in a React replay.
    if (hasTrailingStructure && allText && content.length > allText.length && content.startsWith(allText)) {
      return [...blocks, { type: 'text', text: content.slice(allText.length) }];
    }

    // Cannot reconcile the cumulative buffer with the split blocks — e.g. the
    // backend dedup rewrote an earlier block, or a new turn's text has not yet
    // been delivered as its own block.  Leave the structure untouched and let
    // the next backend snapshot author the correct blocks.  Mirror of
    // syncThinkingBlocksWithContent's prefix guard.  (The previous single-block
    // overwrite branch here was unreachable: a single text block makes
    // prefixText '' so content.startsWith('') is always true.)
    if (!content.startsWith(prefixText)) {
      return blocks;
    }

    // Trailing-block guard: only grow the message's final text block, the single
    // active prose segment of the current turn.  When any later block (tool_use,
    // tool_result, thinking) already follows it, the segment is closed — post-tool
    // growth is handled by the trailing-structure branch above, so
    // reaching here means the cumulative buffer diverged from the snapshot.  Wait
    // for updateMessages instead of overwriting the closed pre-tool block with the
    // new turn's content.  Mirror of syncThinkingBlocksWithContent's trailing-block
    // guard.
    if (lastTextIdx !== blocks.length - 1) {
      return blocks;
    }

    const desiredLastText = content.slice(prefixText.length);
    if (!desiredLastText) {
      return blocks;
    }

    const currentLastText = typeof blocks[lastTextIdx]?.text === 'string' ? blocks[lastTextIdx].text : '';
    // A delayed or divergent delta cannot establish the suffix of this block.
    if (currentLastText === desiredLastText || !desiredLastText.startsWith(currentLastText)) {
      return blocks;
    }

    const nextBlocks = [...blocks];
    nextBlocks[lastTextIdx] = { ...nextBlocks[lastTextIdx], text: desiredLastText };
    return nextBlocks;
  };

  const getThinkingText = (block: ContentBlock | undefined): string => {
    if (!block) return '';
    if (typeof block.thinking === 'string') return block.thinking;
    if (typeof block.text === 'string') return block.text;
    return '';
  };

  // Mirror of syncTextBlocksWithContent for thinking blocks.
  // streamingThinkingRef accumulates ALL thinking deltas in the current turn,
  // including segments separated by tool_use blocks (extended thinking can
  // resume after a tool call).  We must therefore strip the prefix carried by
  // earlier thinking blocks before assigning the remainder to the last block,
  // otherwise the last block would receive the concatenation of every segment
  // and duplicate earlier content.
  const syncThinkingBlocksWithContent = (blocks: ContentBlock[], thinking: string): ContentBlock[] => {
    if (!thinking) return blocks;

    const thinkingIndices: number[] = [];
    blocks.forEach((block, index) => {
      if (block?.type === 'thinking') thinkingIndices.push(index);
    });

    if (thinkingIndices.length === 0) {
      return [{ type: 'thinking', thinking, text: thinking }, ...blocks];
    }

    const lastThinkingIdx = thinkingIndices[thinkingIndices.length - 1];
    const prefixThinking = thinkingIndices
      .slice(0, -1)
      .map((index) => getThinkingText(blocks[index]))
      .join('');

    // Cannot reconcile the cumulative buffer with the split blocks — e.g. the
    // backend dedup rewrote an earlier block, or a new turn's thinking has not
    // yet been delivered as its own block.  Leave the structure untouched and
    // let the next backend snapshot author the correct blocks.  Overwriting a
    // finalized segment here was the source of the cross-turn "last thinking
    // block briefly shows the next turn's content" flicker.
    if (!thinking.startsWith(prefixThinking)) {
      return blocks;
    }

    // Trailing-block guard: only grow the message's final thinking block, which
    // is the single active segment of the current turn.  When any later block
    // (text, tool_use, tool_result) already follows it, the segment is closed —
    // the buffered suffix belongs to a NEW turn whose own thinking block the
    // backend snapshot has not delivered yet.  Overwriting the closed block
    // would leak the new turn's content into the previous turn.  The Java layer
    // keeps one assistant message across the whole turn and appends each turn's
    // thinking as a fresh block, so waiting for updateMessages is always safe.
    if (lastThinkingIdx !== blocks.length - 1) {
      return blocks;
    }

    const desiredLastThinking = thinking.slice(prefixThinking.length);
    if (!desiredLastThinking) {
      return blocks;
    }

    const currentLastThinking = getThinkingText(blocks[lastThinkingIdx]);
    // Only extend a matching block. A divergent or delayed buffer cannot
    // establish where its suffix belongs in the current snapshot.
    if (currentLastThinking === desiredLastThinking || !desiredLastThinking.startsWith(currentLastThinking)) {
      return blocks;
    }

    const nextBlocks = [...blocks];
    nextBlocks[lastThinkingIdx] = {
      ...nextBlocks[lastThinkingIdx],
      thinking: desiredLastThinking,
      text: desiredLastThinking,
    };
    return nextBlocks;
  };

  /**
   * Get or create streaming assistant message index.
   * NOTE: This function MUTATES the passed list array by pushing a new message
   * if no assistant message exists. Call this only with a copied array (e.g., [...prev]).
   * @param list - Mutable message array (should be a copy, not the original state)
   * @returns The index of the assistant message
   */
  const getOrCreateStreamingAssistantIndex = (list: ClaudeMessage[]): number => {
    const currentIdx = streamingMessageIndexRef.current;
    if (currentIdx >= 0 && currentIdx < list.length && list[currentIdx]?.type === 'assistant') {
      return currentIdx;
    }
    const lastAssistantIdx = findStreamingAssistantIndex(list);
    if (lastAssistantIdx >= 0) {
      streamingMessageIndexRef.current = lastAssistantIdx;
      return lastAssistantIdx;
    }
    // No assistant: append a placeholder (mutates the list)
    streamingMessageIndexRef.current = list.length;
    list.push({ ...createStreamingAssistantMessage(), __turnId: streamingTurnIdRef.current });
    return streamingMessageIndexRef.current;
  };

  // Helper: Patch assistant message for streaming.
  // Backend snapshots remain the source of truth for structure, but the currently
  // growing text/thinking blocks must stay aligned with the delta buffers because
  // the UI renders primarily from raw blocks. A matching delta buffer can
  // advance the snapshot as a whole or extend a matching trailing block
  // without changing earlier snapshot text.
  const patchAssistant = (
    assistant: ClaudeMessage,
    deltaContent: string,
    deltaThinking: string,
    blockBoundaries: readonly StreamingBlockBoundary[],
  ): ClaudeMessage => {
    const snapshotBlocks = extractRawBlocks(assistant.raw);
    const snapshotText = getTextContent(snapshotBlocks);
    const summary = assistant.content || '';
    // Snapshot reconciliation can pass the delta buffer in as .content.
    const backendContent = snapshotText.startsWith(summary) || summary === deltaContent ? snapshotText : summary;
    let bestContent = deltaContent.startsWith(backendContent) ? deltaContent : backendContent;
    // Only partition actual deltas. When the raw blocks own the displayed
    // text, their trailing block can still match after an earlier revision.
    const deltaForBlockResets = bestContent === deltaContent || backendContent === snapshotText ? deltaContent : '';

    let patchedRaw = assistant.raw;
    const rawObj = patchedRaw && typeof patchedRaw === 'object' ? patchedRaw : null;
    if (rawObj || deltaThinking) {
      const pendingBlocks: PendingStreamingBlock[] = [];
      const thinkingBlocks = materializePendingStreamingBlocks(snapshotBlocks, 'thinking', deltaThinking, blockBoundaries, pendingBlocks);
      const textBlocks = materializePendingStreamingBlocks(thinkingBlocks, 'text', deltaForBlockResets, blockBoundaries, pendingBlocks);
      const mergedBlocks = pendingBlocks.length > 0
        ? [...textBlocks, ...pendingBlocks.sort((a, b) => a.closedAt - b.closedAt).map(({ block }) => block)]
        : textBlocks;
      if (mergedBlocks !== thinkingBlocks && bestContent !== deltaContent) {
        const renderedText = getTextContent(mergedBlocks);
        if (renderedText.startsWith(bestContent)) {
          bestContent = renderedText;
        }
      }
      const blocks = syncTextBlocksWithContent(syncThinkingBlocksWithContent(mergedBlocks, deltaThinking), bestContent);
      patchedRaw = (rawObj && !rawObj.message
        ? { ...rawObj, content: blocks }
        : { ...rawObj, message: { ...rawObj?.message, content: blocks } }) as ClaudeMessage['raw'];
    }

    return {
      ...assistant,
      content: bestContent,
      raw: patchedRaw,
      isStreaming: true,
    } as ClaudeMessage;
  };

  const patchAssistantForStreaming = (assistant: ClaudeMessage): ClaudeMessage => patchAssistant(
    assistant, streamingContentRef.current, streamingThinkingRef.current, streamingBlockBoundariesRef.current,
  );

  const captureStreamingAssistantPatch = () => {
    const content = streamingContentRef.current;
    const thinking = streamingThinkingRef.current;
    const boundaries = [...streamingBlockBoundariesRef.current];
    return (assistant: ClaudeMessage): ClaudeMessage => patchAssistant(assistant, content, thinking, boundaries);
  };

  const seedReplayStreamingBaseline = (baselineJson: string): void => {
    // A malformed baseline must not abort onStreamStart after it marked the replay
    // pending: that would suppress every later delta until stream end. Fall back to
    // the empty baseline and let the authoritative snapshot rebuild the text.
    try {
      const baseline = JSON.parse(baselineJson) as {
        content?: unknown;
        thinking?: unknown;
        boundaries?: unknown;
      };
      streamingContentRef.current = typeof baseline.content === 'string' ? baseline.content : '';
      streamingThinkingRef.current = typeof baseline.thinking === 'string' ? baseline.thinking : '';
      streamingBlockBoundariesRef.current = Array.isArray(baseline.boundaries)
        ? baseline.boundaries.filter((item): item is StreamingBlockBoundary => (
            Boolean(item)
            && typeof (item as StreamingBlockBoundary).contentLength === 'number'
            && typeof (item as StreamingBlockBoundary).thinkingLength === 'number'
          ))
        : [];
    } catch {
      streamingContentRef.current = '';
      streamingThinkingRef.current = '';
      streamingBlockBoundariesRef.current = [];
    }
  };

  const resetStreamingState = () => {
    streamingContentRef.current = '';
    streamingThinkingRef.current = '';
    streamingMessageIndexRef.current = -1;
    lastContentUpdateRef.current = 0;
    lastThinkingUpdateRef.current = 0;
    autoExpandedThinkingKeysRef.current.clear();
    streamingTurnIdRef.current = -1;
    clearStreamingBlockResets();
    replaySnapshotStateRef.current = null;

    if (contentUpdateTimeoutRef.current != null) {
      clearTimeout(contentUpdateTimeoutRef.current);
      contentUpdateTimeoutRef.current = null;
    }
    if (thinkingUpdateTimeoutRef.current != null) {
      clearTimeout(thinkingUpdateTimeoutRef.current);
      thinkingUpdateTimeoutRef.current = null;
    }
  };

  return {
    // Content refs
    streamingContentRef,
    streamingThinkingRef,
    isStreamingRef,
    useBackendStreamingRenderRef,
    streamingMessageIndexRef,

    // Throttle control refs
    contentUpdateTimeoutRef,
    thinkingUpdateTimeoutRef,
    lastContentUpdateRef,
    lastThinkingUpdateRef,

    // Auto-expanded thinking keys
    autoExpandedThinkingKeysRef,

    // Turn tracking
    streamingTurnIdRef,
    turnIdCounterRef,
    recordStreamingBlockReset,
    clearStreamingBlockResets,
    replaySnapshotStateRef,
    seedReplayStreamingBaseline,

    // Helper functions
    findLastAssistantIndex,
    extractRawBlocks,
    getOrCreateStreamingAssistantIndex,
    patchAssistantForStreaming,
    captureStreamingAssistantPatch,

    // Reset function
    resetStreamingState,
  };
}
