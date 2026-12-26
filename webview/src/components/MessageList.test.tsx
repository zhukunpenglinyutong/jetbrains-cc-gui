import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRef, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ClaudeMessage, ClaudeContentBlock, ToolResultBlock } from '../types';
import { MessageList } from './MessageList';
import { reconcileMessageKeys, type MessageKeySnapshot } from '../utils/messageUtils';

// Mock MessageItem to keep this suite focused on list-level paging behaviour.
vi.mock('./MessageItem', () => ({
  MessageItem: ({ messageKey, message }: { messageKey: string; message: ClaudeMessage }) => {
    const [localState, setLocalState] = useState('initial');
    return (
      <div
        data-testid="message-item"
        data-key={messageKey}
        data-type={message.type}
        data-local-state={localState}
        onClick={() => setLocalState('preserved')}
      >
        {message.content}
      </div>
    );
  },
}));

vi.mock('./WaitingIndicator', () => ({
  default: () => <div data-testid="waiting-indicator">waiting</div>,
}));

vi.mock('./ContextMenu', () => ({
  ContextMenu: () => null,
}));

vi.mock('../hooks/useContextMenu.js', () => ({
  useContextMenu: () => ({
    visible: false,
    x: 0,
    y: 0,
    savedRange: null,
    selectedText: '',
    open: vi.fn(),
    close: vi.fn(),
  }),
  copySelection: vi.fn(),
}));

const t = ((key: string, opts?: Record<string, unknown>) => {
  if (key === 'chat.showEarlierMessages') {
    const count = opts?.count ?? 0;
    return `Show ${count} earlier`;
  }
  if (key === 'chat.showEarlierTurns') {
    return `Show ${opts?.count ?? 0} earlier turns (${opts?.remaining ?? 0} remaining)`;
  }
  if (key === 'chat.loadEarlierTurns') {
    return `Load ${opts?.count ?? 0} earlier turns (${opts?.remaining ?? 0} remaining)`;
  }
  if (key === 'chat.loadingEarlierTurns') return 'Loading earlier turns...';
  return key;
}) as never;

function makeMessages(count: number, idPrefix = 'm'): ClaudeMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    type: i % 2 === 0 ? 'user' : 'assistant',
    content: `message ${i}`,
    id: `${idPrefix}-${i}`,
  }) as unknown as ClaudeMessage);
}

function makeToolDenseTurns(turnCount: number): ClaudeMessage[] {
  return Array.from({ length: turnCount }, (_, turn) => [
    { type: 'user', content: `user ${turn}`, id: `user-${turn}` },
    { type: 'assistant', content: `thinking ${turn}`, id: `thinking-${turn}` },
    {
      type: 'assistant',
      content: `tool ${turn}`,
      id: `tool-${turn}`,
      raw: { content: [{ type: 'tool_use', id: `call-${turn}`, name: 'Read', input: {} }] },
    },
    {
      type: 'user',
      content: '[tool_result]',
      id: `result-${turn}`,
      raw: { content: [{ type: 'tool_result', tool_use_id: `call-${turn}`, content: 'ok' }] },
    },
    { type: 'assistant', content: `answer ${turn}`, id: `answer-${turn}` },
  ]).flat() as unknown as ClaudeMessage[];
}

const noopGetText = (m: ClaudeMessage) => m.content ?? '';
const noopGetBlocks = (_m: ClaudeMessage): ClaudeContentBlock[] => [];
const noopFindToolResult = (_id: string | undefined, _i: number): ToolResultBlock | null => null;
const noopExtractMd = (_m: ClaudeMessage) => '';
const keysFor = (messages: ClaudeMessage[]) =>
  reconcileMessageKeys(messages, undefined, 'test-session').keys;

function StableMessageList({
  messages,
}: {
  messages: ClaudeMessage[];
}) {
  const previousRef = useRef<MessageKeySnapshot | undefined>(undefined);
  const snapshot = useMemo(
    () => reconcileMessageKeys(messages, previousRef.current, 'test-session'),
    [messages],
  );
  useLayoutEffect(() => {
    previousRef.current = snapshot;
  }, [snapshot]);
  return (
    <MessageList
      messages={messages}
      messageKeys={snapshot.keys}
      streamingActive
      isThinking
      loading={false}
      loadingStartTime={null}
      t={t}
      getMessageText={noopGetText}
      getContentBlocks={noopGetBlocks}
      findToolResult={noopFindToolResult}
      extractMarkdownContent={noopExtractMd}
      messagesEndRef={createRef<HTMLDivElement>()}
    />
  );
}

function messageList(messages: ClaudeMessage[], currentProvider?: string, currentSessionId?: string) {
  return (
    <MessageList
      messages={messages}
      messageKeys={keysFor(messages)}
      streamingActive={false}
      isThinking={false}
      loading={false}
      loadingStartTime={null}
      t={t}
      getMessageText={noopGetText}
      getContentBlocks={noopGetBlocks}
      findToolResult={noopFindToolResult}
      extractMarkdownContent={noopExtractMd}
      messagesEndRef={createRef<HTMLDivElement>()}
      currentProvider={currentProvider}
      currentSessionId={currentSessionId}
    />
  );
}

function renderList(messages: ClaudeMessage[]) {
  return render(messageList(messages));
}

describe('MessageList paged collapse', () => {
  afterEach(() => {
    cleanup();
    delete window.sendToJava;
    delete window.__codexHistoryPageInfo;
    delete window.__claudeHistoryPageInfo;
  });

  it('does not re-extract unchanged message tools across 30 text updates', () => {
    const historical: ClaudeMessage = { type: 'assistant', content: 'history' };
    const getBlocks = vi.fn((_message: ClaudeMessage): ClaudeContentBlock[] => [{ type: 'tool_use', id: 'pending', name: 'Read', input: {} }]);
    const lookup = vi.fn(noopFindToolResult);
    const endRef = createRef<HTMLDivElement>();
    const view = (tail: string) => <MessageList
      messages={[historical, { type: 'assistant', content: tail }]}
      messageKeys={['historical', 'tail']}
      streamingActive isThinking={false} loading={false} loadingStartTime={null}
      t={t} getMessageText={noopGetText} getContentBlocks={getBlocks}
      findToolResult={lookup} extractMarkdownContent={noopExtractMd} messagesEndRef={endRef}
    />;
    const { rerender } = render(view(''));
    for (let index = 0; index < 30; index += 1) rerender(view('x'.repeat(index + 1)));
    expect(getBlocks.mock.calls.filter(([message]) => message === historical)).toHaveLength(1);
    expect(lookup).toHaveBeenCalledTimes(32);
  });

  it('keeps the revealed page without reading 1,000 old prompts on each reply update', () => {
    const messages = makeMessages(2_000);
    let reads = 0;
    for (const message of messages) {
      if (message.type === 'user') message.raw = { get content() { reads++; return undefined; } };
    }
    const prefix = messages.slice(0, -1);
    const view = (step: number) => <StableMessageList
      messages={[...prefix, { ...messages.at(-1)!, content: `reply ${step}` }]}
    />;
    const { rerender } = render(view(0));
    fireEvent.click(screen.getByText('Show 5 earlier turns (995 remaining)'));
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    for (let step = 1; step <= 30; step++) rerender(view(step));
    expect(reads).toBe(0);
    expect(screen.getByText('Show 5 earlier turns (990 remaining)')).toBeTruthy();
    expect(screen.getAllByTestId('message-item')[0].textContent).toBe('message 1980');
    expect(screen.getByText('reply 30')).toBeTruthy();
  });

  it('recounts turns after a middle correction, a tail role change or a history prepend', () => {
    const messages = makeMessages(14);
    const { rerender } = render(messageList(messages, 'codex', 'session'));
    const firstVisible = () => screen.getAllByTestId('message-item')[0].textContent;
    expect(firstVisible()).toBe('message 4');
    const corrected = messages.slice();
    corrected[6] = { ...messages[6], content: '[tool_result]' };
    rerender(messageList(corrected, 'codex', 'session'));
    expect(firstVisible()).toBe('message 2');
    const question = [...corrected.slice(0, -1), { ...messages.at(-1)!, type: 'user' as const }];
    rerender(messageList(question, 'codex', 'session'));
    expect(firstVisible()).toBe('message 4');
    rerender(messageList(corrected, 'codex', 'session'));
    expect(firstVisible()).toBe('message 2');
    rerender(messageList([...makeMessages(2, 'earlier'), ...corrected], 'codex', 'session'));
    expect(firstVisible()).toBe('message 2');
    expect(screen.getByText('Show 2 earlier turns (2 remaining)')).toBeTruthy();
  });

  it('renders all messages when there are at most five user turns', () => {
    renderList(makeMessages(10));
    expect(screen.getAllByTestId('message-item')).toHaveLength(10);
    expect(screen.queryByText(/Show.*earlier/)).toBeNull();
  });

  it('collapses earlier complete turns when there are more than five user turns', () => {
    const { container } = renderList(makeMessages(50));
    expect(screen.getAllByTestId('message-item')).toHaveLength(10);
    const indicator = container.querySelector('.collapsed-messages-indicator');
    expect(indicator).toBeTruthy();
    expect(indicator?.textContent).toBe('Show 5 earlier turns (20 remaining)');
  });

  it('reveals five complete turns per click instead of expanding everything', () => {
    const { container } = renderList(makeMessages(100));
    expect(screen.getAllByTestId('message-item')).toHaveLength(10);

    const indicator = container.querySelector('.collapsed-messages-indicator');
    expect(indicator?.textContent).toBe('Show 5 earlier turns (45 remaining)');
    fireEvent.click(indicator!);
    expect(screen.getAllByTestId('message-item')).toHaveLength(20);

    fireEvent.click(container.querySelector('.collapsed-messages-indicator')!);
    expect(screen.getAllByTestId('message-item')).toHaveLength(30);
  });

  it('removes the indicator once everything is revealed', () => {
    const { container } = renderList(makeMessages(16));
    const indicator = container.querySelector('.collapsed-messages-indicator');
    expect(indicator?.textContent).toBe('Show 3 earlier turns (3 remaining)');

    fireEvent.click(indicator!);
    expect(screen.getAllByTestId('message-item')).toHaveLength(16);
    expect(container.querySelector('.collapsed-messages-indicator')).toBeNull();
  });

  it('never starts rendering in the middle of an assistant and tool chain', () => {
    const { container } = renderList(makeToolDenseTurns(8));
    const visible = screen.getAllByTestId('message-item');

    expect(visible).toHaveLength(25);
    expect(visible[0].textContent).toBe('user 3');
    expect(container.querySelector('.collapsed-messages-indicator')?.textContent)
      .toBe('Show 3 earlier turns (3 remaining)');
  });

  it('tolerates malformed raw content blocks from history transport', () => {
    const messages = makeMessages(14);
    messages[0] = {
      ...messages[0],
      raw: { content: [null, 'unexpected'] },
    } as unknown as ClaudeMessage;

    expect(() => renderList(messages)).not.toThrow();
    expect(screen.getAllByTestId('message-item')).toHaveLength(10);
  });

  it('reports human turn boundaries and the visible window to the directory', () => {
    const onTurnWindowChange = vi.fn();
    const messages = makeMessages(60);
    const endRef = createRef<HTMLDivElement>();
    const { rerender, container } = render(
      <MessageList
        messages={messages}
        messageKeys={keysFor(messages)}
        streamingActive={false}
        isThinking={false}
        loading={false}
        loadingStartTime={null}
        t={t}
        getMessageText={noopGetText}
        getContentBlocks={noopGetBlocks}
        findToolResult={noopFindToolResult}
        extractMarkdownContent={noopExtractMd}
        messagesEndRef={endRef}
        onTurnWindowChange={onTurnWindowChange}
      />
    );

    expect(onTurnWindowChange).toHaveBeenLastCalledWith({ startIndexes: Array.from({ length: 30 }, (_, i) => i * 2), hiddenTurns: 25 });

    // Reveal one chunk
    const indicator = container.querySelector('.collapsed-messages-indicator');
    fireEvent.click(indicator!);
    expect(onTurnWindowChange).toHaveBeenLastCalledWith(expect.objectContaining({ hiddenTurns: 20 }));

    // Trigger a session switch via first-message-id change
    rerender(
      <MessageList
        messages={makeMessages(50, 'session2')}
        messageKeys={keysFor(makeMessages(50, 'session2'))}
        streamingActive={false}
        isThinking={false}
        loading={false}
        loadingStartTime={null}
        t={t}
        getMessageText={noopGetText}
        getContentBlocks={noopGetBlocks}
        findToolResult={noopFindToolResult}
        extractMarkdownContent={noopExtractMd}
        messagesEndRef={endRef}
        onTurnWindowChange={onTurnWindowChange}
      />
    );
    expect(onTurnWindowChange).toHaveBeenLastCalledWith(expect.objectContaining({ hiddenTurns: 20 }));
  });

  it('keeps one steer correction inside its turn instead of splitting the preview', () => {
    // 附加 1: a transcript where turn 1 carries two corrections — a folded
    // steer and a reloaded row the backstop degraded to unconfirmed (its
    // replay lost the steered flag, only the attempt id survives). Counting
    // either as a human turn start splits the single turn at the correction:
    // the directory preview then shows the prompt (and corrections) with the
    // answer hidden behind the pagination boundary. Prompt + corrections +
    // answer must stay one turn.
    const messages = [
      { type: 'user', content: 'Question 1', id: 'q1' },
      { type: 'assistant', content: 'Opening', id: 'a1' },
      { type: 'user', content: 'Use B', id: 's1', steered: true, steerId: 'steer-1', raw: { steered: true, steerId: 'steer-1' } },
      { type: 'assistant', content: 'Middle', id: 'a2' },
      { type: 'user', content: 'Use C', id: 's2', steerUnconfirmed: true, raw: { steerId: 'steer-2' } },
      { type: 'assistant', content: 'Answer', id: 'a3' },
      { type: 'user', content: 'Question 2', id: 'q2' },
      { type: 'assistant', content: 'Answer 2', id: 'a4' },
    ] as unknown as ClaudeMessage[];
    const onTurnWindowChange = vi.fn();
    render(
      <MessageList
        messages={messages}
        messageKeys={keysFor(messages)}
        streamingActive={false}
        isThinking={false}
        loading={false}
        loadingStartTime={null}
        t={t}
        getMessageText={noopGetText}
        getContentBlocks={noopGetBlocks}
        findToolResult={noopFindToolResult}
        extractMarkdownContent={noopExtractMd}
        messagesEndRef={createRef<HTMLDivElement>()}
        onTurnWindowChange={onTurnWindowChange}
      />,
    );

    // Two human turns: indices 0 and 6 — neither steer row is a boundary.
    expect(onTurnWindowChange).toHaveBeenLastCalledWith(expect.objectContaining({ startIndexes: [0, 6] }));
  });

  it('treats only a non-deferred steer row as turn-continuing', () => {
    // A deferred steer ran as its own separate turn (turnScope's continuesTurn
    // rule): it legitimately starts a new boundary, unlike an injected one.
    const messages = [
      { type: 'user', content: 'Question 1', id: 'q1' },
      { type: 'assistant', content: 'Opening', id: 'a1' },
      { type: 'user', content: 'Use B', id: 's1', steerDeferred: true },
      { type: 'assistant', content: 'Answer', id: 'a2' },
    ] as unknown as ClaudeMessage[];
    const onTurnWindowChange = vi.fn();
    render(
      <MessageList
        messages={messages}
        messageKeys={keysFor(messages)}
        streamingActive={false}
        isThinking={false}
        loading={false}
        loadingStartTime={null}
        t={t}
        getMessageText={noopGetText}
        getContentBlocks={noopGetBlocks}
        findToolResult={noopFindToolResult}
        extractMarkdownContent={noopExtractMd}
        messagesEndRef={createRef<HTMLDivElement>()}
        onTurnWindowChange={onTurnWindowChange}
      />,
    );

    expect(onTurnWindowChange).toHaveBeenLastCalledWith(expect.objectContaining({ startIndexes: [0, 2] }));
  });

  it('resets revealed turns when id-less history messages switch sessions', () => {
    const firstSession = makeMessages(40).map(({ id: _id, ...message }, index) => ({
      ...message,
      timestamp: `2026-07-16T10:00:${String(index).padStart(2, '0')}.000Z`,
    })) as ClaudeMessage[];
    const secondSession = makeMessages(40).map(({ id: _id, ...message }, index) => ({
      ...message,
      timestamp: `2026-07-17T10:00:${String(index).padStart(2, '0')}.000Z`,
    })) as ClaudeMessage[];
    const endRef = createRef<HTMLDivElement>();
    const { container, rerender } = render(
      <MessageList
        messages={firstSession}
        messageKeys={keysFor(firstSession)}
        streamingActive={false}
        isThinking={false}
        loading={false}
        loadingStartTime={null}
        t={t}
        getMessageText={noopGetText}
        getContentBlocks={noopGetBlocks}
        findToolResult={noopFindToolResult}
        extractMarkdownContent={noopExtractMd}
        messagesEndRef={endRef}
      />
    );

    fireEvent.click(container.querySelector('.collapsed-messages-indicator')!);
    expect(screen.getAllByTestId('message-item')).toHaveLength(20);

    rerender(
      <MessageList
        messages={secondSession}
        messageKeys={keysFor(secondSession)}
        streamingActive={false}
        isThinking={false}
        loading={false}
        loadingStartTime={null}
        t={t}
        getMessageText={noopGetText}
        getContentBlocks={noopGetBlocks}
        findToolResult={noopFindToolResult}
        extractMarkdownContent={noopExtractMd}
        messagesEndRef={endRef}
      />
    );

    expect(screen.getAllByTestId('message-item')).toHaveLength(10);
  });

  const page = {
    pageId: 'page-1', sessionId: 'session-1', mode: 'replace', fromTurn: 70,
    toTurn: 100, totalTurns: 100, hasMore: true, loadedMessageCount: 20,
  } as const;

  it('resets pending pagination and uses only the new provider cache for the same session ID', () => {
    const messages = makeMessages(4);
    window.sendToJava = vi.fn();
    window.__codexHistoryPageInfo = { ...page, source: 'native', cursor: 'native-cursor' };
    const { container, rerender } = render(messageList(messages, 'codex', page.sessionId));
    const indicator = () => container.querySelector('.collapsed-messages-indicator');
    fireEvent.click(indicator()!);
    expect(window.sendToJava).toHaveBeenCalledWith(
      'load_codex_history_page:{"sessionId":"session-1","cursor":"native-cursor"}',
    );
    rerender(messageList(messages, 'claude', page.sessionId));
    expect(indicator()).toBeNull();
    act(() => {
      window.dispatchEvent(new CustomEvent('claude-history-page-info', { detail: { ...page, fromTurn: 12 } }));
    });
    fireEvent.click(indicator()!);
    expect(window.sendToJava).toHaveBeenLastCalledWith(
      'load_claude_history_page:{"sessionId":"session-1","beforeTurn":12}',
    );
    rerender(messageList(messages, 'codex', page.sessionId));
    expect(indicator()?.textContent).toBe('Load 30 earlier turns (70 remaining)');
  });

  it.each(['codex', 'claude'])('ignores unrelated history metadata and errors while %s loads', provider => {
    const other = provider === 'codex' ? 'claude' : 'codex';
    window.sendToJava = vi.fn();
    window.__claudeHistoryPageInfo = page;
    window.__codexHistoryPageInfo = page;
    const { container } = render(messageList(makeMessages(4), provider, page.sessionId));
    const button = container.querySelector('.collapsed-messages-indicator')!;
    fireEvent.click(button);
    const emit = (name: string, detail: object) => act(() => {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    });
    emit(`${other}-history-page-error`, { sessionId: page.sessionId });
    expect(button.textContent).toBe('Loading earlier turns...');
    emit(`${other}-history-page-info`, { ...page, fromTurn: 5 });
    emit(`${provider}-history-page-error`, { sessionId: 'another' });
    emit(`${provider}-history-page-info`, { ...page, sessionId: 'another' });
    fireEvent.click(button);
    expect(window.sendToJava).toHaveBeenCalledTimes(1);
    emit(`${provider}-history-page-error`, { sessionId: page.sessionId });
    expect(button.textContent).toBe('Load 30 earlier turns (70 remaining)');
    fireEvent.click(button);
    expect(window.sendToJava).toHaveBeenCalledTimes(2);
  });

  it('requests the previous disk page only after all loaded turns are revealed', () => {
    const sendToJava = vi.fn();
    window.sendToJava = sendToJava;
    const { container } = render(messageList(makeMessages(20), 'codex', page.sessionId));

    act(() => {
      window.dispatchEvent(new CustomEvent('codex-history-page-info', { detail: page }));
    });

    fireEvent.click(container.querySelector('.collapsed-messages-indicator')!);
    expect(container.querySelector('.collapsed-messages-indicator')?.textContent)
      .toBe('Load 30 earlier turns (70 remaining)');

    fireEvent.click(container.querySelector('.collapsed-messages-indicator')!);
    expect(sendToJava).toHaveBeenCalledWith(
      'load_codex_history_page:{"sessionId":"session-1","beforeTurn":70,"sequenceAtRequest":0}',
    );
    expect(container.querySelector('.collapsed-messages-indicator')?.textContent)
      .toBe('Loading earlier turns...');
  });
});

describe('MessageList container behaviour', () => {
  afterEach(cleanup);

  it('preserves the live assistant component when a tool snapshot adds its UUID', () => {
    const initialMessage: ClaudeMessage = {
      type: 'assistant',
      content: '',
      timestamp: '2026-07-28T09:00:00.000Z',
      isStreaming: true,
      __turnId: 42,
      raw: {
        message: {
          content: [{ type: 'thinking', thinking: 'Working through it' }],
        },
      },
    };
    const renderMessageList = (messages: ClaudeMessage[]) => <StableMessageList messages={messages} />;
    const { rerender } = render(renderMessageList([initialMessage]));
    const liveItem = screen.getByTestId('message-item');

    fireEvent.click(liveItem);
    expect(liveItem.getAttribute('data-local-state')).toBe('preserved');

    const toolSnapshot: ClaudeMessage = {
      ...initialMessage,
      raw: {
        uuid: 'backend-assistant-uuid',
        message: {
          content: [
            { type: 'thinking', thinking: 'Working through it' },
            { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/example' } },
          ],
        },
      },
    };
    rerender(renderMessageList([toolSnapshot]));

    expect(screen.getByTestId('message-item')).toBe(liveItem);
    expect(liveItem.getAttribute('data-key')).toBe('test-session:turn-42');
    expect(liveItem.getAttribute('data-local-state')).toBe('preserved');

    rerender(renderMessageList([{ ...toolSnapshot, __turnId: undefined }]));

    expect(screen.getByTestId('message-item')).toBe(liveItem);
    expect(liveItem.getAttribute('data-key')).toBe('test-session:turn-42');
    expect(liveItem.getAttribute('data-local-state')).toBe('preserved');
  });

  it('preserves a UUID-keyed replay message when a runtime turn ID is attached', () => {
    const replayMessage: ClaudeMessage = {
      type: 'assistant',
      content: '',
      timestamp: '2026-07-28T09:00:00.000Z',
      raw: {
        uuid: 'replay-assistant-uuid',
        message: {
          content: [{ type: 'thinking', thinking: 'Resuming the thought' }],
        },
      },
    };
    const renderMessageList = (message: ClaudeMessage) => <StableMessageList messages={[message]} />;
    const { rerender } = render(renderMessageList(replayMessage));
    const replayItem = screen.getByTestId('message-item');

    fireEvent.click(replayItem);
    rerender(renderMessageList({ ...replayMessage, isStreaming: true, __turnId: 43 }));

    expect(screen.getByTestId('message-item')).toBe(replayItem);
    expect(replayItem.getAttribute('data-key')).toBe('test-session:replay-assistant-uuid');
    expect(replayItem.getAttribute('data-local-state')).toBe('preserved');
  });

  it('uses the latest message index for isLast even when paginated', () => {
    const messages = makeMessages(40);
    renderList(messages);
    const items = screen.getAllByTestId('message-item');
    const last = items[items.length - 1];
    // The last item must correspond to messages[39]
    expect(last.textContent).toBe('message 39');
  });

  it('renders waiting indicator when loading', () => {
    const endRef = createRef<HTMLDivElement>();
    render(
      <MessageList
        messages={makeMessages(3)}
        messageKeys={keysFor(makeMessages(3))}
        streamingActive={false}
        isThinking={false}
        loading={true}
        loadingStartTime={Date.now()}
        t={t}
        getMessageText={noopGetText}
        getContentBlocks={noopGetBlocks}
        findToolResult={noopFindToolResult}
        extractMarkdownContent={noopExtractMd}
        messagesEndRef={endRef}
      />
    );
    expect(screen.getByTestId('waiting-indicator')).toBeTruthy();
  });
});

describe('MessageList conversation zoom', () => {
  afterEach(cleanup);

  // Ctrl+wheel scales this root through --chat-zoom; the input area lives outside of it.
  it('marks its root as the conversation zoom target', () => {
    const { container } = renderList(makeMessages(2));

    expect(container.firstElementChild?.className).toBe('conversation-zoom');
    expect(screen.getAllByTestId('message-item')).toHaveLength(2);
  });
});
