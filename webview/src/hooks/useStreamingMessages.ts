import { useRef } from 'react';
import type { ClaudeMessage } from '../types';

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

  // Helper functions
  findLastAssistantIndex: (list: ClaudeMessage[]) => number;
  extractRawBlocks: (raw: unknown) => ContentBlock[];
  getOrCreateStreamingAssistantIndex: (list: ClaudeMessage[]) => number;
  patchAssistantForStreaming: (assistant: ClaudeMessage) => ClaudeMessage;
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
  if (currentIdx >= 0 && currentIdx < list.length && list[currentIdx]?.type === 'assistant') {
    return currentIdx;
  }
  const lastAssistantIdx = findLastAssistantIndex(list);
  if (lastAssistantIdx >= 0) {
    indexRef.current = lastAssistantIdx;
    return lastAssistantIdx;
  }
  indexRef.current = list.length;
  list.push({
    type: 'assistant',
    content: '',
    isStreaming: true,
    timestamp: new Date().toISOString(),
    raw: { message: { content: [] } } as ClaudeMessage['raw'],
  });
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
  ): ContentBlock[] => {
    if (!cumulative || streamingBlockBoundariesRef.current.length === 0) {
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
    for (const boundary of streamingBlockBoundariesRef.current.map((item) =>
      kind === 'thinking' ? item.thinkingLength : item.contentLength)) {
      if (boundary >= cumulative.length || boundaries[boundaries.length - 1] === boundary) {
        continue;
      }
      boundaries.push(boundary);
    }

    const segments = boundaries.map((start, index) => ({
      start,
      end: boundaries[index + 1] ?? cumulative.length,
    }));
    // A snapshot with more same-kind blocks than the observed boundaries already
    // carries richer structure; leave it to the backend and normal sync guards.
    if (blockIndexes.length > segments.length) {
      return blocks;
    }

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

    // The remaining segments have no backend block yet. Append them after the
    // snapshot so existing structural-block order stays intact.
    for (let i = blockIndexes.length; i < segments.length; i += 1) {
      const { start, end } = segments[i];
      const segment = cumulative.slice(start, end);
      nextBlocks = [...nextBlocks, setBlockText({ type: kind }, segment)];
    }

    return nextBlocks;
  };

  // Helper: Extract raw blocks from message
  const extractRawBlocks = (raw: unknown): ContentBlock[] => {
    if (!raw || typeof raw !== 'object') return [];
    const rawObj = raw as Record<string, unknown>;
    const msg = rawObj.message as Record<string, unknown> | undefined;
    const blocks = Array.isArray(rawObj.content) ? rawObj.content : msg?.content;
    return Array.isArray(blocks) ? blocks : [];
  };

  // Both delta buffers cover the entire turn. Match each segment in order so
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
  const patchAssistantForStreaming = (assistant: ClaudeMessage): ClaudeMessage => {
    const deltaContent = streamingContentRef.current || '';
    const snapshotBlocks = extractRawBlocks(assistant.raw);
    const snapshotText = getTextContent(snapshotBlocks);
    const summary = assistant.content || '';
    // Snapshot reconciliation can pass the delta buffer in as .content.
    const backendContent = snapshotText.startsWith(summary) || summary === deltaContent ? snapshotText : summary;
    let bestContent = deltaContent.startsWith(backendContent) ? deltaContent : backendContent;
    // Only partition actual deltas. When the raw blocks own the displayed
    // text, their trailing block can still match after an earlier revision.
    const deltaForBlockResets = bestContent === deltaContent || backendContent === snapshotText ? deltaContent : '';

    const deltaThinking = streamingThinkingRef.current || '';
    let patchedRaw = assistant.raw;

    if (patchedRaw && typeof patchedRaw === 'object') {
      const rawObj = patchedRaw as Record<string, unknown>;
      const msg = rawObj.message as Record<string, unknown> | undefined;

      let blocks = snapshotBlocks;
      blocks = materializePendingStreamingBlocks(blocks, 'thinking', deltaThinking);
      const textBlocks = materializePendingStreamingBlocks(blocks, 'text', deltaForBlockResets);
      if (textBlocks !== blocks && bestContent !== deltaContent) {
        const renderedText = getTextContent(textBlocks);
        if (renderedText.startsWith(bestContent)) {
          bestContent = renderedText;
        }
      }
      blocks = syncStreamingBlocks(textBlocks, 'thinking', deltaThinking);
      blocks = syncStreamingBlocks(blocks, 'text', bestContent);

      patchedRaw = (msg
        ? { ...rawObj, message: { ...msg, content: blocks } }
        : { ...rawObj, content: blocks }) as ClaudeMessage['raw'];
    } else if (deltaThinking) {
      let blocks: ContentBlock[] = [];
      blocks = materializePendingStreamingBlocks(blocks, 'thinking', deltaThinking);
      blocks = materializePendingStreamingBlocks(blocks, 'text', deltaForBlockResets);
      blocks = syncStreamingBlocks(blocks, 'thinking', deltaThinking);
      blocks = syncStreamingBlocks(blocks, 'text', bestContent);
      patchedRaw = { message: { content: blocks } } as ClaudeMessage['raw'];
    }

    return {
      ...assistant,
      content: bestContent,
      raw: patchedRaw,
      isStreaming: true,
    } as ClaudeMessage;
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

    // Helper functions
    findLastAssistantIndex,
    extractRawBlocks,
    getOrCreateStreamingAssistantIndex,
    patchAssistantForStreaming,
  };
}
