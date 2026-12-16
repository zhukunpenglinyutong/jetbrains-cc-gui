// Raw block identity, shape and ordering for live and final message snapshots.
const isTextLikeBlock = (block: unknown): block is Record<string, unknown> => {
  if (!block || typeof block !== 'object') return false;
  const t = (block as Record<string, unknown>).type;
  return t === 'text' || t === 'thinking';
};

const getTextLikeContent = (block: Record<string, unknown>): string => {
  if (block.type === 'text') return typeof block.text === 'string' ? block.text : '';
  if (block.type === 'thinking') {
    return typeof block.thinking === 'string' ? block.thinking : typeof block.text === 'string' ? block.text : '';
  }
  return '';
};

const isTextBlock = (block: unknown): block is Record<string, unknown> =>
  isTextLikeBlock(block) && block.type === 'text';

/**
 * A full replay can insert earlier segments before the visible tail. Match the old
 * text in order, allowing only the last segment to grow, just as in MessageMerger.
 */
function coversStreamedSegments(previous: string[], incoming: string[]): boolean {
  let next = 0;
  for (const text of incoming) {
    const segment = previous[next];
    if (next === previous.length - 1) {
      if (segment && text.startsWith(segment)) return true;
    } else if (text === segment) {
      next++;
    }
  }
  return false;
}

/**
 * A replay may insert an opening before the streamed text. Trust its flat answer only
 * when the rendered segments agree with the same snapshot and still cover the delta.
 */
export function replayCoversStreamedText(raw: unknown, streamed: string, snapshot: string): boolean {
  if (!streamed || snapshot.length <= streamed.length) return false;
  const blocks = getRawBlocks(parseRawMessage(raw));
  const segments = blocks.filter(isTextBlock).map(getTextLikeContent);
  if (segments.length < 2 || segments.join('') !== snapshot) return false;

  // The buffer has lost its boundaries. Each offset is a prefix covered by whole
  // blocks so far. For "ABC" and ["A", "AB", "C!"], the first "A" can be an
  // insertion. Keep both offsets until the next block disambiguates them.
  let offsets = new Set([0]);
  let remaining = snapshot.length;
  for (const text of segments) {
    if (!text) continue;
    remaining -= text.length;
    const next = new Set<number>();
    for (const offset of offsets) {
      const missing = streamed.length - offset;
      // Skip this block only if the remaining snapshot can still cover the buffer.
      if (missing <= remaining) next.add(offset);
      if (missing <= text.length) {
        if (text.startsWith(streamed.slice(offset))) return true;
      } else if (streamed.startsWith(text, offset)) {
        next.add(offset + text.length);
      }
    }
    if (next.size === 0) return false;
    offsets = next;
  }
  return false;
}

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
  splitAtLastTool = false,
): unknown => {
  if (!prevRaw || typeof prevRaw !== 'object') return nextRaw;
  if (!nextRaw || typeof nextRaw !== 'object') return nextRaw;

  const nextObj = nextRaw as Record<string, unknown>;
  const prevBlocks = getRawBlocks(prevRaw as Record<string, unknown>);
  const nextBlocks = getRawBlocks(nextObj);
  if (nextBlocks.length === 0) return nextRaw;

  const previousText = prevBlocks.filter(isTextBlock);
  const previousThinking = prevBlocks.filter((block) => isTextLikeBlock(block) && block.type === 'thinking');
  // A late tool can split a single rendered "beforeafter" into "before", tool, "after".
  // Pairing by index would copy "after" into the opening a second time. Keep the split
  // when the joined text agrees, then restore only a newer local suffix at the end.
  const nextText = nextBlocks.filter(isTextBlock);
  // An empty suffix means the split already covers all visible text. Undefined keeps per-block matching.
  let splitSuffix: string | undefined;
  if (previousText.length > 0 && (nextText.length > previousText.length || splitAtLastTool)) {
    const previousSegments = previousText.map(getTextLikeContent);
    const nextSegments = nextText.map(getTextLikeContent);
    const visible = previousSegments.join('');
    const snapshot = nextSegments.join('');
    if (snapshot && (visible.startsWith(snapshot) || snapshot.startsWith(visible))) {
      // Leave a trailing tool intact for the captured stream patch. Its recorded
      // block offsets decide which side of the tool owns the missing suffix.
      splitSuffix = splitAtLastTool ? '' : visible.slice(snapshot.length);
    } else if (nextText.length > previousText.length && coversStreamedSegments(previousSegments, nextSegments)) {
      // [t, "A more"] becomes [t, "A", u, "A more!", v]. The old tail is already present after u.
      splitSuffix = '';
    }
  }
  let textIndex = 0;
  let thinkingIndex = 0;
  let changed = false;

  const mergedBlocks = nextBlocks.map((nextBlock) => {
    if (!isTextLikeBlock(nextBlock)) return nextBlock;
    if (nextBlock.type === 'text' && splitSuffix !== undefined) return nextBlock;

    const prevBlock = (nextBlock.type === 'text'
      ? previousText[textIndex++]
      : previousThinking[thinkingIndex++]) as Record<string, unknown> | undefined;

    if (!prevBlock) return nextBlock;

    // Only extend the same segment. An unrelated shorter block can belong
    // to a later turn, while an empty block can be a lagging snapshot.
    const prevContent = getTextLikeContent(prevBlock);
    const nextContent = getTextLikeContent(nextBlock);
    if (prevContent.length <= nextContent.length || !prevContent.startsWith(nextContent)) return nextBlock;
    changed = true;
    if (nextBlock.type === 'thinking') {
      return { ...nextBlock, thinking: prevContent, text: prevContent };
    }
    return { ...nextBlock, text: prevContent };
  });

  if (splitSuffix) {
    appendTextSuffix(mergedBlocks, splitSuffix);
    changed = true;
  }
  return changed ? setRawBlocks(nextObj, mergedBlocks) : nextRaw;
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
export const structuralBlockKey = (block: unknown): string | null => {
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
export const parseRawMessage = (value: unknown): Record<string, unknown> | null => {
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
export const getRawBlocks = (raw: Record<string, unknown> | null): unknown[] => {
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
export const setRawBlocks = (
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

/** Extend a fresh block array without mutating shared blocks or crossing a trailing tool. */
function appendTextSuffix(blocks: unknown[], suffix: string): void {
  const last = blocks[blocks.length - 1];
  if (isTextBlock(last) && typeof last.text === 'string') {
    blocks[blocks.length - 1] = { ...last, text: last.text + suffix };
  } else {
    blocks.push({ type: 'text', text: suffix });
  }
}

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
  const blocks = getRawBlocks(parsed);
  const joined = blocks.filter(isTextBlock).map(getTextLikeContent).join('');
  if (!fullContent.startsWith(joined) || fullContent.length === joined.length) return raw;
  const extended = [...blocks];
  appendTextSuffix(extended, fullContent.slice(joined.length));
  return setRawBlocks(parsed, extended);
};

/** At stop the last snapshot may introduce a tool before its trailing text block exists. */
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
  const lastKey = structuralBlockKey(backendBlocks.at(-1));
  let newTrailingTool = lastKey?.startsWith('tool_use:') === true;
  let textSeen = 0;
  let thinkingSeen = 0;
  const survivors = previousBlocks.filter((block) => {
    const key = structuralBlockKey(block);
    if (key === lastKey) newTrailingTool = false;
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
  const merged = survivors.length === 0
    ? backend
    : setRawBlocks(backend, mergeBlocksInPreviousOrder(previousBlocks, backendBlocks, survivors));
  // Preserve the new boundary before matching text by position. Otherwise "beforeafter"
  // replaces "before" and the captured stream patch cannot put "after" below the tool.
  const splitAtLastTool = newTrailingTool && backendTextCount === textSeen && isTextBlock(previousBlocks.at(-1));
  return mergeRawBlocksDuringStreaming(previous, merged, splitAtLastTool);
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
