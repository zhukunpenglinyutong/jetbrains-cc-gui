import type { ClaudeMessage } from '../../types';
import { getToolBlocks } from '../../utils/rawMessage';
import { findLatestConversationTurnStart, isCompactionRow } from '../../utils/turnScope';

/** A live use also protects a reused ID from being denied by an older history page. */
export function collectToolResultIds(
  message: Pick<ClaudeMessage, 'raw'>,
  target: Set<string>,
  protectLiveUses = false,
): void {
  for (const block of getToolBlocks(message.raw)) {
    if (block?.type === 'tool_result' && block.tool_use_id) {
      target.add(block.tool_use_id);
    } else if (protectLiveUses && block?.type === 'tool_use' && block.id) {
      target.add(block.id);
    }
  }
}

/** Results from any row can settle a call, but only calls before limit can be interrupted. */
function appendUnresolvedFromHistory(
  rows: readonly ClaudeMessage[],
  limit: number,
  deniedIds: ReadonlySet<string> | undefined,
  idsToAdd: string[],
): void {
  const resolvedIds = new Set<string>();
  for (let index = 0; index < rows.length; index++) {
    collectToolResultIds(rows[index], resolvedIds, index >= limit);
  }
  for (let index = 0; index < limit; index++) {
    const msg = rows[index];
    if (msg.type !== 'assistant' || !msg.raw) continue;
    for (const block of getToolBlocks(msg.raw)) {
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
    const toolUses = getToolBlocks(msg.raw).filter(block => block?.type === 'tool_use');
    if (toolUses.length === 0) continue;

    // Java emits a separate user row for each parallel result.
    const existingResultIds = new Set<string>();
    for (let j = i + 1; j < messages.length; j++) {
      const follower = messages[j];
      if (follower?.type !== 'user') break;
      collectToolResultIds(follower, existingResultIds);
    }

    for (const tu of toolUses) {
      if (tu.id && tu.name !== 'codex_user_input' && !existingResultIds.has(tu.id) && !deniedIds?.has(tu.id)) {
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
