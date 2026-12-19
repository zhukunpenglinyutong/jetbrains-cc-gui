import type { ClaudeMessage } from '../../types';
import { isCompactionRow, isSteeredUserMessage, isToolResultOnlyUserMessage } from '../../utils/turnScope';
import { assistantBoundary, savedBlockCount, splitAssistant } from '../../utils/steerTranscript';
import { getSteerIdOfMessage, isWebviewOnlySteerRow } from './messageSync';

type Boundary = NonNullable<ClaudeMessage['steerBoundary']>;

// One live assistant can span several saved rows and several local steers.
// Never count text from another prompt or an already persisted segment.
function savedReplies(history: ClaudeMessage[], end: number, localIds: Map<string, number>): ClaudeMessage[] {
  const rows: ClaudeMessage[] = [];
  for (let i = end - 1; i >= 0; i--) {
    const row = history[i];
    if (isCompactionRow(row)) break;
    if (row.type === 'assistant') {
      if (row.__compactClosed) break;
      rows.push(row);
    } else if (row.type === 'user' && !isToolResultOnlyUserMessage(row)
      && !(isSteeredUserMessage(row) && localIds.has(getSteerIdOfMessage(row) ?? ''))) {
      break;
    }
  }
  return rows.reverse();
}

const savedText = (rows: ClaudeMessage[]): string => rows.map(row => assistantBoundary(row).text).join('');

/** Later cuts on the same live row are now relative to its remaining text. */
function rebaseBubbles(previous: ClaudeMessage[], index: number, cut: Boundary): ClaudeMessage[] {
  let result = previous;
  for (let i = index + 1; i < previous.length; i++) {
    const row = previous[i];
    if (isToolResultOnlyUserMessage(row)) continue;
    if (!isWebviewOnlySteerRow(row) || row.steerDeferred) break;
    const boundary = row.steerBoundary;
    if (!boundary?.text.startsWith(cut.text)) continue;
    if (result === previous) result = previous.slice();
    result[i] = {
      ...row,
      steerBoundary: {
        ...boundary,
        text: boundary.text.slice(cut.text.length),
        blockCount: Math.max(0, boundary.blockCount - cut.blockCount),
      },
    };
  }
  return result;
}

/**
 * Use the last shared attempt as the alignment point. All earlier history rows
 * already have their final layout, so a split there must not consume a later
 * prompt or follow-up. Unmatched local bubbles are reinserted separately.
 */
function alignLocalBubbles(previous: ClaudeMessage[], incoming: ClaudeMessage[]) {
  if (!previous.some(isWebviewOnlySteerRow)) return { previousRows: previous, localRows: previous };
  const local = new Map<string, number>();
  previous.forEach((row, i) => {
    if (isWebviewOnlySteerRow(row)) local.set(row.steerId, i);
  });
  const backendRows = (row: ClaudeMessage) => !isWebviewOnlySteerRow(row);
  for (let i = incoming.length - 1; i >= 0; i--) {
    const id = getSteerIdOfMessage(incoming[i]);
    if (!id) continue;
    const index = local.get(id);
    if (index === undefined) continue;

    const prefix = incoming.slice(0, i + 1);
    const tail = previous.slice(index + 1).filter(backendRows);
    const sent = previous[index].steerBoundary;
    if (!sent || !isSteeredUserMessage(incoming[i])) return { previousRows: prefix.concat(tail), localRows: previous };

    let prior = index - 1;
    while (prior >= 0 && !previous[prior].steerDeferred
      && (isWebviewOnlySteerRow(previous[prior]) || isToolResultOnlyUserMessage(previous[prior]))) prior--;
    // Before the first delta the bubble can precede its live assistant.
    let live = previous[prior]?.type === 'assistant' ? previous[prior] : undefined;
    if (!live && !sent.text && tail[0]?.type === 'assistant' && !tail[0].__interTurn) live = tail.shift();
    if (!live) return { previousRows: prefix.concat(tail), localRows: previous };

    // More text can arrive between the click and actual command consumption.
    const replies = savedReplies(incoming, i, local);
    const saved = savedText(replies);
    const cut = saved.startsWith(sent.text) && assistantBoundary(live).text.startsWith(saved)
      ? { text: saved, blockCount: savedBlockCount(live, replies, sent.blockCount) } : sent;
    const rest = splitAssistant(live, cut)?.[1];
    if (rest) {
      prefix.push(rest);
    } else if (live.durationMs != null && prefix[i - 1]?.type === 'assistant' && incoming[i + 1]?.type !== 'assistant') {
      // The whole reply was saved before the steer. Keep its live footer.
      prefix[i - 1] = { ...prefix[i - 1], durationMs: live.durationMs };
    }
    return { previousRows: prefix.concat(tail), localRows: rebaseBubbles(previous, index, cut) };
  }
  return { previousRows: previous.filter(backendRows), localRows: previous };
}

/**
 * Even after the steer is saved, the next refresh may split one live reply
 * into several rows or persist only its first few characters. Match text up
 * to the end of that snapshot without consuming a later prompt or follow-up.
 */
function alignContinuation(previous: ClaudeMessage[], incoming: ClaudeMessage[]): ClaudeMessage[] {
  let start = incoming.length;
  while (start > 0 && incoming[start - 1].type === 'assistant') start--;
  if (!start || start === incoming.length || !previous[start - 1]) return previous;
  const id = getSteerIdOfMessage(incoming[start - 1]);
  if (!id || id !== getSteerIdOfMessage(previous[start - 1]) || !isSteeredUserMessage(incoming[start - 1])) return previous;

  const replies = incoming.slice(start);
  const saved = savedText(replies);
  if (!saved) return previous;
  let offset = 0;
  for (let i = start; i < previous.length; i++) {
    const row = previous[i];
    if (row.type !== 'assistant' || row.__interTurn) break;
    const text = assistantBoundary(row).text;
    if (!text) break;
    const remaining = saved.slice(offset);
    if (text.startsWith(remaining)) {
      if (text === remaining && i + 1 === incoming.length) return previous;
      const rest = splitAssistant(row, { text: remaining, blockCount: savedBlockCount(row, replies, 0) })?.[1];
      return [...incoming, ...(rest ? [rest] : []), ...previous.slice(i + 1)];
    }
    if (!remaining.startsWith(text)) break;
    offset += text.length;
  }
  return previous;
}

export function alignSteerRows(previous: ClaudeMessage[], incoming: ClaudeMessage[]) {
  const { previousRows, localRows } = alignLocalBubbles(previous, incoming);
  return { previousRows: alignContinuation(previousRows, incoming), localRows };
}
