import { describe, expect, it } from 'vitest';
import {
  computeStatusScopeMessages,
  finalizeTodosForSettledTurn,
  findLatestConversationTurnStart,
  isSteeredUserMessage,
  selectLatestSubagentTurn,
  sliceLatestConversationTurn,
} from './turnScope';
import type { ClaudeMessage, SubagentInfo, TodoItem } from '../types';

const userMsg = (content: string): ClaudeMessage => ({ type: 'user', content });
const assistantMsg = (): ClaudeMessage => ({ type: 'assistant', content: 'ok' });

describe('computeStatusScopeMessages', () => {
  it('uses the full conversation when not streaming', () => {
    const messages = [userMsg('a'), assistantMsg()];
    expect(computeStatusScopeMessages(false, false, [], messages, false)).toBe(messages);
    expect(computeStatusScopeMessages(false, true, [], messages, true)).toBe(messages);
  });

  it('keeps the full conversation while streaming when async agents are present', () => {
    // The reported symptom: a run_in_background agent started in an earlier turn
    // keeps running after the main turn settles; a later turn (agent report /
    // new user request) starts streaming and narrowing would drop its card.
    const messages = [userMsg('a'), assistantMsg()];
    const latest = [userMsg('b'), assistantMsg()];
    expect(computeStatusScopeMessages(true, true, latest, messages, true)).toBe(messages);
    expect(computeStatusScopeMessages(true, true, [], messages, false)).toBe(messages);
  });

  it('narrows to the latest turn while streaming, no async agents, with tool use', () => {
    const latest = [userMsg('b'), assistantMsg()];
    const messages = [userMsg('a'), assistantMsg(), ...latest];
    expect(computeStatusScopeMessages(true, false, latest, messages, true)).toBe(latest);
  });

  it('widens to the full conversation when the latest turn carries no tool use', () => {
    const messages = [userMsg('a'), assistantMsg()];
    expect(computeStatusScopeMessages(true, false, [assistantMsg()], messages, false)).toBe(messages);
  });

  it('widens when the latest-turn slice is empty', () => {
    const messages = [userMsg('a'), assistantMsg()];
    expect(computeStatusScopeMessages(true, false, [], messages, false)).toBe(messages);
  });
});

const subagent = (overrides: Partial<SubagentInfo>): SubagentInfo => ({
  id: 'tu_1',
  type: 'research',
  description: 'task',
  status: 'running',
  messageIndex: 0,
  ...overrides,
});

describe('finalizeTodosForSettledTurn', () => {
  const todos: TodoItem[] = [{ content: 'Implement', status: 'in_progress' }];

  it('preserves Codex plan state when the main turn settles', () => {
    expect(finalizeTodosForSettledTurn(todos, false, 'codex')).toEqual(todos);
  });

  it('keeps agy update_steps state authoritative when the main turn settles', () => {
    expect(finalizeTodosForSettledTurn(todos, false, 'gemini')).toEqual(todos);
  });

  it('keeps the existing Claude settled-task behavior', () => {
    expect(finalizeTodosForSettledTurn(todos, false, 'claude')).toEqual([
      { content: 'Implement', status: 'completed' },
    ]);
  });
});

describe('selectLatestSubagentTurn', () => {
  const user = (content: string): ClaudeMessage => ({ type: 'user', content });
  const assistant = (): ClaudeMessage => ({ type: 'assistant' });

  it('keeps an earlier background agent visible while the next turn starts another agent', () => {
    const messages = [user('first'), assistant(), user('second'), assistant()];
    const first = subagent({ id: 'first', messageIndex: 1, isAsync: true });
    const second = subagent({ id: 'second', messageIndex: 3, isAsync: true });
    expect(selectLatestSubagentTurn(messages, [first, second])).toEqual([first, second]);
  });

  it('keeps only the most recent turn containing valid extracted subagents', () => {
    const messages = [user('first'), assistant(), user('second'), assistant()];
    const first = subagent({ id: 'first', messageIndex: 1 });
    const second = subagent({ id: 'second', messageIndex: 3 });

    expect(selectLatestSubagentTurn(messages, [first, second])).toEqual([second]);
  });

  it('keeps the previous valid turn when a later turn produced no valid subagent', () => {
    const messages = [user('first'), assistant(), user('noise-only'), assistant()];
    const first = subagent({ id: 'first', messageIndex: 1 });

    expect(selectLatestSubagentTurn(messages, [first])).toEqual([first]);
  });

  it('keeps all valid subagents from the selected turn', () => {
    const messages = [user('first'), assistant(), assistant()];
    const first = subagent({ id: 'first', messageIndex: 1 });
    const second = subagent({ id: 'second', messageIndex: 2 });

    expect(selectLatestSubagentTurn(messages, [first, second])).toEqual([first, second]);
  });
});

it.each([undefined, { messagesSummarized: 4 }])('retains the original prompt across Claude summary metadata %o', summarizeMetadata => {
  const summary: ClaudeMessage = { type: 'user', raw: { isCompactSummary: true, summarizeMetadata } };
  const rows = [userMsg('prompt'), assistantMsg(), summary, assistantMsg()];
  const agents = [subagent({ messageIndex: 1 }), subagent({ id: 'second', messageIndex: 3 })];
  expect(sliceLatestConversationTurn(rows)).toEqual(rows);
  expect(selectLatestSubagentTurn(rows, agents)).toEqual(agents);
});

describe('steered rows are not turn starts', () => {
  const steeredUser = (content: string, steerId = 'steer-1'): ClaudeMessage => ({
    type: 'user',
    content,
    raw: { steered: true, steerId },
  });

  it('skips a steered row when finding the latest turn start', () => {
    const messages = [userMsg('original question'), assistantMsg(), steeredUser('use the other file')];

    expect(findLatestConversationTurnStart(messages)).toBe(0);
    expect(sliceLatestConversationTurn(messages)).toEqual(messages);
  });

  it('matches the baseline exactly when no row is steered', () => {
    const messages = [userMsg('first'), assistantMsg(), userMsg('second'), assistantMsg()];

    // Same result as the pre-change scan: the last non-tool-result user row.
    expect(findLatestConversationTurnStart(messages)).toBe(2);
    expect(sliceLatestConversationTurn(messages)).toEqual(messages.slice(2));
  });

  it('does not treat a steered row as a turn start for subagent scoping', () => {
    // turn start 0, assistant, steered insert, assistant
    const messages = [userMsg('first'), assistantMsg(), steeredUser('insert'), assistantMsg()];
    const beforeInsert = subagent({ id: 'before', messageIndex: 1 });
    const afterInsert = subagent({ id: 'after', messageIndex: 3 });

    // Both subagents resolve to the original question's turn: the steered row
    // is not a turn start, so neither agent is filtered out as an older turn.
    expect(selectLatestSubagentTurn(messages, [beforeInsert, afterInsert]))
      .toEqual([beforeInsert, afterInsert]);
  });

  it('recognises a steered user row and ignores other message types', () => {
    expect(isSteeredUserMessage(steeredUser('insert'))).toBe(true);
    expect(isSteeredUserMessage(userMsg('plain'))).toBe(false);
    expect(isSteeredUserMessage({ type: 'assistant', raw: { steered: true } })).toBe(false);
    expect(isSteeredUserMessage({ type: 'user', raw: 'not-an-object' })).toBe(false);
  });
});
