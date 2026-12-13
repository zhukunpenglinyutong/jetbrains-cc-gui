import { describe, expect, it } from 'vitest';
import type { ClaudeContentBlock, ClaudeMessage, SubagentHistoryResponse, SubagentInfo, ToolResultBlock } from '../types';
import { applySubagentHistoryCompletion, extractSubagentsFromMessages } from './useSubagents';

const assistantWithAgent = (toolUseId: string): ClaudeMessage => ({
  type: 'assistant',
  content: '',
  raw: {
    message: {
      content: [
        {
          type: 'tool_use',
          id: toolUseId,
          name: 'Agent',
          input: {
            subagent_type: 'research',
            description: '分析后端历史索引服务的设计模式',
            prompt: '分析 ClaudeHistoryIndexService',
          },
        },
      ],
    },
  },
});

const toolResultMessage = (toolUseId: string): ClaudeMessage => ({
  type: 'user',
  content: '',
  raw: {
    content: [
      {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: [{ type: 'text', text: 'final report' }],
      },
    ],
    toolUseResult: {
      status: 'completed',
      agentId: 'af5a83aa15ca39691',
      agentType: 'research',
      totalDurationMs: 62629,
      totalTokens: 110586,
      totalToolUseCount: 4,
      toolStats: { readCount: 4, searchCount: 0 },
    },
  } as any,
});

const getContentBlocks = (message: ClaudeMessage): ClaudeContentBlock[] => {
  const raw = message.raw;
  if (!raw || typeof raw === 'string') return [];
  const content = raw.message?.content ?? raw.content;
  return Array.isArray(content) ? content.filter((block): block is ClaudeContentBlock => block.type === 'tool_use') : [];
};

const findToolResult = (messages: ClaudeMessage[]) => (toolUseId?: string): ToolResultBlock | null => {
  for (const message of messages) {
    const raw = message.raw;
    if (!raw || typeof raw === 'string') continue;
    const content = raw.content ?? raw.message?.content;
    if (!Array.isArray(content)) continue;
    const result = content.find((block): block is ToolResultBlock => block.type === 'tool_result' && block.tool_use_id === toolUseId);
    if (result) return result;
  }
  return null;
};

const getToolResultRaw = (messages: ClaudeMessage[]) => (toolUseId: string) => {
  for (const message of messages) {
    const raw = message.raw;
    if (!raw || typeof raw === 'string') continue;
    const content = raw.content ?? raw.message?.content;
    if (Array.isArray(content) && content.some((block) => block.type === 'tool_result' && (block as ToolResultBlock).tool_use_id === toolUseId)) {
      return raw as Record<string, unknown>;
    }
  }
  return null;
};

describe('extractSubagentsFromMessages', () => {
  it('preserves the native spawn prompt for the shared child process view', () => {
    const messages: ClaudeMessage[] = [{ type: 'assistant', raw: {
      codexItemType: 'collabAgentToolCall', message: { content: [{ type: 'tool_use', id: 'native-spawn-prompt',
        name: 'spawn_agent', input: { native: true, receiverThreadIds: ['child'],
          prompt: 'Inspect the compact request and report its terminal result.' } }] },
    } }];
    const agents = extractSubagentsFromMessages(messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages));
    expect(agents).toMatchObject([{ agentId: 'child', prompt: 'Inspect the compact request and report its terminal result.' }]);
  });

  it('carries only a proven completed native turn into the new followup read and retains it until a different turn arrives', () => {
    const agent: SubagentInfo = { id: 'launch', agentId: 'child', type: 'review', description: '',
      status: 'running', isAsync: true, messageIndex: 0, nativeTaskId: 'followup' };
    const previous: SubagentHistoryResponse = { success: true, completed: true, status: 'completed',
      latestTurnId: 'previous-turn', latestTurnStatus: 'completed' };
    expect(applySubagentHistoryCompletion([agent], { launch: previous })[0])
      .toMatchObject({ status: 'running', nativeTaskPreviousTurnId: 'previous-turn' });
    const pending: SubagentHistoryResponse = { success: true, completed: false, status: 'running', nativeTaskId: 'followup',
      latestTurnId: 'previous-turn', latestTurnStatus: 'completed', nativeTaskPreviousTurnId: 'previous-turn' };
    expect(applySubagentHistoryCompletion([agent], { launch: pending })[0])
      .toMatchObject({ status: 'running', nativeTaskPreviousTurnId: 'previous-turn' });
    const fresh: SubagentHistoryResponse = { ...pending, latestTurnId: 'new-turn', latestTurnStatus: 'completed',
      nativeTaskPreviousTurnId: null, completed: true, status: 'completed' };
    expect(applySubagentHistoryCompletion([agent], { launch: fresh })[0].status).toBe('completed');
    expect(applySubagentHistoryCompletion([agent], { launch: fresh })[0].nativeTaskPreviousTurnId).toBeUndefined();
    expect(applySubagentHistoryCompletion([agent], { launch: { ...previous, status: 'running', completed: false } })[0]
      .nativeTaskPreviousTurnId).toBeUndefined();
    expect(applySubagentHistoryCompletion([agent], { launch: { ...previous, status: 'error', completed: false } })[0]
      .nativeTaskPreviousTurnId).toBe('previous-turn');
    expect(applySubagentHistoryCompletion([agent], { launch: { ...previous, success: false, status: 'error', completed: false } })[0]
      .nativeTaskPreviousTurnId).toBeUndefined();
  });
  it('counts every native receiver and preserves its own terminal report', () => {
    const messages: ClaudeMessage[] = [{ type: 'assistant', content: '', raw: {
      codexItemType: 'collabAgentToolCall', message: { content: [{ type: 'tool_use', id: 'native-spawn',
        name: 'spawn_agent', input: { agent_id: 'child-a', receiverThreadIds: ['child-a', 'child-b'],
          native: true, status: 'completed', agentsStates: {
            'child-a': { status: 'running' }, 'child-b': { status: 'completed', message: 'Second review finished' },
          } } }] },
    } }];
    const subagents = extractSubagentsFromMessages(messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages));
    expect(subagents).toHaveLength(2);
    expect(subagents.find(agent => agent.agentId === 'child-a')).toMatchObject({ status: 'running' });
    expect(subagents.find(agent => agent.agentId === 'child-b')).toMatchObject({ status: 'completed', resultText: 'Second review finished' });
  });

  it('joins a path-only launch to native activity without adding a duplicate agent', () => {
    const messages: ClaudeMessage[] = [{ type: 'assistant', content: '', raw: { message: { content: [
      { type: 'tool_use', id: 'path-spawn', name: 'collaboration.spawn_agent', input: { task_name: 'review_ui' } },
    ] } } }, { type: 'user', content: '', raw: { message: { content: [
      { type: 'tool_result', tool_use_id: 'path-spawn', content: '{"task_name":"/root/review_ui"}' },
    ] } } }, { type: 'assistant', content: '', raw: { codexItemType: 'subAgentActivity', message: { content: [
      { type: 'tool_use', id: 'activity-done', name: 'subAgentActivity', input: {
        agentThreadId: 'native-child', agentPath: '/root/review_ui', kind: 'completed',
      } },
    ] } } }];
    const subagents = extractSubagentsFromMessages(messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages));
    expect(subagents).toHaveLength(1);
    expect(subagents[0]).toMatchObject({ id: 'path-spawn', type: 'review_ui', agentId: 'native-child', status: 'completed' });
    expect(subagents[0].resultText).toBeUndefined();
  });

  it('restores native activity even when a paged history omits its launch', () => {
    const messages: ClaudeMessage[] = [{ type: 'assistant', content: '', raw: { codexItemType: 'subAgentActivity',
      message: { content: [{ type: 'tool_use', id: 'activity-start', name: 'subAgentActivity', input: {
        agentThreadId: 'child-only', agentPath: '/root/review_ui', kind: 'started',
      } }] } } }];
    const subagents = extractSubagentsFromMessages(messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages));
    expect(subagents).toHaveLength(1);
    expect(subagents[0]).toMatchObject({ agentId: 'child-only', agentPath: '/root/review_ui', status: 'running', isAsync: true });
  });

  it('does not turn a completed child back into running merely because a message was delivered', () => {
    const messages: ClaudeMessage[] = [{ type: 'assistant', content: '', raw: { message: { content: [
      { type: 'tool_use', id: 'completed-spawn', name: 'spawn_agent', input: { task_name: '/root/review_ui' } },
    ] } } }, ...['completed', 'interacted'].map(kind => ({ type: 'assistant', content: '', raw: {
      codexItemType: 'subAgentActivity', message: { content: [{ type: 'tool_use', id: `activity-${kind}`, name: 'subAgentActivity',
        input: { kind, agentThreadId: 'completed-child', agentPath: '/root/review_ui' } }] },
    } } as ClaudeMessage))];
    const subagents = extractSubagentsFromMessages(messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages));
    expect(subagents).toHaveLength(1);
    expect(subagents[0].status).toBe('completed');
  });

  it('opens a new native task for a verified followup and refuses the previous task cache', () => {
    const messages: ClaudeMessage[] = [{ type: 'assistant', content: '', raw: { message: { content: [
      { type: 'tool_use', id: 'restarted-spawn', name: 'spawn_agent', input: { task_name: '/root/review_ui' } },
    ] } } }, { type: 'assistant', content: '', raw: { codexItemType: 'subAgentActivity', message: { content: [
      { type: 'tool_use', id: 'old-done', name: 'subAgentActivity', input: {
        kind: 'completed', agentThreadId: 'restarted-child', agentPath: '/root/review_ui',
      } },
    ] } } }, { type: 'assistant', content: '', raw: { message: { content: [
      { type: 'tool_use', id: 'followup-one', name: 'followup_task', input: { target: '/root/review_ui' } },
    ] } } }, { type: 'assistant', content: '', raw: { codexItemType: 'subAgentActivity', message: { content: [
      { type: 'tool_use', id: 'followup-one-activity', name: 'subAgentActivity', input: {
        toolUseId: 'followup-one', kind: 'interacted', agentThreadId: 'restarted-child', agentPath: '/root/review_ui',
      } },
    ] } } }];
    const agents = extractSubagentsFromMessages(messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages));
    expect(agents[0]).toMatchObject({ status: 'running', nativeTaskId: 'followup-one' });
    expect(applySubagentHistoryCompletion(agents, { 'restarted-spawn': {
      success: true, completed: true, status: 'completed', messages: [{ type: 'assistant', content: 'Old report' }],
    } })[0].status).toBe('running');
    expect(applySubagentHistoryCompletion(agents, { 'restarted-spawn': {
      success: true, completed: true, status: 'completed', nativeTaskId: 'followup-one',
    } })[0].status).toBe('completed');
  });

  it('keeps a native launch running and learns completion from the real child state', () => {
    const nativeRow = (id: string, name: string, input: Record<string, unknown>): ClaudeMessage => ({
      type: 'assistant', content: '', raw: { codexItemType: 'collabAgentToolCall',
        message: { content: [{ type: 'tool_use', id, name, input }] } },
    });
    const spawn = nativeRow('spawn', 'spawn_agent', { agent_id: 'child', run_in_background: true,
      agentsStates: { child: { status: 'running' } }, status: 'completed' });
    const messages = [spawn];
    const extract = () => extractSubagentsFromMessages(messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages));
    expect(extract()[0]).toMatchObject({ agentId: 'child', status: 'running', isAsync: true });
    messages.push(nativeRow('wait', 'collabAgentToolCall', { agentsStates: { child: { status: 'completed' } } }));
    expect(extract()[0].status).toBe('completed');
    messages.push(nativeRow('resume', 'collabAgentToolCall', { agentsStates: { child: { status: 'pendingInit' } } }));
    expect(extract()[0].status).toBe('running');
  });
  it('retains Codex spawn_agent path metadata for history requests', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: '',
      raw: {
        message: {
          content: [{
            type: 'tool_use',
            id: 'call-spawn',
            name: 'spawn_agent',
            input: { task_name: 'audit_ui', message: 'Review anchors' },
          }],
        },
      },
    };

    const subagents = extractSubagentsFromMessages(
      [message], getContentBlocks, findToolResult([message]), getToolResultRaw([message]),
    );

    expect(subagents).toHaveLength(1);
    expect(subagents[0]).toMatchObject({
      id: 'call-spawn',
      type: 'audit_ui',
      agentPath: 'audit_ui',
      isAsync: true,
      status: 'running',
    });
    expect(subagents[0].description).toBe('');
    expect(subagents[0].prompt).toBeUndefined();
  });

  it('does not expose Codex spawn_agent message content in StatusPanel fields', () => {
    const opaqueMessage = 'gAAAAABopaque-transport-content';
    const message: ClaudeMessage = {
      type: 'assistant',
      content: '',
      raw: {
        message: {
          content: [{
            type: 'tool_use',
            id: 'call-safe-spawn',
            name: 'spawn_agent',
            input: { task_name: '/root/reviewer', message: opaqueMessage },
          }],
        },
      },
    };

    const [subagent] = extractSubagentsFromMessages(
      [message], getContentBlocks, findToolResult([message]), getToolResultRaw([message]),
    );

    expect(subagent).toMatchObject({ type: 'reviewer', description: '', agentPath: '/root/reviewer' });
    expect(subagent.prompt).toBeUndefined();
    expect(JSON.stringify(subagent)).not.toContain(opaqueMessage);
  });

  it('filters only empty spawn_agent argument parsing noise', () => {
    const messages: ClaudeMessage[] = [{
      type: 'assistant',
      content: '',
      raw: {
        message: {
          content: [{ type: 'tool_use', id: 'call-invalid-spawn', name: 'spawn_agent', input: {} }],
        },
      },
    }, {
      type: 'user',
      content: '',
      raw: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'call-invalid-spawn',
          content: 'failed to parse function arguments: EOF while parsing a value',
        }],
      },
    }];

    expect(extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages),
    )).toEqual([]);
  });

  it('retains a valid spawn_agent request that fails at runtime', () => {
    const messages: ClaudeMessage[] = [{
      type: 'assistant',
      content: '',
      raw: {
        message: {
          content: [{
            type: 'tool_use',
            id: 'call-valid-failure',
            name: 'spawn_agent',
            input: { task_name: 'reviewer', message: 'opaque' },
          }],
        },
      },
    }, {
      type: 'user',
      content: '',
      raw: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'call-valid-failure',
          content: 'permission denied while starting agent',
          is_error: true,
        }],
      },
    }];

    const subagents = extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages),
    );

    expect(subagents).toHaveLength(1);
    expect(subagents[0]).toMatchObject({ type: 'reviewer', status: 'error' });
  });

  it('attaches completed Agent result metadata including stable agent id', () => {
    const messages = [assistantWithAgent('tooluse_backend'), toolResultMessage('tooluse_backend')];

    const subagents = extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages),
    );

    expect(subagents).toHaveLength(1);
    expect(subagents[0]).toMatchObject({
      id: 'tooluse_backend',
      agentId: 'af5a83aa15ca39691',
      type: 'research',
      description: '分析后端历史索引服务的设计模式',
      status: 'completed',
      totalDurationMs: 62629,
      totalTokens: 110586,
      totalToolUseCount: 4,
    });
    expect(subagents[0].toolStats).toMatchObject({ readCount: 4 });
  });

  const assistantWithAsyncAgent = (toolUseId: string): ClaudeMessage => ({
    type: 'assistant',
    content: '',
    raw: {
      message: {
        content: [
          {
            type: 'tool_use',
            id: toolUseId,
            name: 'Agent',
            input: {
              subagent_type: 'research',
              description: '后台调研 subagent',
              prompt: '调研索引服务设计模式',
              run_in_background: true,
            },
          },
        ],
      },
    },
  });

  // Async agent (Agent tool with run_in_background:true) only gets a launch
  // acknowledgment tool_result; the terminal status arrives later via a
  // task_notification event.
  const launchAckResult = (toolUseId: string): ClaudeMessage => ({
    type: 'user',
    content: '',
    raw: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: 'Async agent launched successfully.',
        },
      ],
    } as any,
  });

  it('keeps async agent running while only the launch ack has landed', () => {
    const messages = [assistantWithAsyncAgent('tu_spawn'), launchAckResult('tu_spawn')];

    const subagents = extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages), {},
    );

    expect(subagents).toHaveLength(1);
    expect(subagents[0].status).toBe('running');
  });

  it('completes async agent from its task_notification with event-derived metadata', () => {
    const messages = [assistantWithAsyncAgent('tu_spawn'), launchAckResult('tu_spawn')];
    const taskEvents = {
      tu_spawn: {
        toolUseId: 'tu_spawn',
        status: 'completed' as const,
        summary: '后台调研完成,发现 3 处索引模式',
        totalTokens: 4200,
        totalToolUseCount: 7,
        totalDurationMs: 18000,
      },
    };

    const subagents = extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages), taskEvents,
    );

    expect(subagents).toHaveLength(1);
    expect(subagents[0]).toMatchObject({
      id: 'tu_spawn',
      status: 'completed',
      resultText: '后台调研完成,发现 3 处索引模式',
      totalTokens: 4200,
      totalToolUseCount: 7,
      totalDurationMs: 18000,
    });
  });

  it('marks async agent as error when task_notification reports failure', () => {
    const messages = [assistantWithAsyncAgent('tu_spawn')];
    const taskEvents = {
      tu_spawn: { toolUseId: 'tu_spawn', status: 'failed' as const },
    };

    const subagents = extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages), taskEvents,
    );

    expect(subagents).toHaveLength(1);
    expect(subagents[0].status).toBe('error');
  });

  it('marks a failed async launch as error when the ack tool_result is is_error', () => {
    // A validation failure (e.g. "In-process teammates cannot spawn background
    // agents") returns an is_error tool_result before the background task is
    // registered, so no task_notification ever follows - the agent must surface
    // as error, not stay stuck on "running".
    const messages: ClaudeMessage[] = [
      assistantWithAsyncAgent('tu_launch_fail'),
      {
        type: 'user',
        content: '',
        raw: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_launch_fail',
              content: 'In-process teammates cannot spawn background agents',
              is_error: true,
            },
          ],
        } as any,
      },
    ];

    const subagents = extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages), {},
    );

    expect(subagents).toHaveLength(1);
    expect(subagents[0].status).toBe('error');
  });

  it('finalizes only async agents whose sidechain history ends in end_turn', () => {
    const messages = [assistantWithAsyncAgent('tu_spawn'), launchAckResult('tu_spawn')];
    const extracted = extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages), {},
    );

    expect(applySubagentHistoryCompletion(extracted, {
      tu_spawn: { success: true, completed: false, messages: [] },
    })[0].status).toBe('running');

    expect(applySubagentHistoryCompletion(extracted, {
      tu_spawn: { success: true, completed: true, messages: [] },
    })[0].status).toBe('completed');
  });

  it('flips to error only on an authoritatively observed sidechain failure', () => {
    const messages = [assistantWithAsyncAgent('tu_spawn'), launchAckResult('tu_spawn')];
    const extracted = extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages), {},
    );

    // Transient resolution/read failures (success === false) must keep the
    // agent running so polling can correct them.
    expect(applySubagentHistoryCompletion(extracted, {
      tu_spawn: { success: false, status: 'error', error: 'Read timed out' },
    })[0].status).toBe('running');

    // The backend read the sidechain and saw the turn abort: terminal error.
    expect(applySubagentHistoryCompletion(extracted, {
      tu_spawn: { success: true, status: 'error', error: 'Codex subagent turn was aborted' },
    })[0].status).toBe('error');
  });

  it('does not overwrite a task_notification error with sidechain completion', () => {const messages = [assistantWithAsyncAgent('tu_spawn')];
    const taskEvents = {
      tu_spawn: { toolUseId: 'tu_spawn', status: 'failed' as const },
    };
    const extracted = extractSubagentsFromMessages(
      messages, getContentBlocks, findToolResult(messages), getToolResultRaw(messages), taskEvents,
    );

    expect(applySubagentHistoryCompletion(extracted, {
      tu_spawn: { success: true, completed: true, messages: [] },
    })[0].status).toBe('error');
  });

  describe('Story 1.11: Gemini invoke_subagent', () => {
    it('AC1/AC3: projects a single invoke_subagent call into one running row and suppresses launch ack text', () => {
      const messages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_451383',
                  name: 'invoke_subagent',
                  input: {
                    Subagents: [
                      {
                        Model: 'inherit',
                        Prompt: 'Read /Volumes/dx/dev/_home/jetbrains-cc-gui/_bmad-output/implementation-artifacts/3-2-reply-translation-toggle.md fully and implement it — the spec is the sole source of truth.',
                        Role: 'Full-Stack Developer',
                        TypeName: 'self',
                        Workspace: 'inherit',
                      },
                    ],
                    toolAction: 'Invoking subagent',
                    toolSummary: 'Launch subagent to implement story 3-2',
                  },
                },
              ],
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
                tool_use_id: 'call_451383',
                content:
                  'Created the following subagents:\n' +
                  '  "conversationId": "ac5686b0-9ad8-4a25-b988-14b42f175f7f",\n' +
                  '  "logAbsoluteUri": "file:///Users/afanasyev/.gemini/antigravity-cli/brain/ac5686b0-9ad8-4a25-b988-14b42f175f7f/.system_generated/logs/transcript.jsonl"\n' +
                  'The subagents will send you a message when they have completed their task or require guidance. There is no need to poll for their responses.',
              },
            ],
          },
        },
      ];

      const subagents = extractSubagentsFromMessages(
        messages,
        getContentBlocks,
        findToolResult(messages),
        getToolResultRaw(messages),
      );

      expect(subagents).toHaveLength(1);
      expect(subagents[0]).toMatchObject({
        id: 'call_451383',
        type: 'Full-Stack Developer',
        description: 'Launch subagent to implement story 3-2',
        prompt:
          'Read /Volumes/dx/dev/_home/jetbrains-cc-gui/_bmad-output/implementation-artifacts/3-2-reply-translation-toggle.md fully and implement it — the spec is the sole source of truth.',
        agentId: 'ac5686b0-9ad8-4a25-b988-14b42f175f7f',
        status: 'running',
        isAsync: true,
      });
      expect(subagents[0].toolUseId).toBeUndefined();
      expect(subagents[0].resultText).toBeUndefined();

      const completed = applySubagentHistoryCompletion(subagents, {
        call_451383: {
          success: true,
          completed: true,
          status: 'completed',
          resultText: 'Story 3.2 completed successfully.',
        },
      });
      expect(completed[0].status).toBe('completed');
      expect(completed[0].resultText).toBe('Story 3.2 completed successfully.');
    });

    it('marks a reviewer completed when manage_subagents reports that role idle', () => {
      const messages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_90027',
                  name: 'invoke_subagent',
                  input: {
                    Subagents: [
                      { Model: 'inherit', Prompt: 'Hunt', Role: 'Blind Hunter Reviewer', TypeName: 'research' },
                      { Model: 'inherit', Prompt: 'Review the story', Role: 'Verification Gap Reviewer', TypeName: 'research' },
                    ],
                  },
                },
              ],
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
                tool_use_id: 'call_90027',
                content: 'Launch four review subagents',
              },
            ],
          },
        },
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_status',
                  name: 'manage_subagents',
                  input: { toolSummary: 'Check review subagents state' },
                },
              ],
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
                tool_use_id: 'call_status',
                content: 'You have 2 active subagent(s):\n'
                  + '[{"role":"Blind Hunter Reviewer","type":"research","conversationId":"9793bf02-8f6e-4e11-9fb6-ccc32410a9bb","state":"running"},'
                  + '{"role":"Verification Gap Reviewer","type":"research","conversationId":"dee8447e-ed74-457e-96cc-459d20ff4f4f","state":"idle"}]',
              },
            ],
          },
        },
      ];

      const subagents = extractSubagentsFromMessages(
        messages,
        getContentBlocks,
        findToolResult(messages),
        getToolResultRaw(messages),
      );

      expect(subagents).toHaveLength(2);
      expect(subagents[0]).toMatchObject({
        type: 'Blind Hunter Reviewer',
        prompt: 'Hunt',
        agentId: '9793bf02-8f6e-4e11-9fb6-ccc32410a9bb',
        status: 'running',
      });
      expect(subagents[1]).toMatchObject({
        type: 'Verification Gap Reviewer',
        prompt: 'Review the story',
        agentId: 'dee8447e-ed74-457e-96cc-459d20ff4f4f',
        status: 'completed',
      });
    });

    it('does not overwrite an already-assigned agentId when a second subagent shares the same role', () => {
      const messages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_first_researcher',
                  name: 'invoke_subagent',
                  input: {
                    Role: 'Researcher',
                    TypeName: 'research',
                    Prompt: 'First task',
                  },
                },
                {
                  type: 'tool_use',
                  id: 'call_second_researcher',
                  name: 'invoke_subagent',
                  input: {
                    Role: 'Researcher',
                    TypeName: 'research',
                    Prompt: 'Second task',
                  },
                },
              ],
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
                tool_use_id: 'call_first_researcher',
                content: 'Created the following subagent:\n{"conversationId": "11111111-1111-1111-1111-111111111111"}',
              },
              {
                type: 'tool_result',
                tool_use_id: 'call_second_researcher',
                content: '',
              },
            ],
          },
        },
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_manage',
                  name: 'manage_subagents',
                  input: { toolSummary: 'Check state' },
                },
              ],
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
                content: 'You have 2 active subagent(s):\n'
                  + '[{"role":"Researcher","type":"research","conversationId":"22222222-2222-2222-2222-222222222222","state":"idle"},'
                  + '{"role":"Researcher","type":"research","conversationId":"11111111-1111-1111-1111-111111111111","state":"running"}]',
              },
            ],
          },
        },
      ];

      const subagents = extractSubagentsFromMessages(
        messages,
        getContentBlocks,
        findToolResult(messages),
        getToolResultRaw(messages),
      );

      expect(subagents).toHaveLength(2);
      expect(subagents[0].agentId).toBe('11111111-1111-1111-1111-111111111111');
      expect(subagents[0].status).toBe('running');
      expect(subagents[1].agentId).toBe('22222222-2222-2222-2222-222222222222');
      expect(subagents[1].status).toBe('completed');
    });

    it('skips ambiguous role fallback when two same-role subagents both lack an ID and B finishes first', () => {
      const idB = '22222222-2222-4222-8222-222222222222';
      const messages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_reviewer_a',
                  name: 'invoke_subagent',
                  input: { Role: 'Reviewer', TypeName: 'research', Prompt: 'Review standards' },
                },
                {
                  type: 'tool_use',
                  id: 'call_reviewer_b',
                  name: 'invoke_subagent',
                  input: { Role: 'Reviewer', TypeName: 'research', Prompt: 'Review spec' },
                },
              ],
            },
          },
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
              content: [
                { type: 'tool_use', id: 'call_manage', name: 'manage_subagents', input: { Action: 'list' } },
              ],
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

      const extracted = extractSubagentsFromMessages(
        messages,
        getContentBlocks,
        findToolResult(messages),
        getToolResultRaw(messages),
      );

      expect(extracted).toHaveLength(2);
      expect(extracted[0].id).toBe('call_reviewer_a');
      expect(extracted[0].agentId).toBeUndefined();
      expect(extracted[0].status).toBe('running');
      expect(extracted[1].id).toBe('call_reviewer_b');
      expect(extracted[1].agentId).toBeUndefined();
      expect(extracted[1].status).toBe('running');

      const settled = applySubagentHistoryCompletion(extracted, {
        call_reviewer_b: {
          success: true,
          provider: 'gemini',
          toolUseId: 'call_reviewer_b',
          agentId: idB,
          status: 'completed',
          completed: true,
          resultText: 'Spec matches',
        },
      });
      expect(settled[0].id).toBe('call_reviewer_a');
      expect(settled[0].agentId).toBeUndefined();
      expect(settled[0].status).toBe('running');
      expect(settled[1]).toMatchObject({
        id: 'call_reviewer_b',
        agentId: idB,
        status: 'completed',
        resultText: 'Spec matches',
      });

      // Once background polling resolves call_reviewer_a -> idA (still running),
      // extractSubagentsFromMessages pre-seeds idA from subagentHistories so manage_subagents
      // matches idB unambiguously as the sole remaining unnamed-ID Reviewer candidate!
      const idA = '11111111-1111-4111-8111-111111111111';
      const withPolledIdA = extractSubagentsFromMessages(
        messages,
        getContentBlocks,
        findToolResult(messages),
        getToolResultRaw(messages),
        {},
        {
          call_reviewer_a: {
            success: true,
            provider: 'gemini',
            toolUseId: 'call_reviewer_a',
            agentId: idA,
            status: 'running',
            completed: false,
          },
        },
      );
      expect(withPolledIdA[0]).toMatchObject({ id: 'call_reviewer_a', agentId: idA, status: 'running' });
      expect(withPolledIdA[1]).toMatchObject({ id: 'call_reviewer_b', agentId: idB, status: 'completed' });
    });

    it('preserves Turn 1 single-candidate role match when Turn 2 spawns another unnamed-ID subagent with the same role', () => {
      const idTurn1 = '11111111-1111-4111-8111-111111111111';
      const messages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_turn1_reviewer',
                  name: 'invoke_subagent',
                  input: { Role: 'Reviewer', TypeName: 'research', Prompt: 'Turn 1 review' },
                },
              ],
            },
          },
        },
        {
          type: 'user',
          content: '',
          raw: { content: [{ type: 'tool_result', tool_use_id: 'call_turn1_reviewer', content: '' }] },
        },
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [{ type: 'tool_use', id: 'call_turn1_manage', name: 'manage_subagents', input: { Action: 'list' } }],
            },
          },
        },
        {
          type: 'user',
          content: '',
          raw: {
            content: [{
              type: 'tool_result',
              tool_use_id: 'call_turn1_manage',
              content: `[{"role":"Reviewer","type":"research","conversationId":"${idTurn1}","state":"idle"}]`,
            }],
          },
        },
        // Turn 2 spawns a fresh Reviewer whose receipt has not arrived yet
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_turn2_reviewer',
                  name: 'invoke_subagent',
                  input: { Role: 'Reviewer', TypeName: 'research', Prompt: 'Turn 2 review' },
                },
              ],
            },
          },
        },
      ];

      const extracted = extractSubagentsFromMessages(
        messages,
        getContentBlocks,
        findToolResult(messages),
        getToolResultRaw(messages),
      );
      expect(extracted).toHaveLength(2);
      expect(extracted[0]).toMatchObject({ id: 'call_turn1_reviewer', agentId: idTurn1, status: 'completed' });
      expect(extracted[1].id).toBe('call_turn2_reviewer');
      expect(extracted[1].agentId).toBeUndefined();
      expect(extracted[1].status).toBe('running');
    });

    it('AC2: zips multiple subagents and conversationId UUIDs by index', () => {
      const messages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_multi',
                  name: 'invoke_subagent',
                  input: {
                    Subagents: [
                      { Role: 'Developer 1', Prompt: 'Task 1' },
                      { Role: 'Developer 2', Prompt: 'Task 2' },
                    ],
                    toolAction: 'Invoking subagents',
                    toolSummary: 'Launch 2 subagents',
                  },
                },
              ],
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
                tool_use_id: 'call_multi',
                content:
                  'Created the following subagents:\n' +
                  '  "conversationId": "ac5686b0-9ad8-4a25-b988-14b42f175f7f",\n' +
                  '  "conversationId": "bd6797c1-0be9-5b36-a999-25b53f286f8f",\n',
              },
            ],
          },
        },
      ];

      const subagents = extractSubagentsFromMessages(
        messages,
        getContentBlocks,
        findToolResult(messages),
        getToolResultRaw(messages),
      );

      expect(subagents).toHaveLength(2);
      expect(subagents[0]).toMatchObject({
        id: 'call_multi--0',
        toolUseId: 'call_multi',
        type: 'Developer 1',
        description: 'Launch 2 subagents',
        prompt: 'Task 1',
        agentId: 'ac5686b0-9ad8-4a25-b988-14b42f175f7f',
        status: 'running',
        isAsync: true,
      });
      expect(subagents[1]).toMatchObject({
        id: 'call_multi--1',
        toolUseId: 'call_multi',
        type: 'Developer 2',
        description: 'Launch 2 subagents',
        prompt: 'Task 2',
        agentId: 'bd6797c1-0be9-5b36-a999-25b53f286f8f',
        status: 'running',
        isAsync: true,
      });
    });

    it('AC2: handles missing conversationId leaving row running without agentId, and extra conversationId produces toolSummary row', () => {
      // 2 subagents, 1 conversationId
      const missingIdMessages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_missing_id',
                  name: 'invoke_subagent',
                  input: {
                    Subagents: [
                      { Role: 'Worker 1', Prompt: 'P1' },
                      { Role: 'Worker 2', Prompt: 'P2' },
                    ],
                    toolSummary: 'Worker summary',
                  },
                },
              ],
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
                tool_use_id: 'call_missing_id',
                content: 'conversationId: ac5686b0-9ad8-4a25-b988-14b42f175f7f',
              },
            ],
          },
        },
      ];

      const missingIdRows = extractSubagentsFromMessages(
        missingIdMessages,
        getContentBlocks,
        findToolResult(missingIdMessages),
        getToolResultRaw(missingIdMessages),
      );
      expect(missingIdRows).toHaveLength(2);
      expect(missingIdRows[0].agentId).toBe('ac5686b0-9ad8-4a25-b988-14b42f175f7f');
      expect(missingIdRows[1].agentId).toBeUndefined();
      expect(missingIdRows[1].status).toBe('running');

      // 1 subagent, 2 conversationIds
      const extraIdMessages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_extra_id',
                  name: 'invoke_subagent',
                  input: {
                    Subagents: [{ Role: 'Worker 1', Prompt: 'P1' }],
                    toolSummary: 'Extra id summary',
                  },
                },
              ],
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
                tool_use_id: 'call_extra_id',
                content:
                  'conversationId: ac5686b0-9ad8-4a25-b988-14b42f175f7f\n' +
                  'conversationId: bd6797c1-0be9-5b36-a999-25b53f286f8f',
              },
            ],
          },
        },
      ];

      const extraIdRows = extractSubagentsFromMessages(
        extraIdMessages,
        getContentBlocks,
        findToolResult(extraIdMessages),
        getToolResultRaw(extraIdMessages),
      );
      expect(extraIdRows).toHaveLength(2);
      expect(extraIdRows[1].description).toBe('Extra id summary');
      expect(extraIdRows[1].agentId).toBe('bd6797c1-0be9-5b36-a999-25b53f286f8f');
    });

    it('AC3: marks tool error as error immediately without requiring child database', () => {
      const messages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_err',
                  name: 'invoke_subagent',
                  input: {
                    Subagents: [{ Role: 'Worker', Prompt: 'Task' }],
                    toolSummary: 'Failing subagent',
                  },
                },
              ],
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
                tool_use_id: 'call_err',
                content: 'Failed to launch subagent: model quota exceeded',
                is_error: true,
              },
            ],
          },
        },
      ];

      const subagents = extractSubagentsFromMessages(
        messages,
        getContentBlocks,
        findToolResult(messages),
        getToolResultRaw(messages),
      );

      expect(subagents).toHaveLength(1);
      expect(subagents[0].status).toBe('error');
      expect(subagents[0].resultText).toBe('Failed to launch subagent: model quota exceeded');
    });

    it('AC1: manage_task, view_file, run_command, and replace_file_content produce no row', () => {
      const otherTools = ['manage_task', 'view_file', 'run_command', 'replace_file_content'];
      for (const name of otherTools) {
        const messages: ClaudeMessage[] = [
          {
            type: 'assistant',
            content: '',
            raw: {
              message: {
                content: [
                  {
                    type: 'tool_use',
                    id: `call_${name}`,
                    name,
                    input: { Action: 'status', TaskId: 'task-1' },
                  },
                ],
              },
            },
          },
        ];
        const subagents = extractSubagentsFromMessages(
          messages,
          getContentBlocks,
          findToolResult(messages),
          getToolResultRaw(messages),
        );
        expect(subagents).toHaveLength(0);
      }
    });

    it('parses flat single-child invoke_subagent args, matches manage_subagents by Role, and propagates resolved history agentId', () => {
      const childId = 'e991ad7d-c577-44cc-887a-ba4748005903';
      const messages: ClaudeMessage[] = [
        {
          type: 'assistant',
          content: '',
          raw: {
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'call_flat_1',
                  name: 'invoke_subagent',
                  input: {
                    Role: 'Standards Code Reviewer',
                    TypeName: 'self',
                    Prompt: 'Audit the diff for standards compliance.',
                  },
                },
              ],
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
                tool_use_id: 'call_flat_1',
                content: '',
              },
            ],
          },
        },
      ];

      const extracted = extractSubagentsFromMessages(
        messages,
        getContentBlocks,
        findToolResult(messages),
        getToolResultRaw(messages),
      );
      expect(extracted).toHaveLength(1);
      expect(extracted[0]).toMatchObject({
        id: 'call_flat_1',
        type: 'Standards Code Reviewer',
        prompt: 'Audit the diff for standards compliance.',
        status: 'running',
        isAsync: true,
      });
      expect(extracted[0].agentId).toBeUndefined();

      // Backend history lookup returning a resolved agentId populates subagent.agentId
      const withHistory = applySubagentHistoryCompletion(extracted, {
        call_flat_1: {
          success: true,
          provider: 'gemini',
          toolUseId: 'call_flat_1',
          agentId: childId,
          status: 'running',
          completed: false,
        },
      });
      expect(withHistory[0].agentId).toBe(childId);

      // manage_subagents role fallback also matches when Role was extracted from flat input
      const manageMessages: ClaudeMessage[] = [
        ...messages,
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
            content: [{
              type: 'tool_result',
              tool_use_id: 'call_manage',
              content: `{"conversationId": "${childId}", "role": "Standards Code Reviewer", "state": "idle"}`,
            }],
          },
        },
      ];
      const withManage = extractSubagentsFromMessages(
        manageMessages,
        getContentBlocks,
        findToolResult(manageMessages),
        getToolResultRaw(manageMessages),
      );
      expect(withManage[0]).toMatchObject({
        agentId: childId,
        status: 'completed',
      });
    });
  });
});
