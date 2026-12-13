import type { ClaudeContentBlock, ClaudeMessage, ToolResultBlock } from '../types';

export type Lookup = (id?: string, messageIndex?: number, block?: ClaudeContentBlock) => ToolResultBlock | null;
interface Slot {
  ordinal: number;
  turn: number;
  name?: string;
  path?: string;
  ambiguous?: boolean;
  finished?: boolean;
  result: ToolResultBlock | null;
}

// The ledger and the transcript must agree about which invocation owns a
// receipt. Revisions before the receipt share the first frame's ordinal.
export function indexToolCalls(rawMessages: ClaudeMessage[], repeated?: Set<string>) {
  const calls = new Map<string, Slot[]>();
  let turn = 0;
  for (const message of rawMessages) {
    const raw = typeof message.raw === 'object' ? message.raw : undefined;
    const content = raw?.content ?? raw?.message?.content;
    if (message.type === 'user' && (Array.isArray(content)
      ? content.some(block => block?.type === 'text' || block?.type === 'image')
      : message.content !== '[tool_result]')) turn++;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'tool_use' && block.id && (!repeated || repeated.has(block.id))) {
        const slots = calls.get(block.id) ?? [];
        const previous = slots.at(-1);
        const path = typeof block.input?.file_path === 'string' ? block.input.file_path : undefined;
        if (previous && !previous.finished && previous.turn === turn) {
          // Some streams enrich a call before its receipt. Conflicting targets
          // cannot safely share the same result, even with the same tool name.
          if (previous.name !== block.name || (previous.path && path && previous.path !== path)) {
            previous.ambiguous = true;
          }
          previous.path ||= path;
          slots.push(previous);
        } else {
          slots.push({ ordinal: slots.length, result: null, turn, name: block.name, path });
        }
        calls.set(block.id, slots);
      } else if (block?.type === 'tool_result' && block.tool_use_id) {
        const slot = calls.get(block.tool_use_id)?.at(-1);
        if (slot) {
          slot.finished = true;
          if (!slot.ambiguous) slot.result = block;
        }
      }
    }
  }

  return calls;
}

// Most providers assign globally unique IDs. Only scan the two timelines on
// collision. A receipt belongs to the preceding call, not every use of that ID
// in the session. Merged assistant rows can contain several such calls.
export function displayToolResults(
  repeated: Set<string>,
  rawMessages: ClaudeMessage[],
  visibleMessages: ClaudeMessage[],
  getBlocks: (message: ClaudeMessage) => ClaudeContentBlock[],
  fallback: Lookup,
): Lookup {
  if (!repeated.size) return fallback;
  const calls = indexToolCalls(rawMessages, repeated);
  const byBlock = new WeakMap<ClaudeContentBlock, Slot>();
  const byRow = new Map<string, Map<number, Slot | null>>();
  const counts = new Map<string, number>();
  visibleMessages.forEach((message, index) => {
    if (message.type !== 'assistant') return;
    for (const block of getBlocks(message)) {
      if (block.type !== 'tool_use' || !block.id || !repeated.has(block.id)) continue;
      const id = block.id;
      const ordinal = counts.get(id) ?? 0;
      counts.set(id, ordinal + 1);
      const slot = calls.get(id)?.[ordinal];
      if (!slot) continue;
      byBlock.set(block, slot);
      const rows = byRow.get(id) ?? new Map<number, Slot | null>();
      rows.set(index, rows.has(index) && rows.get(index) !== slot ? null : slot);
      byRow.set(id, rows);
    }
  });
  return (id, index, block) => {
    if (!id || !repeated.has(id)) return fallback(id, index);
    // Filtering removed some occurrences. The order alone no longer proves a match.
    if (index == null || counts.get(id) !== calls.get(id)?.length) return null;
    const slot = (block && byBlock.get(block)) ?? byRow.get(id)?.get(index);
    return slot?.result ?? null;
  };
}

export interface DisplayedLookup {
  fallback: Lookup;
  answers: (ToolResultBlock | null)[];
  latest: { current: Lookup };
  lookup: Lookup;
}

// Streaming rebuilds the message arrays on every tick. Keep the lookup's identity,
// which memoized rows compare, while every visible repeated call keeps its receipt.
export function keepDisplayedLookup(
  previous: DisplayedLookup | null,
  lookup: Lookup,
  fallback: Lookup,
  repeated: Set<string>,
  visibleMessages: ClaudeMessage[],
  getBlocks: (message: ClaudeMessage) => ClaudeContentBlock[],
): DisplayedLookup {
  const answers: (ToolResultBlock | null)[] = [];
  visibleMessages.forEach((message, index) => {
    if (message.type !== 'assistant') return;
    for (const block of getBlocks(message)) {
      if (block.type === 'tool_use' && block.id && repeated.has(block.id)) answers.push(lookup(block.id, index, block));
    }
  });
  if (previous?.fallback === fallback && previous.answers.length === answers.length
    && answers.every((answer, index) => answer === previous.answers[index])) {
    // The row maps are keyed by the new block objects, so calls use the latest lookup.
    previous.latest.current = lookup;
    return previous;
  }
  const latest = { current: lookup };
  return { fallback, answers, latest, lookup: (id, index, block) => latest.current(id, index, block) };
}
