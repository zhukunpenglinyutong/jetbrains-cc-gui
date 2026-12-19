import type { ClaudeMessage } from '../../types';
import { findLatestConversationTurnStart, isCompactionRow } from '../../utils/turnScope';

/**
 * Pour every tool_use_id carried by tool_result blocks inside one message's raw
 * into the supplied accumulator.
 *
 * Writing into a caller-provided Set (instead of returning a fresh one) lets
 * {@link findUnresolvedToolUseIds} fold every message into a single pass
 * without per-message intermediate allocations. A no-op when the message has
 * no usable raw or no tool_result blocks.
 */
const harvestToolResultIdsInto = (
  message: ClaudeMessage | undefined,
  target: Set<string>,
): void => {
  if (!message?.raw) return;
  const rawObj = typeof message.raw === 'string' ? JSON.parse(message.raw) : message.raw;
  const content = rawObj?.content ?? rawObj?.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content as Array<{ type?: string; tool_use_id?: string }>) {
    if (block?.type === 'tool_result' && block.tool_use_id) {
      target.add(block.tool_use_id);
    }
  }
};

/** A late result can resolve a call from any segment of the same prompt. */
export function findUnresolvedToolUseIds(
  messages: readonly ClaudeMessage[],
  scope: 'lastTurn' | 'all',
  deniedIds: ReadonlySet<string> | undefined,
): string[] {
  const idsToAdd: string[] = [];
  try {
    const prompt = scope === 'lastTurn' ? findLatestConversationTurnStart(messages) : -1;
    if (scope === 'all' || prompt >= 0 || messages.some(isCompactionRow)) {
      const rows = prompt >= 0 ? messages.slice(prompt + 1) : messages;
      // Pass 1: gather every tool_result id in the selected turn or history.
      const resolvedIds = new Set<string>();
      for (const msg of rows) {
        harvestToolResultIdsInto(msg, resolvedIds);
      }
      // Pass 2: flag every assistant tool_use without a matching result.
      for (const msg of rows) {
        if (msg.type !== 'assistant' || !msg.raw) continue;
        const rawObj = typeof msg.raw === 'string' ? JSON.parse(msg.raw) : msg.raw;
        const content = rawObj?.content ?? rawObj?.message?.content;
        if (!Array.isArray(content)) continue;
        for (const block of content as Array<{ type?: string; id?: string; name?: string }>) {
          if (block?.type === 'tool_use' && block.id
              && block.name !== 'codex_user_input'
              && !resolvedIds.has(block.id)
              && !deniedIds?.has(block.id)) {
            idsToAdd.push(block.id);
          }
        }
      }
      return idsToAdd;
    }

    // A partial window with no prompt or cut can only identify the last tool group.
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.type !== 'assistant' || !msg.raw) continue;
      const rawObj = typeof msg.raw === 'string' ? JSON.parse(msg.raw) : msg.raw;
      const content = rawObj.content || rawObj.message?.content;
      if (!Array.isArray(content)) continue;

      const toolUses = content.filter(
        (block: { type?: string; id?: string }) =>
          block.type === 'tool_use' && block.id,
      ) as Array<{ type: string; id: string; name?: string }>;
      if (toolUses.length === 0) continue;

      // Java emits a separate user row for each parallel result.
      const existingResultIds = new Set<string>();
      for (let j = i + 1; j < messages.length; j++) {
        const follower = messages[j];
        if (follower?.type !== 'user') break;
        harvestToolResultIdsInto(follower, existingResultIds);
      }

      for (const tu of toolUses) {
        if (tu.name !== 'codex_user_input' && !existingResultIds.has(tu.id) && !deniedIds?.has(tu.id)) {
          idsToAdd.push(tu.id);
        }
      }
      break;
    }
  } catch (e) {
    console.error('[Frontend] Error in collectUnresolvedToolUseIds:', e);
  }
  return idsToAdd;
}
