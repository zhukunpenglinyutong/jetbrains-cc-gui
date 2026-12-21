import type { ClaudeMessage, ClaudeRawMessage, TodoItem, SubagentInfo } from '../types';
import { parseRawMessage } from './rawMessage';
import { isCompactBoundaryMessage } from './messageUtils';

export function isToolResultOnlyUserMessage(message: ClaudeMessage): boolean {
  if (message.type !== 'user') return false;
  if ((message.content ?? '').trim() === '[tool_result]') return true;

  const raw = parseRawMessage(message.raw) as ClaudeRawMessage | null;
  if (!raw) return false;

  const content = raw.content ?? raw.message?.content;
  if (!Array.isArray(content)) return false;

  return content.some((block) =>
    block && typeof block === 'object' && (block as { type?: string }).type === 'tool_result',
  );
}

/**
 * A user row that continues a running turn instead of starting a new one:
 * local optimistic bubbles and persisted rows both carry a steered flag.
 *
 * A steered row is an insert into a turn that is already running, not the start
 * of a new one: it must not become a rewind anchor, or rewinding would cut the
 * turn at the inserted remark instead of the original question.
 */
export function isSteeredUserMessage(message: ClaudeMessage): boolean {
  if (message.type !== 'user') return false;
  if (message.steered === true) return true;
  const raw = message.raw;
  if (!raw || typeof raw !== 'object') return false;
  return raw.steered === true;
}

export function findLatestConversationTurnStart(messages: readonly ClaudeMessage[]): number {
  return findConversationTurnStartAt(messages, messages.length - 1);
}

/** A row inserted where compaction divides the live assistant transcript. */
export function isCompactionRow(message: ClaudeMessage): boolean {
  if (isCompactBoundaryMessage(message)) return true;
  if (message.type !== 'user' && message.type !== 'notification') return false;
  const raw = typeof message.raw === 'object' ? message.raw : undefined;
  // Claude partial summaries also carry summarizeMetadata, without the native checkpoint flag.
  return raw?.isCompactSummary === true && !raw.codexSnapshot && !raw.codexAuthoritative
    && (raw.summarizeMetadata as { native?: boolean } | undefined)?.native !== true;
}

/** Steers and tool results continue the same reply. Only native Codex summaries own a snapshot. */
export function getStreamingTurnRole(message: ClaudeMessage): 'user' | 'assistant' | undefined {
  const raw = typeof message.raw === 'object' ? message.raw : undefined;
  if (raw?.isCompactSummary && !(raw.codexSnapshot || raw.codexAuthoritative)) return;
  if (message.type === 'assistant') return 'assistant';
  if (message.type === 'user' && !isToolResultOnlyUserMessage(message) && !isSteeredUserMessage(message)) return 'user';
}

/** Stop at the current prompt so a matching prefix cannot revive an older answer. */
export function findStreamingAssistantIndex(messages: ClaudeMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (isCompactionRow(message)) break;
    const role = getStreamingTurnRole(message);
    if (role === 'assistant') return message.__compactClosed === true ? -1 : i;
    if (role === 'user') break;
  }
  return -1;
}

export function sliceLatestConversationTurn(messages: ClaudeMessage[]): ClaudeMessage[] {
  const start = findLatestConversationTurnStart(messages);
  return start >= 0 ? messages.slice(start) : [];
}

/**
 * Decide which message slice feeds the StatusPanel-derived lists (subagents,
 * todos). While a turn is streaming, the scope narrows to the latest turn so
 * settled sync tool progress from older turns does not clutter the panel; once
 * settled, the full conversation is shown. A run_in_background agent is the
 * exception: it starts in an older turn but keeps running after that turn
 * settles, and its terminal report lands in a later turn. Narrowing would drop
 * the agent's card while the user waits for it to return, so a session that
 * contains any async agent keeps the full conversation in scope.
 */
export function computeStatusScopeMessages(
  streamingActive: boolean,
  hasAsyncAgents: boolean,
  latestTurnMessages: ClaudeMessage[],
  messages: ClaudeMessage[],
  latestTurnHasToolUse: boolean,
): ClaudeMessage[] {
  if (!streamingActive) return messages;
  if (hasAsyncAgents) return messages;
  return latestTurnMessages.length > 0 && latestTurnHasToolUse ? latestTurnMessages : messages;
}

function findConversationTurnStartAt(messages: readonly ClaudeMessage[], messageIndex: number): number {
  for (let i = Math.min(messageIndex, messages.length - 1); i >= 0; i -= 1) {
    const message = messages[i];
    if (message.type !== 'user' || isToolResultOnlyUserMessage(message)) continue;
    // A compaction starts another assistant row under the original prompt.
    if (isSteeredUserMessage(message) || isCompactionRow(message)) continue;
    return i;
  }
  return -1;
}

/**
 * Keep the most recent user turn that contains at least one extracted subagent.
 * Invalid Codex spawn calls are filtered before this helper runs, so a later
 * noise-only turn cannot hide the previous turn's valid agents.
 */
export function selectLatestSubagentTurn(
  messages: ClaudeMessage[],
  subagents: SubagentInfo[],
): SubagentInfo[] {
  if (subagents.length === 0) return [];

  let latestTurnStart = Number.NEGATIVE_INFINITY;
  const turnStarts = subagents.map((subagent) => {
    const turnStart = findConversationTurnStartAt(messages, subagent.messageIndex);
    latestTurnStart = Math.max(latestTurnStart, turnStart);
    return turnStart;
  });

  return subagents.filter((agent, index) => turnStarts[index] === latestTurnStart || agent.isAsync && agent.status === 'running');
}

export function finalizeTodosForSettledTurn(
  todos: TodoItem[],
  isStreaming: boolean,
  currentProvider: string,
): TodoItem[] {
  // `update_steps` (agy) and the Codex native plan are authoritative snapshots:
  // the provider already reported which steps are terminal, so a settled turn
  // must not promote a step it left open into a finished one.
  if (isStreaming || currentProvider === 'codex' || currentProvider === 'gemini') return todos;
  return todos.map((todo) => (
    todo.status === 'in_progress'
      ? { ...todo, status: 'completed' }
      : todo
  ));
}

export function finalizeSubagentsForSettledTurn(subagents: SubagentInfo[], _isStreaming: boolean): SubagentInfo[] {
  // A settled main turn is not evidence that a run_in_background agent ended:
  // the launch turn completes while the sidechain may still be running. Async
  // agents are finalized only by task_notification or by a sidechain transcript
  // ending in assistant/end_turn (resolved in useSubagents). Sync agents already
  // derive their terminal state from the Agent tool_result.
  return subagents;
}
