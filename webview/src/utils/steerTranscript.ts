import type { ClaudeContentOrResultBlock, ClaudeMessage, ClaudeRawMessage } from '../types';
import { assistantRaw } from './rawMessage';
import { isCompactionRow, isSteeredUserMessage, isToolResultOnlyUserMessage } from './turnScope';

type Boundary = NonNullable<ClaudeMessage['steerBoundary']>;

function precedingAssistant(messages: ClaudeMessage[], end: number): number {
  for (let i = end - 1; i >= 0; i--) {
    const row = messages[i];
    // After projection a summary is a notification, not a user row.
    if (isCompactionRow(row)) break;
    if (row.type === 'assistant') return i;
    if (row.type !== 'user') continue;
    const continuesTurn = isToolResultOnlyUserMessage(row)
      || (!row.steerDeferred && (!!row.steerId || isSteeredUserMessage(row)));
    if (!continuesTurn) break;
  }
  return -1;
}

function blocksOf(message: ClaudeMessage, raw = assistantRaw(message.raw)): ClaudeContentOrResultBlock[] {
  const content = typeof raw === 'string' ? raw : raw?.message?.content ?? raw?.content;
  if (Array.isArray(content)) return content;
  return content ? [{ type: 'text', text: content }] : [];
}

function textOf(row: ClaudeMessage, blocks: ClaudeContentOrResultBlock[]): string {
  return row.content || blocks.map(block => block.type === 'text' ? block.text : '').join('');
}

/**
 * Capture the visible assistant position for a steer. Taken at dispatch and
 * again when a live fold confirms the CLI carried the message into the next
 * tool result; the result receipt can arrive after all the text.
 */
export function captureSteerBoundary(messages: ClaudeMessage[]): Boundary {
  const assistant = messages[precedingAssistant(messages, messages.length)];
  // An early steer still has a known position. A missing boundary is
  // reserved for legacy bubbles reconciled by text instead of attempt ID.
  if (!assistant) return { text: '', blockCount: 0 };
  // A new steer in the gap belongs to the next assistant. An existing
  // steer, even one captured at offset zero, still splits the closed row.
  if (assistant.__compactClosed) return { text: '', blockCount: 0, afterClosed: true };
  return assistantBoundary(assistant);
}

export function assistantBoundary(assistant: ClaudeMessage): Boundary {
  const blocks = blocksOf(assistant);
  return { text: textOf(assistant, blocks), blockCount: blocks.length };
}

/**
 * A call the history already saved before a cut stays in the first segment,
 * even when it started after the visible boundary was captured.
 */
export function savedBlockCount(live: ClaudeMessage, saved: ClaudeMessage[], blockCount: number): number {
  const ids = new Set<string>();
  for (const row of saved) {
    for (const block of blocksOf(row)) if (block.type === 'tool_use' && block.id) ids.add(block.id);
  }
  let count = blockCount;
  blocksOf(live).forEach((block, index) => {
    if (block.type === 'tool_use' && block.id && ids.has(block.id)) count = Math.max(count, index + 1);
  });
  return count;
}

/**
 * Separator between text blocks in `content`. Streaming rows concatenate the
 * deltas; with streaming off Java joins text blocks with "\n"
 * (MessageParser.extractFromArrayContent).
 */
function textSeparator(content: string, blocks: ClaudeContentOrResultBlock[]): string {
  let joined = '';
  let concatenated = '';
  for (const block of blocks) {
    if (block.type !== 'text') continue;
    if (joined) joined += '\n';
    joined += block.text ?? '';
    concatenated += block.text ?? '';
  }
  return content === joined && joined !== concatenated ? '\n' : '';
}

/**
 * Java extends one assistant row across a steer inside the same live segment.
 * It may append blocks or extend the same text block. Split both representations
 * at the same position, leaving tool calls intact and turn metadata on the final
 * segment only.
 */
export function splitAssistant(row: ClaudeMessage, boundary: Boundary): [ClaudeMessage, ClaudeMessage] | null {
  const source = assistantRaw(row.raw);
  const blocks = blocksOf(row, source);
  const content = textOf(row, blocks);
  if (!content.startsWith(boundary.text)) return null;
  const separator = textSeparator(content, blocks);
  const before: ClaudeContentOrResultBlock[] = [];
  const after: ClaudeContentOrResultBlock[] = [];
  let remaining = boundary.text.length;
  let counted = 0;
  for (const [index, block] of blocks.entries()) {
    if (block.type !== 'text') {
      (index < boundary.blockCount || remaining > 0 ? before : after).push(block);
      continue;
    }
    const text = block.text ?? '';
    // Java adds the separator only once some text precedes this block.
    if (separator && counted > 0 && remaining > 0) {
      remaining -= Math.min(remaining, separator.length);
    }
    const cut = Math.min(remaining, text.length);
    if (cut) before.push({ ...block, text: text.slice(0, cut) });
    if (cut < text.length) after.push({ ...block, text: text.slice(cut) });
    remaining -= cut;
    counted += cut;
  }
  if (content.length === boundary.text.length && !after.length) return null;

  const raw: ClaudeRawMessage = typeof source === 'object' && source ? { ...source } : {};
  if (raw.message) raw.message = { ...raw.message, content: after };
  if (!raw.message || raw.content !== undefined) raw.content = after;
  return [
    {
      type: 'assistant', timestamp: row.timestamp, content: boundary.text,
      raw: { type: 'assistant', message: { content: before } },
    },
    { ...row, content: content.slice(boundary.text.length), raw },
  ];
}

/**
 * Project only confirmed, webview-local folds. Keep Java's row count and the
 * streaming buffer untouched. Walk backwards so multiple cuts in the same row
 * still refer to the original prefix. Persisted history already has real rows.
 */
export function projectSteerTranscript(messages: ClaudeMessage[]): ClaudeMessage[] {
  let result = messages;
  const emptyPrefix: ClaudeMessage = { type: 'assistant' };
  for (let i = messages.length - 1; i >= 0; i--) {
    const bubble = messages[i];
    if (!bubble.steerBoundary || !bubble.steered || bubble.steerPending || bubble.steerUnconfirmed) continue;
    const index = precedingAssistant(messages, i);
    if (index < 0 || (messages[index].__compactClosed && bubble.steerBoundary.afterClosed)) continue;
    if (result[index] === emptyPrefix) continue;
    const parts = splitAssistant(result[index], bubble.steerBoundary);
    if (!parts) continue;
    if (result === messages) result = [...messages];
    // A steer can precede the first delta. Keep the original indices until
    // the reverse walk finishes, then omit the empty streaming placeholder.
    result[index] = parts[0].content || blocksOf(parts[0]).length ? parts[0] : emptyPrefix;
    result.splice(i + 1, 0, parts[1]);
  }
  return result === messages ? messages : result.filter(row => row !== emptyPrefix);
}
