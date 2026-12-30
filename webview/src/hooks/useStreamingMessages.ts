import { useRef } from 'react';
import { getRawBlocks, setRawBlocks } from './windowCallbacks/rawMessageBlocks';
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

export type ReplaySnapshotState = 'waiting' | 'timedOut' | {
  turnId: number;
  sequence: number;
  durationMs?: number;
  /** The replay baseline was cut before its numbered snapshot arrived. */
  closed?: boolean;
  patchAssistant: (assistant: ClaudeMessage) => ClaudeMessage;
} | null;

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
}

export const findLastAssistantIndex = (list: ClaudeMessage[]): number => {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.type === 'assistant') return i;
  }
  return -1;
};

/** Mutates `list` by appending a placeholder when it has no assistant; pass a copy. */
export function resolveStreamingAssistantIndex(list: ClaudeMessage[], indexRef: { current: number }): number {
  const currentIdx = indexRef.current;
  if (currentIdx >= 0 && currentIdx < list.length && list[currentIdx]?.type === 'assistant'
      && list[currentIdx].__compactClosed !== true) {
    return currentIdx;
  }
  const lastAssistantIdx = findStreamingAssistantIndex(list);
  if (lastAssistantIdx >= 0) {
    indexRef.current = lastAssistantIdx;
    return lastAssistantIdx;
  }
  indexRef.current = list.length;
  list.push(createStreamingAssistantMessage());
  return indexRef.current;
}

/**
 * Hook for managing streaming message state and helper functions
 */
export function useStreamingMessages(): UseStreamingMessagesReturn {
  // Content refs
  const streamingContentRef = useRef('');
  const streamingThinkingRef = useRef('');
  const isStreamingRef = useRef(false);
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

  const getBlockText = (block: ContentBlock): string => {
    if (block.type === 'thinking' && typeof block.thinking === 'string') return block.thinking;
    return typeof block.text === 'string' ? block.text : '';
  };

  const setBlockText = (block: ContentBlock, text: string): ContentBlock =>
    block.type === 'thinking' ? { ...block, thinking: text, text } : { ...block, text };

  const getTextContent = (blocks: ContentBlock[]): string => blocks
    .map(block => block?.type === 'text' ? getBlockText(block) : '')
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
      blockTexts.push(getBlockText(block));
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

    // Joining closed thoughts would allocate a second copy of the whole
    // turn on every delta. The offsets use the same UTF-16 units as slice.
    let matched = 0;
    const matchesPrefix = blockTexts.every(text => {
      if (!cumulative.startsWith(text, matched)) return false;
      matched += text.length;
      return true;
    });
    if (!matchesPrefix) {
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
      if (nextBlocks === blocks) nextBlocks = [...blocks];
      nextBlocks[blockIndex] = setBlockText(nextBlocks[blockIndex], expectedText);
    }

    // Keep unmaterialized segments in their shared boundary order. Processing
    // text and thinking separately must not move later reasoning before prose.
    for (let i = blockIndexes.length; i < segments.length; i += 1) {
      const { start, end } = segments[i];
      const segment = cumulative.slice(start, end);
      pendingBlocks.push({ block: setBlockText({ type: kind }, segment), closedAt: closingOrder.get(end) ?? Infinity });
    }

    return nextBlocks;
  };

  const extractRawBlocks = (raw: unknown): ContentBlock[] =>
    raw && typeof raw === 'object' ? getRawBlocks(raw as Record<string, unknown>) as ContentBlock[] : [];

  // Both delta buffers cover one assistant row. Match each segment in order so
  // a delayed delta or an earlier backend revision cannot rewrite a closed block.
  const syncStreamingBlocks = (
    blocks: ContentBlock[],
    kind: 'text' | 'thinking',
    cumulative: string,
  ): ContentBlock[] => {
    if (!cumulative) return blocks;

    let lastIndex = -1;
    let lastStart = 0;
    let matched = 0;
    let lastStructure = -1;
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block?.type === kind) {
        const text = getBlockText(block);
        if (!cumulative.startsWith(text, matched)) return blocks;
        lastIndex = i;
        lastStart = matched;
        matched += text.length;
      } else if (block?.type !== 'text' && block?.type !== 'thinking' && i in blocks) {
        lastStructure = i;
      }
    }

    if (lastIndex < 0) {
      const first = setBlockText({ type: kind }, cumulative);
      return kind === 'thinking' ? [first, ...blocks] : [...blocks, first];
    }
    if (matched === cumulative.length) return blocks;

    // Only prose can resume after a tool before its next snapshot block
    // arrives. A trailing thought alone does not establish this boundary.
    if (kind === 'text' && matched > 0 && lastStructure > lastIndex) {
      return [...blocks, { type: 'text', text: cumulative.slice(matched) }];
    }
    if (lastIndex !== blocks.length - 1) return blocks;

    const next = [...blocks];
    next[lastIndex] = setBlockText(blocks[lastIndex], cumulative.slice(lastStart));
    return next;
  };

  /**
   * Get or create streaming assistant message index.
   * NOTE: This function MUTATES the passed list array by pushing a new message
   * if no assistant message exists. Call this only with a copied array (e.g., [...prev]).
   * @param list - Mutable message array (should be a copy, not the original state)
   * @returns The index of the assistant message
   */
  const getOrCreateStreamingAssistantIndex = (list: ClaudeMessage[]): number =>
    resolveStreamingAssistantIndex(list, streamingMessageIndexRef);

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
    // Grok resets .content at tools but keeps the whole turn in raw blocks.
    // Use that suffix only when the delta buffer confirms the entire raw prefix.
    const segmentSummary = snapshotText.endsWith(summary) && deltaContent.startsWith(snapshotText);
    const backendContent = snapshotText.startsWith(summary) || summary === deltaContent || segmentSummary
      ? snapshotText : summary;
    let bestContent = deltaContent.startsWith(backendContent) ? deltaContent : backendContent;
    // Only partition actual deltas. When the raw blocks own the displayed
    // text, their trailing block can still match after an earlier revision.
    const deltaForBlockResets = bestContent === deltaContent || backendContent === snapshotText ? deltaContent : '';

    let patchedRaw = assistant.raw;
    const rawObj = patchedRaw && typeof patchedRaw === 'object' ? patchedRaw : null;
    // A reused text-only placeholder can predate the first structural
    // snapshot. Materialize its boundaries before finalization flattens it.
    if (rawObj || deltaThinking || (!patchedRaw && deltaContent && blockBoundaries.length > 0)) {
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
      const blocks = syncStreamingBlocks(syncStreamingBlocks(mergedBlocks, 'thinking', deltaThinking), 'text', bestContent);
      if (blocks !== snapshotBlocks || !rawObj) {
        patchedRaw = setRawBlocks(rawObj ?? { message: {} }, blocks);
      }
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

  return {
    // Content refs
    streamingContentRef,
    streamingThinkingRef,
    isStreamingRef,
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
  };
}
