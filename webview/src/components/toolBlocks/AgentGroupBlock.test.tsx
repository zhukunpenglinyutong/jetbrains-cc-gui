import { act, fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import type { ClaudeContentBlock, ClaudeMessage, SubagentHistoryResponse, SubagentInfo, ToolResultBlock } from '../../types';
import { applySubagentHistoryCompletion, extractSubagentsFromMessages } from '../../hooks/useSubagents';
import { useCodexSubagentStatusPolling } from '../../hooks/useCodexSubagentStatusPolling';
import { mergeSubagentHistory, toSubagentHistoryResponse } from '../../hooks/windowCallbacks/subagentHistoryMerge';
import { CODEX_SUBAGENT_STATUS_SETTLED_EVENT } from '../../utils/codexStatusRequestTracker';
import AgentGroupBlock from './AgentGroupBlock';

const mockSendBridgeEvent = vi.fn();
let mockHistories: Record<string, SubagentHistoryResponse> = {};
let mockSubagentStates: SubagentInfo[] = [];
let mockProvider = 'codex';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../utils/bridge', () => ({
  sendBridgeEvent: (...args: unknown[]) => mockSendBridgeEvent(...args),
}));

vi.mock('../../utils/expandedState', () => ({
  getPersistedExpanded: () => false,
  setPersistedExpanded: () => undefined,
}));

vi.mock('../../contexts/SubagentContext', () => ({
  useSubagentHistories: () => mockHistories,
  useSessionId: () => 'session-1',
  useSessionProvider: () => mockProvider,
  useGetToolResultRaw: () => () => null,
  useTaskEvent: () => undefined,
  useSubagentStates: (toolUseId?: string) => (
    toolUseId
      ? mockSubagentStates.filter((agent) => (agent.toolUseId ?? agent.id) === toolUseId)
      : mockSubagentStates
  ),
}));

vi.mock('../MessageItem/ContentBlockRenderer', () => ({
  ContentBlockRenderer: () => null,
}));

describe('AgentGroupBlock', () => {
  beforeEach(() => {
    mockSendBridgeEvent.mockReset();
    mockHistories = {};
    mockSubagentStates = [];
    mockProvider = 'codex';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([1, 2])('shows the native prompt in each of %i child process cards', childCount => {
    const prompt = 'Inspect the compact request and report its terminal result.';
    if (childCount > 1) mockSubagentStates = Array.from({ length: childCount }, (_, index) => ({
      id: `native-child-${index}`, toolUseId: 'native-spawn', agentId: `child-${index}`, type: 'review', description: '',
      status: 'running', isAsync: true, messageIndex: 0, prompt,
    }));
    const { container } = render(<AgentGroupBlock
      agentBlock={{ type: 'tool_use', id: 'native-spawn', name: 'spawn_agent', input: { native: true, prompt } }}
      followingBlocks={[]} messageIndex={0} isStreaming isLastMessage isThinking={false}
      findToolResult={() => null} />);
    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    expect(Array.from(container.querySelectorAll('.subagent-prompt-card'), card => card.textContent))
      .toEqual(Array(childCount).fill(prompt));
  });

  it('shows the invoke_subagent child Prompt on the one-child card', () => {
    const prompt = 'Read the story and implement it — the spec is the sole source of truth.';
    const { container } = render(<AgentGroupBlock
      agentBlock={{
        type: 'tool_use',
        id: 'call-sub',
        name: 'invoke_subagent',
        input: {
          Subagents: [{ Role: 'Full-Stack Developer', Prompt: prompt }],
          toolSummary: 'Launch subagent to implement story 3-2',
        },
      }}
      followingBlocks={[]} messageIndex={0} isStreaming isLastMessage isThinking={false}
      findToolResult={() => null} />);
    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    expect(container.querySelector('.subagent-prompt-card')?.textContent).toBe(prompt);
  });

  it('shares native completion and report with the StatusPanel instead of showing a launch receipt', () => {
    mockSubagentStates = [{ id: 'native-spawn', type: 'reviewer', description: '', status: 'completed',
      isAsync: true, messageIndex: 0, agentId: 'native-child', agentPath: '/root/reviewer', resultText: 'Review finished' }];
    const { container } = render(<AgentGroupBlock
      agentBlock={{ type: 'tool_use', id: 'native-spawn', name: 'spawn_agent', input: { task_name: 'reviewer' } } as ClaudeContentBlock}
      followingBlocks={[]} messageIndex={0} isStreaming={false} isLastMessage isThinking={false}
      findToolResult={() => ({ type: 'tool_result', tool_use_id: 'native-spawn', content: '{"task_name":"/root/reviewer"}' })}
    />);
    expect(container.querySelector('.tool-status-indicator.completed')).not.toBeNull();
    expect(container.querySelector('.tool-title-text')?.textContent).toBe('tools.agent');
    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    expect(container.textContent).toContain('Review finished');
    expect(container.textContent).toContain('/root/reviewer');
    expect(container.textContent).not.toContain('{"task_name"');
  });

  it('uses safe spawn identity and loads details from a status-only snapshot', () => {
    const opaqueMessage = 'gAAAAABopaque-transport-content';
    mockHistories = { 'call-agent-group': { success: true, status: 'running' } };
    const agentBlock = {
      type: 'tool_use',
      id: 'call-agent-group',
      name: 'spawn_agent',
      input: { task_name: '/root/reviewer', message: opaqueMessage, prompt: opaqueMessage },
    } as ClaudeContentBlock;

    const { container } = render(
      <AgentGroupBlock
        agentBlock={agentBlock}
        followingBlocks={[]}
        messageIndex={0}
        isStreaming={false}
        isLastMessage
        isThinking={false}
        findToolResult={() => null}
      />,
    );

    expect(container.querySelector('.task-header')?.textContent).toContain('reviewer');
    expect(container.textContent).not.toContain(opaqueMessage);

    fireEvent.click(container.querySelector('.task-header') as HTMLElement);
    expect(mockSendBridgeEvent).toHaveBeenCalledWith(
      'load_subagent_session',
      expect.stringContaining('"toolUseId":"call-agent-group"'),
    );
  });

  it('gives only B card B status and transcript when two Reviewer cards both lack an initial ID and B completes first', () => {
    mockProvider = 'gemini';
    const idB = '22222222-2222-4222-8222-222222222222';
    const blockA: ClaudeContentBlock = {
      type: 'tool_use',
      id: 'call_reviewer_a',
      name: 'invoke_subagent',
      input: { Role: 'Reviewer', TypeName: 'research', Prompt: 'Inspect standards' },
    };
    const blockB: ClaudeContentBlock = {
      type: 'tool_use',
      id: 'call_reviewer_b',
      name: 'invoke_subagent',
      input: { Role: 'Reviewer', TypeName: 'research', Prompt: 'Inspect spec' },
    };
    const messages: ClaudeMessage[] = [
      {
        type: 'assistant',
        content: '',
        raw: { message: { content: [blockA, blockB] } },
      },
      {
        type: 'user',
        content: '',
        raw: {
          content: [
            { type: 'tool_result', tool_use_id: 'call_reviewer_a', content: '' },
            { type: 'tool_result', tool_use_id: 'call_reviewer_b', content: '' },
          ],
        },
      },
      {
        type: 'assistant',
        content: '',
        raw: {
          message: {
            content: [{ type: 'tool_use', id: 'call_manage', name: 'manage_subagents', input: { Action: 'list' } }],
          },
        },
      },
      {
        type: 'user',
        content: '',
        raw: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_manage',
              content: `[{"role":"Reviewer","type":"research","conversationId":"${idB}","state":"idle"}]`,
            },
          ],
        },
      },
    ];

    const getBlocks = (msg: ClaudeMessage): ClaudeContentBlock[] => {
      const raw = msg.raw as { message?: { content?: ClaudeContentBlock[] }; content?: ClaudeContentBlock[] } | undefined;
      return raw?.message?.content ?? raw?.content ?? [];
    };
    const findResult = (toolUseId?: string): ToolResultBlock | null => (
      toolUseId === 'call_reviewer_a' || toolUseId === 'call_reviewer_b'
        ? { type: 'tool_result', tool_use_id: toolUseId, content: '' }
        : toolUseId === 'call_manage'
          ? {
            type: 'tool_result',
            tool_use_id: 'call_manage',
            content: `[{"role":"Reviewer","type":"research","conversationId":"${idB}","state":"idle"}]`,
          }
          : null
    );

    const transcriptB: SubagentHistoryResponse = {
      success: true,
      provider: 'gemini',
      toolUseId: 'call_reviewer_b',
      agentId: idB,
      status: 'completed',
      completed: true,
      messages: [
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'Reviewer B checked spec details' },
              { type: 'text', text: 'Reviewer B final verdict' },
            ],
          },
        },
      ],
    };
    // Index under both call_reviewer_b and idB to ensure card A cannot even hit idB via a stolen agentId
    mockHistories = {
      call_reviewer_b: transcriptB,
      [idB]: transcriptB,
    };
    const extracted = extractSubagentsFromMessages(messages, getBlocks, findResult, () => null);
    mockSubagentStates = applySubagentHistoryCompletion(extracted, mockHistories);

    const { container } = render(
      <div>
        <div data-testid="card-a">
          <AgentGroupBlock
            agentBlock={blockA}
            followingBlocks={[]}
            messageIndex={0}
            isStreaming={false}
            isLastMessage
            isThinking={false}
            findToolResult={findResult}
          />
        </div>
        <div data-testid="card-b">
          <AgentGroupBlock
            agentBlock={blockB}
            followingBlocks={[]}
            messageIndex={0}
            isStreaming={false}
            isLastMessage
            isThinking={false}
            findToolResult={findResult}
          />
        </div>
      </div>,
    );

    const cardA = container.querySelector('[data-testid="card-a"]') as HTMLElement;
    const cardB = container.querySelector('[data-testid="card-b"]') as HTMLElement;

    expect(cardA.querySelector('.tool-status-indicator.pending')).not.toBeNull();
    expect(cardA.querySelector('.tool-status-indicator.completed')).toBeNull();
    expect(cardB.querySelector('.tool-status-indicator.completed')).not.toBeNull();

    // Open both cards and verify only B renders B's ID and transcript
    fireEvent.click(cardA.querySelector('.task-header') as HTMLElement);
    fireEvent.click(cardB.querySelector('.task-header') as HTMLElement);

    expect(cardB.textContent).toContain('Reviewer B checked spec details');
    expect(cardB.textContent).toContain('Reviewer B final verdict');
    expect(cardB.textContent).toContain(idB);

    expect(cardA.textContent).not.toContain('Reviewer B checked spec details');
    expect(cardA.textContent).not.toContain('Reviewer B final verdict');
    expect(cardA.textContent).not.toContain(idB);
  });

  it('transitions a closed Gemini card from running to completed when a delayed receipt arrives on background poll', () => {
    vi.useFakeTimers();
    mockProvider = 'gemini';
    const delayedId = '99e8e096-d115-439c-bd6e-77a426a159eb';
    const block: ClaudeContentBlock = {
      type: 'tool_use',
      id: 'call_delayed_receipt',
      name: 'invoke_subagent',
      input: { Role: 'Reviewer', TypeName: 'research', Prompt: 'Audit delayed commit' },
    };
    const messages: ClaudeMessage[] = [
      { type: 'assistant', content: '', raw: { message: { content: [block] } } },
      {
        type: 'user',
        content: '',
        raw: { content: [{ type: 'tool_result', tool_use_id: 'call_delayed_receipt', content: '' }] },
      },
    ];
    const getBlocks = (msg: ClaudeMessage): ClaudeContentBlock[] => {
      const raw = msg.raw as { message?: { content?: ClaudeContentBlock[] }; content?: ClaudeContentBlock[] } | undefined;
      return raw?.message?.content ?? raw?.content ?? [];
    };
    const findResult = (toolUseId?: string): ToolResultBlock | null => (
      toolUseId === 'call_delayed_receipt'
        ? { type: 'tool_result', tool_use_id: 'call_delayed_receipt', content: '' }
        : null
    );

    let pushStatuses!: (statuses: Array<{
      toolUseId: string;
      agentId?: string;
      success: boolean;
      status: 'running' | 'completed';
      completed: boolean;
      resultText?: string;
      error?: string;
    }>) => void;

    function ClosedCardHarness() {
      const [histories, setHistories] = useState<Record<string, SubagentHistoryResponse>>({});
      mockHistories = histories;
      const extracted = extractSubagentsFromMessages(messages, getBlocks, findResult, () => null);
      const subagents = applySubagentHistoryCompletion(extracted, histories);
      mockSubagentStates = subagents;
      useCodexSubagentStatusPolling({
        subagents,
        currentSessionId: 'session-1',
        currentProvider: 'gemini',
      });
      pushStatuses = (statuses) => {
        const lastCall = mockSendBridgeEvent.mock.calls.at(-1);
        const requestId = JSON.parse(String(lastCall?.[1] ?? '{}')).requestId as string | undefined;
        const batch = { sessionId: 'session-1', provider: 'gemini', requestId, statuses };
        window.dispatchEvent(new CustomEvent(CODEX_SUBAGENT_STATUS_SETTLED_EVENT, { detail: batch }));
        setHistories((prev) => {
          const next = { ...prev };
          for (const snapshot of statuses) {
            const key = snapshot.toolUseId || snapshot.agentId;
            if (!key) continue;
            next[key] = mergeSubagentHistory(prev[key], toSubagentHistoryResponse(snapshot, batch));
          }
          return next;
        });
      };
      return (
        <AgentGroupBlock
          agentBlock={block}
          followingBlocks={[]}
          messageIndex={0}
          isStreaming={false}
          isLastMessage
          isThinking={false}
          findToolResult={findResult}
        />
      );
    }

    const { container } = render(<ClosedCardHarness />);
    const header = container.querySelector('.task-header') as HTMLElement;

    // Card starts closed and running, and immediately polls by toolUseId without an agentId
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.tool-status-indicator.pending')).not.toBeNull();
    expect(mockSendBridgeEvent).toHaveBeenCalledTimes(1);
    expect(mockSendBridgeEvent.mock.calls[0][0]).toBe('load_subagent_statuses');
    expect(JSON.parse(String(mockSendBridgeEvent.mock.calls[0][1])).agents).toEqual([
      { toolUseId: 'call_delayed_receipt' },
    ]);

    // Poll 1 arrives before SQLite commits the launch receipt -> card stays running & closed
    act(() => {
      pushStatuses([{
        toolUseId: 'call_delayed_receipt',
        success: false,
        status: 'running',
        completed: false,
        error: 'Subagent log not found yet',
      }]);
    });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.tool-status-indicator.pending')).not.toBeNull();

    // Next 2s poll fires while card remains closed
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(mockSendBridgeEvent).toHaveBeenCalledTimes(2);

    // Poll 2 resolves toolUseId -> delayedId and reports completion
    act(() => {
      pushStatuses([{
        toolUseId: 'call_delayed_receipt',
        agentId: delayedId,
        success: true,
        status: 'completed',
        completed: true,
        resultText: 'Delayed completion',
      }]);
    });

    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.tool-status-indicator.completed')).not.toBeNull();
    expect(mockSendBridgeEvent.mock.calls.every(([event]) => event === 'load_subagent_statuses')).toBe(true);

    // Out-of-order response carrying agentId: null must not wipe the resolved agentId
    const afterLateNull = mergeSubagentHistory(
      mockHistories.call_delayed_receipt,
      {
        toolUseId: 'call_delayed_receipt',
        agentId: null as unknown as undefined,
        success: false,
        status: 'running',
        completed: false,
      },
    );
    expect(afterLateNull.agentId).toBe(delayedId);
    expect(afterLateNull.completed).toBe(true);

    // Polling stops once the closed card reaches completed
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(mockSendBridgeEvent).toHaveBeenCalledTimes(2);
  });
});
