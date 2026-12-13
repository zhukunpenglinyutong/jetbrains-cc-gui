import { cleanup, render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ClaudeContentBlock, ClaudeMessage, ToolResultBlock } from '../../types';
import { extractMarkdownContent } from '../../utils/copyUtils';
import { MessageItem } from './MessageItem';
import { useChatComputations } from '../../hooks/useChatComputations';
import { useMessageProcessing } from '../../hooks/useMessageProcessing';

vi.mock('../MarkdownBlock', () => ({
  default: ({ content }: { content: string }) => <div data-testid="markdown-block">{content}</div>,
}));

vi.mock('../toolBlocks', () => ({
  ReadToolBlock: () => <div data-testid="read-tool-block">read</div>,
  ReadToolGroupBlock: () => <div data-testid="read-tool-group-block">read-group</div>,
  EditToolBlock: () => <div data-testid="edit-tool-block">edit</div>,
  EditToolGroupBlock: () => <div data-testid="edit-tool-group-block">edit-group</div>,
  BashToolBlock: () => <div data-testid="bash-tool-block">bash</div>,
  BashToolGroupBlock: () => <div data-testid="bash-tool-group-block">bash-group</div>,
  SearchToolGroupBlock: () => <div data-testid="search-tool-group-block">search-group</div>,
  AgentGroupBlock: () => <div data-testid="agent-group-block">agent</div>,
}));

vi.mock('./ContentBlockRenderer', () => ({
  ContentBlockRenderer: ({ block }: { block: ClaudeContentBlock }) => (
    <div data-testid={`content-block-${block.type}`}>{block.type}</div>
  ),
}));

vi.mock('./ProviderNotConfiguredCard', () => ({
  ProviderNotConfiguredCard: () => <div data-testid="provider-not-configured-card">provider-card</div>,
}));
vi.mock('./providerNotConfigured', () => ({
  isProviderNotConfiguredError: () => false,
}));

const t = ((key: string, opts?: Record<string, string>) => {
  const translations: Record<string, string> = {
    'markdown.copyMessage': '复制消息',
    'markdown.copySuccess': '已复制',
    'chat.streamingConnected': '已连接',
    'chat.totalDuration': '本次耗时',
    'chat.tokenUsage': '输入 {{input}} / 输出 {{output}}',
    'chat.tokenUsageDetail': '本轮合计 — 输入 {{input}} · 缓存写入 {{cacheWrite}} · 缓存读取 {{cacheRead}} · 输出 {{output}}',
    'chat.tokenUsageThinking': '思考 {{thinking}}',
    'chat.cacheHitsWithRatio': '（缓存命中 {{tokens}}，{{ratio}}）',
  };
  let result = translations[key] ?? key;
  if (opts) {
    for (const [k, v] of Object.entries(opts)) {
      result = result.replace(`{{${k}}}`, v);
    }
  }
  return result;
}) as any;

const getMessageText = (message: ClaudeMessage) => message.content ?? '';

const getContentBlocks = (message: ClaudeMessage): ClaudeContentBlock[] => {
  const raw = message.raw;
  if (!raw || typeof raw !== 'object') {
    return [];
  }

  const content = Array.isArray(raw.content)
    ? raw.content
    : Array.isArray(raw.message?.content)
      ? raw.message.content
      : [];

  return content as ClaudeContentBlock[];
};

const findToolResult = (_toolId: string | undefined, _messageIndex: number): ToolResultBlock | null => null;

it('leaves no message surface or divider for terminal polling wrappers', () => {
  const { container } = renderMessageItem({ type: 'assistant', content: 'Tool: exec', raw: { message: { content: [
    { type: 'tool_use', id: 'poll', name: 'exec', input: { patch: 'text(await tools.write_stdin({session_id:1,chars:""}));' } },
  ] } } });
  expect(container.querySelector('.message')).toBeNull();
  cleanup();
});

it.each([false, true])('leaves no message surface for local computations with streaming=%s', streamingActive => {
  const { container } = renderMessageItem({ type: 'assistant', raw: { content: [
    { type: 'tool_use', id: 'local', name: 'Promise.resolve', input: { code: 'Promise.resolve(ALL_TOOLS)' } },
  ] } }, { currentProvider: 'codex', isLast: true, streamingActive });
  expect(container.querySelector('.message')).toBeNull();
  expect(container.textContent).toBe('');
  cleanup();
});

it.each([false, true])('keeps commands in one batch across local computations with streaming=%s', streamingActive => {
  const message: ClaudeMessage = { type: 'assistant', raw: { content: [
    { type: 'tool_use', id: 'first-command', name: 'bash', input: { command: 'pwd' } },
    { type: 'tool_use', id: 'local', name: 'Promise.resolve', input: { code: 'Promise.resolve(ALL_TOOLS)' } },
    { type: 'tool_use', id: 'second-command', name: 'bash', input: { command: 'git status --short' } },
  ] } };
  renderMessageItem(message, { currentProvider: 'codex', isLast: true, streamingActive });
  expect(screen.getAllByTestId('bash-tool-group-block')).toHaveLength(1);
  expect(screen.queryByTestId('bash-tool-block')).toBeNull();
  expect(screen.queryByTestId('content-block-tool_use')).toBeNull();
  expect(getContentBlocks(message)).toHaveLength(3);
  cleanup();
});

it('does not render a memoized historical item during 30 tail text updates', () => {
  const message: ClaudeMessage = { type: 'error', content: 'historical error' };
  const sessionRef = { current: 'performance-session' };
  const histories = {};
  const { result, rerender: updateComputations, unmount: unmountComputations } = renderHook(
    ({ messages }) => useChatComputations({
      t, messages, mergedMessages: messages, subagentHistories: histories,
      customSessionTitle: null, restoredSessionTitle: null, streamingActive: true,
      currentProvider: 'claude', currentSessionId: sessionRef.current, currentSessionIdRef: sessionRef,
      getMessageText, getContentBlocks,
    }),
    { initialProps: { messages: [message] } },
  );
  const readMessageText = vi.fn(getMessageText);
  const view = () => <MessageItem
    message={message} messageIndex={0} messageKey="historical"
    isLast={false} streamingActive isThinking={false} t={t}
    getMessageText={readMessageText} getContentBlocks={getContentBlocks}
    findToolResult={result.current.findToolResult} extractMarkdownContent={extractMarkdownContent}
  />;
  const { rerender, unmount } = render(view());
  const initialCalls = readMessageText.mock.calls.length;
  expect(initialCalls).toBeGreaterThan(0);
  for (let index = 0; index < 30; index += 1) {
    updateComputations({ messages: [message, { type: 'assistant', content: 'x'.repeat(index + 1) }] });
    rerender(view());
  }
  expect(readMessageText).toHaveBeenCalledTimes(initialCalls);
  unmount();
  unmountComputations();
  cleanup();
});

function renderMessageItem(message: ClaudeMessage, options: {
  detailedOutputEnabled?: boolean; currentProvider?: string; streamingActive?: boolean; isLast?: boolean;
  getContentBlocks?: (message: ClaudeMessage) => ClaudeContentBlock[];
} = {}) {
  return render(
    <MessageItem
      message={message}
      messageIndex={0}
      messageKey="message-0"
      isLast={options.isLast ?? false}
      streamingActive={options.streamingActive ?? false}
      isThinking={false}
      t={t}
      getMessageText={getMessageText}
      getContentBlocks={options.getContentBlocks ?? getContentBlocks}
      findToolResult={findToolResult}
      extractMarkdownContent={extractMarkdownContent}
      detailedOutputEnabled={options.detailedOutputEnabled}
      currentProvider={options.currentProvider}
    />
  );
}

describe('MessageItem native thinking visibility', () => {
  it.each([
    { status: 'inProgress', streamingActive: true, thinking: '' },
    { status: 'completed', streamingActive: true, thinking: '' },
    { status: 'completed', streamingActive: false, thinking: ' \n\t' },
    { status: 'inProgress', streamingActive: false, thinking: '' },
    { status: undefined, streamingActive: false, thinking: '' },
  ])('leaves no surface or divider for empty $status native thinking', ({ status, streamingActive, thinking }) => {
    const { container } = renderMessageItem({ type: 'assistant', raw: { message: { content: [
      { type: 'thinking', thinking, native: true, status },
    ] } } }, { currentProvider: 'codex', isLast: true, streamingActive });
    expect(container.querySelector('.message')).toBeNull();
    expect(container.querySelector('.content-block')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('hides empty native thinking beside a visible reply without leaving a content row', () => {
    const { container } = renderMessageItem({ type: 'assistant', raw: { message: { content: [
      { type: 'thinking', thinking: '', native: true, status: 'completed' },
      { type: 'text', text: 'The visible reply' },
    ] } } }, { currentProvider: 'codex' });
    expect(container.querySelector('.message')).not.toBeNull();
    expect(screen.queryByTestId('content-block-thinking')).toBeNull();
    expect(screen.getByTestId('content-block-text')).toBeTruthy();
    expect(container.querySelectorAll('.content-block')).toHaveLength(1);
  });

  it('renders a top-level reply through the real content-block fallback beside an empty native item', () => {
    const message: ClaudeMessage = { type: 'assistant', content: 'The visible fallback reply', raw: { message: { content: [
      { type: 'thinking', thinking: '', native: true, status: 'completed' },
    ] } } };
    const { result } = renderHook(() => useMessageProcessing({ messages: [message], currentSessionId: 'thread', t }));
    const { container } = renderMessageItem(message, { currentProvider: 'codex',
      getContentBlocks: result.current.getContentBlocks });
    expect(container.querySelector('.message')).not.toBeNull();
    expect(screen.getByTestId('content-block-text')).toBeTruthy();
    expect(screen.queryByTestId('content-block-thinking')).toBeNull();
    expect(container.querySelectorAll('.content-block')).toHaveLength(1);
  });

  it('does not let empty native thinking split a command batch', () => {
    const { container } = renderMessageItem({ type: 'assistant', raw: { message: { content: [
      { type: 'tool_use', id: 'first', name: 'bash', input: { command: 'first' } },
      { type: 'thinking', thinking: '', native: true, status: 'completed' },
      { type: 'tool_use', id: 'second', name: 'bash', input: { command: 'second' } },
    ] } } }, { currentProvider: 'codex' });
    expect(screen.getByTestId('bash-tool-group-block')).toBeTruthy();
    expect(screen.queryByTestId('content-block-thinking')).toBeNull();
    expect(container.querySelectorAll('.content-block')).toHaveLength(1);
  });

  it('keeps a supplied native summary as a visible command-batch boundary', () => {
    const { container } = renderMessageItem({ type: 'assistant', raw: { message: { content: [
      { type: 'tool_use', id: 'first', name: 'bash', input: { command: 'first' } },
      { type: 'thinking', thinking: 'A public native summary', native: true, status: 'completed' },
      { type: 'tool_use', id: 'second', name: 'bash', input: { command: 'second' } },
    ] } } }, { currentProvider: 'codex' });
    expect(screen.getByTestId('content-block-thinking')).toBeTruthy();
    expect(screen.getAllByTestId('bash-tool-block')).toHaveLength(2);
    expect(container.querySelectorAll('.content-block')).toHaveLength(3);
  });

  it('keeps the existing Claude empty thinking block', () => {
    const { container } = renderMessageItem({ type: 'assistant', raw: { message: { content: [
      { type: 'thinking', thinking: '' },
    ] } } }, { currentProvider: 'claude', isLast: true, streamingActive: true });
    expect(container.querySelector('.message')).not.toBeNull();
    expect(screen.getByTestId('content-block-thinking')).toBeTruthy();
  });
});

describe('MessageItem user image layout', () => {
  it('shows image-only messages as attachments without an empty text bubble', () => {
    const message: ClaudeMessage = {
      type: 'user',
      raw: {
        content: [{ type: 'image', src: 'data:image/png;base64,test' }],
      } as any,
    };

    const { container } = renderMessageItem(message);

    expect(container.querySelector('.message-content')).toBeNull();
    expect(container.querySelector('.user-message-images img')).toBeTruthy();
  });

  it('keeps the normal bubble layout when a user image has visible text', () => {
    const message: ClaudeMessage = {
      type: 'user',
      raw: {
        content: [
          { type: 'image', src: 'data:image/png;base64,test' },
          { type: 'text', text: '你好' },
        ],
      } as any,
    };

    const { container } = renderMessageItem(message);

    expect(container.querySelector('.message-content')?.classList.contains('image-only')).toBe(false);
    expect(container.querySelector('.user-message-images img')).toBeTruthy();
    expect(container.querySelector('.message-content img')).toBeNull();
  });
});

describe('MessageItem copy button visibility', () => {
  it('hides the assistant copy button for tool-only messages', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Tool: shell_command',
      raw: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'shell_command',
            input: { cmd: 'git status' },
          },
        ],
      } as any,
    };

    renderMessageItem(message);

    expect(screen.getByTestId('bash-tool-block')).toBeTruthy();
    expect(screen.queryByTestId('content-block-text')).toBeNull();
    expect(screen.queryByRole('button', { name: '复制消息' })).toBeNull();
  });

  it('keeps the assistant copy button when tool output is followed by reply text', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      raw: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'shell_command',
            input: { cmd: 'git status' },
          },
          {
            type: 'text',
            text: '提交完成。',
          },
        ],
      } as any,
    };

    renderMessageItem(message);

    expect(screen.getByTestId('bash-tool-block')).toBeTruthy();
    expect(screen.getByTestId('content-block-text')).toBeTruthy();
    expect(screen.getByRole('button', { name: '复制消息' })).toBeTruthy();
  });

  it('groups consecutive exec_command blocks into the batch command tool block', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      raw: {
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'exec_command',
            input: { command: 'git status' },
          },
          {
            type: 'tool_use',
            id: 'tool-2',
            name: 'exec_command',
            input: { command: 'git diff --cached' },
          },
        ],
      } as any,
    };

    renderMessageItem(message);

    expect(screen.getByTestId('bash-tool-group-block')).toBeTruthy();
    expect(screen.queryAllByTestId('content-block-tool_use')).toHaveLength(0);
  });
  it('keeps the Agent block mounted when its tool id arrives later', () => {
    const makeMessage = (id?: string): ClaudeMessage => ({
      type: 'assistant',
      raw: {
        content: [{
          type: 'tool_use',
          ...(id ? { id } : {}),
          name: 'Task',
          input: { description: 'Inspect the project' },
        }],
      },
    } as unknown as ClaudeMessage);

    const renderAgentMessage = (message: ClaudeMessage) => (
      <MessageItem
        message={message}
        messageIndex={0}
        messageKey="message-0"
        isLast
        streamingActive
        isThinking={false}
        t={t}
        getMessageText={getMessageText}
        getContentBlocks={getContentBlocks}
        findToolResult={findToolResult}
        extractMarkdownContent={extractMarkdownContent}
      />
    );

    const { rerender } = render(renderAgentMessage(makeMessage()));
    const initialBlock = screen.getByTestId('agent-group-block');

    rerender(renderAgentMessage(makeMessage('tool-1')));

    expect(screen.getByTestId('agent-group-block')).toBe(initialBlock);
  });
});

describe('MessageItem token usage display', () => {
  it('shows whole-turn token usage without detailed extras by default', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 16000,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
        turnUsage: {
          input_tokens: 1200,
          output_tokens: 456,
        },
        turnCostUsd: 0.006,
      } as any,
    };

    renderMessageItem(message);

    expect(screen.getByText('0:16')).toBeTruthy();
    expect(screen.getByText('输入 1.2K / 输出 456')).toBeTruthy();
    expect(screen.queryByText(/\$0\.0060/)).toBeNull();
  });

  it('shows turn cost only when detailed output is enabled', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 16000,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
        turnUsage: {
          input_tokens: 1200,
          output_tokens: 456,
        },
        turnCostUsd: 0.006,
      } as any,
    };

    renderMessageItem(message, { detailedOutputEnabled: true });

    expect(screen.getByText('0:16')).toBeTruthy();
    expect(screen.getByText('输入 1.2K / 输出 456')).toBeTruthy();
    expect(screen.getByText('$0.0060')).toBeTruthy();
  });

  it('counts cache tokens in the input total and details them in the tooltip', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 10000,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
        turnUsage: {
          input_tokens: 37,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 36310,
          output_tokens: 353,
        },
      } as any,
    };

    renderMessageItem(message, { detailedOutputEnabled: true });

    // Input shows the full input side (37 + 0 + 36310 = 36347 → "36.3K"),
    // so heavy cache reads are never hidden from the user.
    const tokens = screen.getByText('输入 36.3K（缓存命中 36.3K，100%） / 输出 353');
    expect(tokens).toBeTruthy();
    expect(tokens.getAttribute('title')).toBe(
      '本轮合计 — 输入 37 · 缓存写入 0 · 缓存读取 36.3K · 输出 353'
    );
  });

  it('hides cache hit ratio when detailed output is disabled', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 10000,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
        turnUsage: {
          input_tokens: 37,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 36310,
          output_tokens: 353,
        },
      } as any,
    };

    renderMessageItem(message);

    expect(screen.getByText('输入 36.3K / 输出 353')).toBeTruthy();
    expect(screen.queryByText(/缓存命中/)).toBeNull();
  });

  it('ignores per-call usage fields (message.usage / top-level usage)', () => {
    // Regression guard: message.usage is the per-call context-occupancy value
    // for the status bar and top-level usage is the session-cumulative Codex
    // value — rendering either would misstate what the turn consumed.
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 5000,
      raw: {
        content: [{ type: 'text', text: 'Hello' }],
        usage: {
          input_tokens: 500000,
          output_tokens: 9000,
        },
        message: {
          content: [{ type: 'text', text: 'Hello' }],
          usage: {
            input_tokens: 37,
            output_tokens: 353,
          },
        },
      } as any,
    };

    renderMessageItem(message);

    expect(screen.getByText('0:05')).toBeTruthy();
    expect(screen.queryByText(/输入/)).toBeNull();
  });

  it('does not show token usage when no turnUsage is present', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 3000,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
      } as any,
    };

    renderMessageItem(message);

    expect(screen.getByText('0:03')).toBeTruthy();
    expect(screen.queryByText(/输入/)).toBeNull();
  });

  it('does not show token usage when tokens are all zero', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 3000,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
        turnUsage: {
          input_tokens: 0,
          output_tokens: 0,
        },
      } as any,
    };

    renderMessageItem(message);

    expect(screen.getByText('0:03')).toBeTruthy();
    expect(screen.queryByText(/输入/)).toBeNull();
  });

  // Story 1.9 — the CLI reports thinking_tokens (live: 207 on a trivial
  // turn). Honest accounting shows it in the per-turn footer detail ONLY
  // when the backend reported it (> 0), and it never inflates the input
  // figure (thinking is not context input per the CLI's own accounting —
  // total_tokens = input + output, excluding thinking).

  it('shows the thinking segment in the detail tooltip when the turn reports thinking tokens', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 16000,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
        turnUsage: {
          input_tokens: 1200,
          output_tokens: 456,
          thinking_tokens: 207,
        },
      } as any,
    };

    renderMessageItem(message);

    const tokens = screen.getByText('输入 1.2K / 输出 456');
    const title = tokens.getAttribute('title') ?? '';
    expect(title).toContain('思考 207');
    // Thinking must not inflate the input side: 1.2K stays 1.2K (not 1.4K).
    expect(tokens.textContent).toContain('输入 1.2K');
  });

  it('omits the thinking segment when the turn reports no thinking tokens', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 16000,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
        turnUsage: {
          input_tokens: 1200,
          output_tokens: 456,
        },
      } as any,
    };

    renderMessageItem(message);

    const tokens = screen.getByText('输入 1.2K / 输出 456');
    expect((tokens.getAttribute('title') ?? '')).not.toContain('思考');
  });

  it('omits the thinking segment for a reported zero thinking count', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Hello',
      durationMs: 16000,
      raw: {
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
        turnUsage: {
          input_tokens: 1200,
          output_tokens: 456,
          thinking_tokens: 0,
        },
      } as any,
    };

    renderMessageItem(message);

    const tokens = screen.getByText('输入 1.2K / 输出 456');
    expect((tokens.getAttribute('title') ?? '')).not.toContain('思考');
  });
});

describe('steer badge renders from raw.steered on reload', () => {
  // F-8: the history reload path stamps raw.steered only (no top-level steered),
  // so the delivered badge must not disappear after a reload.
  it('renders the delivered badge when only raw.steered is set (history reload)', () => {
    const { container } = renderMessageItem({
      type: 'user',
      content: 'steered reloaded message',
      timestamp: '2026-12-08T12:00:00.000Z',
      raw: { steered: true, steerId: 'steer-1' } as any,
    } as ClaudeMessage);

    expect(container.querySelector('.message-steer-badge-delivered')).not.toBeNull();
    cleanup();
  });

  it('labels a deferred steer as a separate turn', () => {
    const { container } = renderMessageItem({
      type: 'user', content: 'later', timestamp: '2026-12-08T12:00:00.000Z', steerDeferred: true,
    });
    expect(container.querySelectorAll('.message-steer-badge')).toHaveLength(1);
    expect(container.querySelector('.message-steer-badge-deferred')).not.toBeNull();
    cleanup();
  });

  it('does not render the delivered badge without steered', () => {
    const { container } = renderMessageItem({
      type: 'user',
      content: 'plain message',
      raw: {} as any,
    } as ClaudeMessage);

    expect(container.querySelector('.message-steer-badge-delivered')).toBeNull();
    cleanup();
  });
});
