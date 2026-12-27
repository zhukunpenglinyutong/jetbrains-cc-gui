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
  protectLiveUses = false,
): void => {
  if (!message?.raw) return;
  const rawObj = typeof message.raw === 'string' ? JSON.parse(message.raw) : message.raw;
  const content = rawObj?.content ?? rawObj?.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content as Array<{ type?: string; tool_use_id?: string; id?: string }>) {
    if (block?.type === 'tool_result' && block.tool_use_id) {
      target.add(block.tool_use_id);
    } else if (protectLiveUses && block?.type === 'tool_use' && block.id) {
      target.add(block.id);
    }
  }
};

/** Results from any row can settle a call, but only calls before limit can be interrupted. */
function appendUnresolvedFromHistory(
  rows: readonly ClaudeMessage[],
  limit: number,
  deniedIds: ReadonlySet<string> | undefined,
  idsToAdd: string[],
): void {
  const resolvedIds = new Set<string>();
  for (let index = 0; index < rows.length; index++) {
    harvestToolResultIdsInto(rows[index], resolvedIds, index >= limit);
  }
  for (let index = 0; index < limit; index++) {
    const msg = rows[index];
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
}

/** Without a prompt or compaction boundary, only the last tool group can be identified. */
function appendUnresolvedFromPartialWindow(
  messages: readonly ClaudeMessage[],
  deniedIds: ReadonlySet<string> | undefined,
  idsToAdd: string[],
): void {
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
}

/** A late result can resolve a call from any segment of the same prompt. */
export function findUnresolvedToolUseIds(
  messages: readonly ClaudeMessage[],
  scope: 'lastTurn' | 'all' | 'previousTurns',
  deniedIds: ReadonlySet<string> | undefined,
): string[] {
  // Keep IDs collected before a malformed row or block interrupts the scan.
  const idsToAdd: string[] = [];
  try {
    const prompt = scope === 'lastTurn' ? findLatestConversationTurnStart(messages) : -1;
    if (scope !== 'lastTurn' || prompt >= 0 || messages.some(isCompactionRow)) {
      const rows = prompt >= 0 ? messages.slice(prompt + 1) : messages;
      // A late receipt or reuse of the same ID by the live turn prevents a
      // global denial. Only earlier turns can be interrupted during a prepend.
      const limit = scope === 'previousTurns'
        ? Math.max(0, findLatestConversationTurnStart(rows))
        : rows.length;
      appendUnresolvedFromHistory(rows, limit, deniedIds, idsToAdd);
    } else {
      appendUnresolvedFromPartialWindow(messages, deniedIds, idsToAdd);
    }
  } catch (e) {
    console.error('[Frontend] Error in collectUnresolvedToolUseIds:', e);
  }
  return idsToAdd;
}
