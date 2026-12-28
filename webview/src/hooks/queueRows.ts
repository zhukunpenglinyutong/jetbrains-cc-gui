import type { FileTagSpan } from '../components/ChatInputBox/types';
import { makeQuoteToken, quoteTokenRegex, registerQuote } from '../components/ChatInputBox/utils/quoteRegistry';
import type { QueuedMessage } from './useMessageQueue';

// A recovered quote must not overwrite a token still in the open draft.
export function rekeyRestoredQuotes(item: QueuedMessage): void {
  if (!item.quotes) return;
  const tokens = new Map<string, string>();
  const quotes: Record<string, string> = {};
  for (const [id, text] of Object.entries(item.quotes)) {
    const next = registerQuote(text);
    tokens.set(id, makeQuoteToken(next));
    quotes[next] = text;
  }
  // Positions refer to the editable text. Only earlier tokens affect each chip.
  const spans = item.draftFileSpans?.map(span => ({ ...span }));
  const replaceTokens = (text: string, chips: FileTagSpan[] = []) => {
    let index = 0;
    let delta = 0;
    const shiftBefore = (offset: number) => {
      while (index < chips.length && chips[index].offset < offset) chips[index++].offset += delta;
    };
    const result = text.replace(quoteTokenRegex(), (token, id: string, offset: number) => {
      shiftBefore(offset);
      const replacement = tokens.get(id) ?? token;
      delta += replacement.length - token.length;
      return replacement;
    });
    shiftBefore(text.length);
    return result;
  };
  item.content = replaceTokens(item.content, item.draftContent === undefined ? spans : undefined);
  if (item.draftContent !== undefined) item.draftContent = replaceTokens(item.draftContent, spans);
  if (spans) item.draftFileSpans = spans;
  item.quotes = quotes;
}

/**
 * Copy of the item with no `status`, i.e. back to the default `queued` state.
 *
 * The previous steer outcome is dropped as well: a row that returns to the
 * queue must not keep the reason of an attempt that never happened.
 */
export function withoutStatus(item: QueuedMessage): QueuedMessage {
  const next = { ...item };
  delete next.status;
  delete next.steerAttemptId;
  delete next.steerReason;
  return next;
}

/**
 * Explicit-retry copy: `queued` with the recovery `dispatching` marker cleared,
 * keeping id / attachments / quotes / position. Used by every surface that
 * retries a settled steer row (the queue row button and the recovery notice),
 * so ONE confirmation is enough — the previous two-step behaviour (restore to
 * review state, then requeue again) left orphan rows stuck.
 */
export function requeuedCopy(item: QueuedMessage): QueuedMessage {
  const next = withoutStatus(item);
  delete next.dispatching;
  return next;
}

/**
 * Rebuild the queue in the order of `orderedIds` (index 0 executes next).
 * Kept out of the hook so the ordering rules read on their own; the hook still
 * has to move the queue mirror with the result.
 *
 * `fixedIds` are rows that cannot be dragged (steering / steered / failed).
 * They keep the exact index they had in `queue`; `orderedIds` fills the other
 * slots in order, and anything left over (e.g. enqueued mid-drag) follows in
 * its original order. With an empty `fixedIds` this is identical to the plain
 * "ordered ids first, remainder appended" ordering.
 */
export function applyQueueOrder(
  queue: QueuedMessage[],
  orderedIds: string[],
  fixedIds: Set<string> = new Set(),
): QueuedMessage[] {
  const byId = new Map(queue.map(item => [item.id, item]));
  const placed: Array<QueuedMessage | undefined> = new Array(queue.length).fill(undefined);
  const seen = new Set<string>();
  // 1. Fixed rows hold their original slot.
  queue.forEach((item, index) => {
    if (fixedIds.has(item.id)) {
      placed[index] = item;
      seen.add(item.id);
    }
  });
  const nextFreeSlot = () => placed.findIndex(item => item === undefined);
  // 2. Ordered ids fill the remaining slots, in order.
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (!item || seen.has(id)) continue;
    const slot = nextFreeSlot();
    if (slot === -1) break;
    placed[slot] = item;
    seen.add(id);
  }
  // 3. Everything else fills what is left, in its original order.
  for (const item of queue) {
    if (seen.has(item.id)) continue;
    const slot = nextFreeSlot();
    if (slot === -1) break;
    placed[slot] = item;
    seen.add(item.id);
  }
  return placed.filter((item): item is QueuedMessage => item !== undefined);
}
