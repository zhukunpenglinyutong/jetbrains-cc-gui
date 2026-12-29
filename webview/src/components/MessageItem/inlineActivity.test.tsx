import { createRef } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { MessageList } from '../MessageList';
import { DialogContext } from '../../contexts/DialogContext';
import { RequestJournalProvider, useRequestJournal, useSheetControl } from '../RequestJournal';
import type { ClaudeContentBlock, ClaudeMessage, ToolResultBlock } from '../../types';
import { openFile, sendBridgeEvent } from '../../utils/bridge';
import { toolActivityExpandPreference } from '../../utils/toolActivityExpandPreference';
import { receiveBackgroundTasks, resetBackgroundTasks } from '../../utils/backgroundTasks';
import { groupBlocks } from './groupBlocks';

vi.mock('../../utils/bridge', () => ({ openFile: vi.fn(), sendBridgeEvent: vi.fn() }));
vi.mock('../MarkdownBlock', () => ({ default: ({ content }: {content: string}) => <p>{content}</p> }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
afterEach(() => {
  cleanup();
  resetBackgroundTasks();
});

const tool = (id: string, name: string, input = {}): ClaudeContentBlock => ({ type: 'tool_use', id, name, input });
const assistant = (...content: ClaudeContentBlock[]): ClaudeMessage => ({ type: 'assistant', raw: { content }, __turnId: 1 });
const command = tool('c', 'Bash', { command: 'pwd' });
const text: ClaudeContentBlock = { type: 'text', text: 'Done' };
const file = tool('r', 'Read', { file_path: '/src/App.vue:10-12' });
const search = tool('w', 'webSearch', { query: 'some docs' });
const image = tool('i', 'imageView', { path: '/out/demo.png' });
const getContentBlocks = (m: ClaudeMessage) => typeof m.raw === 'object' && Array.isArray(m.raw.content)
  ? m.raw.content as ClaudeContentBlock[] : [];
const t = ((key: string, opts?: { count: number }) => opts?.count ? opts.count + ' ' + key : key) as TFunction;
function view(messages: ClaudeMessage[], provider = 'codex', live = true, result = (_id?: string, _idx?: number): ToolResultBlock | null => null) {
  return <MessageList messages={messages} messageKeys={messages.map((m, i) => String(m.id ?? i))}
    t={t} streamingActive={live} isThinking={false} loading={false} loadingStartTime={null} currentProvider={provider}
    currentSessionId="one" messagesEndRef={createRef()} getContentBlocks={getContentBlocks} getMessageText={m => m.content ?? ''}
    findToolResult={result} extractMarkdownContent={() => ''} />;
}

function Approval({ onClose }: { onClose: () => void }) {
  const { active, record } = useRequestJournal();
  useSheetControl(!!active, false, onClose);
  return <button onClick={() => { record('Allowed'); onClose(); }}>Approve</button>;
}

describe('shared inline transcript', () => {
  it.each([true, false])('keeps pending agy checks out of command groups with streaming=%s', live => {
    const lookup = vi.fn(() => null);
    const messages = [assistant(tool('run', 'run_command', { CommandLine: 'pwd' }),
      tool('partial', 'manage_task'), tool('list', 'manage_task', { Action: 'list' }),
      tool('check', 'manage_task', { Action: 'status' }), file)];
    const { container } = render(view(messages, 'gemini', live, lookup));
    expect(container.querySelectorAll('.activity-summary')).toHaveLength(1);
    expect(container.querySelectorAll('.activity-row')).toHaveLength(2);
    expect(container.querySelector('.inline-tool')).toBeNull();
  });

  it.each(['codex', 'gemini'])('retains failed bare and prefixed MCP calls on %s', provider => {
    const messages = [assistant(tool('mcp', 'manage_task', { server: 'tracker', arguments: {} }),
      tool('prefixed', 'mcp__tracker__manage_task'))];
    const { container } = render(view(messages, provider, false, () => ({
      type: 'tool_result', is_error: true, content: 'Tracker denied',
    })));
    expect(container.querySelectorAll('.tool-status-indicator.error')).toHaveLength(2);
  });

  it('shows failed checks arriving after the call and preserves task actions with a live list', () => {
    receiveBackgroundTasks({ subtype: 'gemini_background_tasks_changed', session_id: 'one',
      tasks: [{ task_id: 'job', task_type: 'run_command', description: 'Build' }] }, 'one');
    const messages = [assistant(tool('check', 'manage_task', { Action: 'status' }),
      tool('stop', 'manage_task', { Action: 'kill' }), tool('send', 'manage_task', { Action: 'send_input' }))];
    const { container, rerender } = render(view(messages, 'gemini'));
    expect(container.querySelectorAll('.inline-tool')).toHaveLength(2);
    rerender(view(messages, 'gemini', true, id => ({
      type: 'tool_result', is_error: id !== 'send', content: id === 'send' ? 'Sent' : 'Permission denied',
    })));
    expect(container.querySelectorAll('.tool-status-indicator.error')).toHaveLength(2);
    expect(container.querySelectorAll('.tool-status-indicator.completed')).toHaveLength(1);
    fireEvent.click(container.querySelectorAll('.task-header')[1]);
    expect(container.textContent).toContain('Permission denied');
    expect(container.textContent).not.toContain('Manage Task');
  });

  it('hides only the current task status and restores its receipt when another job replaces it', () => {
    const messages = [assistant(tool('check', 'manage_task', { Action: 'status', TaskId: 'job' }))];
    const { container } = render(view(messages, 'gemini', false, () => ({
      type: 'tool_result', content: 'Task: job\nStatus: RUNNING',
    })));
    const showJob = (task_id: string) => act(() => {
      receiveBackgroundTasks({ subtype: 'gemini_background_tasks_changed', session_id: 'one',
        tasks: [{ task_id, task_type: 'run_command', description: 'Build' }] }, 'one');
    });
    expect(container.querySelectorAll('.inline-tool')).toHaveLength(1);
    showJob('job');
    expect(container.querySelector('.inline-tool')).toBeNull();
    showJob('job-2');
    fireEvent.click(container.querySelector('.task-header')!);
    expect(container.textContent).toContain('Status: RUNNING');
    showJob('job');
    expect(container.querySelector('.inline-tool')).toBeNull();
  });

  it.each([
    [{ Action: 'status', TaskId: 'old' }, 'Build finished, exit code 17'],
    [{ Action: 'status', TaskId: 'job' }, 'Status: RUNNING\nBuild output'],
    [{ Action: 'status' }, 'Build finished'],
    [{ Action: 'list' }, 'Task: job\nStatus: RUNNING\nTask: old\nStatus: DONE'],
  ] as const)('keeps the %j query receipt when the panel omits information', (input, content) => {
    receiveBackgroundTasks({ subtype: 'gemini_background_tasks_changed', session_id: 'one',
      tasks: [{ task_id: 'job', task_type: 'run_command', description: 'Build' }] }, 'one');
    const messages = [assistant(tool('check', 'manage_task', input))];
    const { container } = render(view(messages, 'gemini', false, () => ({ type: 'tool_result', content })));
    fireEvent.click(container.querySelector('.task-header')!);
    expect(container.textContent).toContain(content);
  });

  it('collapses a list only while every task and status matches the panel', () => {
    const messages = [assistant(tool('check', 'manage_task', { Action: 'list' }))];
    const { container } = render(view(messages, 'gemini', false, () => ({
      type: 'tool_result', content: [{ type: 'text', text: 'Task: build\nStatus: RUNNING\nTask: timer\nStatus: WAITING' }],
    })));
    const update = (status: string) => act(() => {
      receiveBackgroundTasks({ subtype: 'gemini_background_tasks_changed', session_id: 'one', tasks: [
        { task_id: 'build', task_type: 'run_command', description: 'Build' },
        { task_id: 'timer', task_type: 'schedule', description: 'Timer', status },
      ] }, 'one');
    });
    update('waiting');
    expect(container.querySelector('.inline-tool')).toBeNull();
    update('running');
    expect(container.querySelectorAll('.inline-tool')).toHaveLength(1);
  });

  it.each([
    ['Bash', [assistant(search), assistant(command, text)]],
    ['Edit', [assistant(tool('e', 'Edit')), assistant(tool('c', 'Edit'), text)]],
    ['Bash', [assistant(tool('a', 'Agent'), command, text)]],
    ['mcp__server__tool', [assistant(tool('c', 'mcp__server__tool'), text)]],
  ] as const)('keeps a %s approval in its group when a later group reuses the call ID (#%#)', (toolName, rows) => {
    const dialogs = { currentPermissionRequest: { channelId: 'p', toolUseId: 'c', toolName, inputs: {} } };
    const close = () => rerender(transcript(false));
    const transcript = (open: boolean) => (
      <DialogContext.Provider value={open ? dialogs as React.ContextType<typeof DialogContext> : null}>
        <RequestJournalProvider>
          <Approval onClose={close} />
          {view([...rows, assistant(tool('c', toolName))], 'claude')}
        </RequestJournalProvider>
      </DialogContext.Provider>
    );
    const { container, getByText, rerender } = render(transcript(true));
    const groups = container.querySelectorAll('.content-block');
    expect(container.querySelectorAll('.request-pending')).toHaveLength(1);
    expect(groups[0].querySelector('.request-pending')).toBeTruthy();
    fireEvent.click(getByText('Approve'));
    expect(container.querySelectorAll('.request-record')).toHaveLength(1);
    expect(groups[0].querySelector('.request-record summary')?.textContent).toContain('Allowed');
  });

  it.each([
    ['claude', 'Bash'], ['codex', 'functions.exec_command'], ['grok', 'run_terminal_cmd'],
    ['kimi', 'Shell'], ['opencode', 'bash'], ['pi', 'bash'], ['omp', 'bash'],
    ['dsh', 'shell_command'], ['gemini', 'run_command'], ['minimax', 'execute_command'], ['zcode', 'shell'],
  ])('follows visible groups across messages in %s', (provider, name) => {
    const head = assistant(tool('c', name, { command: 'ls', description: 'List project' }));
    const { container, rerender } = render(view([head], provider));
    const expanded = () => Array.from(container.querySelectorAll('.activity-summary'), el => el.getAttribute('aria-expanded'));
    expect(expanded()).toEqual(['true']);
    const body = [head, assistant(tool('p', 'update_plan')), assistant(search, file, image), assistant(text)];
    rerender(view(body, provider));
    expect(expanded()).toEqual(['true']);
    expect(container.querySelectorAll('.activity-row')).toHaveLength(4);
    expect(container.textContent).toContain('List project');
    const next = [...body, assistant(tool('n', 'ReadFile', { path: 'Main.java' }))];
    rerender(view(next, provider));
    expect(expanded()).toEqual(['false', 'true']);
    const buttons = container.querySelectorAll('.activity-summary');
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    rerender(view([...next, assistant(text)], provider));
    expect(expanded()).toEqual(['true', 'false']);
    rerender(view([...next, assistant(text, tool('l', 'Glob'))], provider, false));
    expect(expanded()).toEqual(['true', 'false', 'true']);
    rerender(view([...next, assistant(text, tool('l', 'Glob'))], 'different', false));
    expect(expanded()).toEqual(['false', 'false', 'true']);
  });

  it('expands every activity and edit group when the expand preference is on', () => {
    toolActivityExpandPreference.set(true);
    try {
      const messages = [
        assistant(tool('c1', 'Bash', { command: 'echo one' })),
        assistant(text, tool('c2', 'Bash', { command: 'echo two' })),
        assistant(text,
          tool('e1', 'Edit', { file_path: '/src/One.ts', old_string: 'a', new_string: 'b' }),
          tool('e2', 'Edit', { file_path: '/src/Two.ts', old_string: 'a', new_string: 'b' })),
        assistant(text),
      ];
      const { container } = render(view(messages, 'claude', false));
      const expanded = () => Array.from(
        container.querySelectorAll('.activity-summary:not(.edit-group-header)'),
        el => el.getAttribute('aria-expanded'),
      );
      const editExpanded = () => container.querySelector('.edit-group-header')?.getAttribute('aria-expanded');
      expect(expanded()).toEqual(['true', 'true']);
      expect(editExpanded()).toBe('true');
      expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);

      // A manual collapse still sticks for that group.
      fireEvent.click(container.querySelectorAll('.activity-summary')[0]);
      expect(expanded()).toEqual(['false', 'true']);

      // Turning the preference off returns other groups to follow-latest.
      act(() => toolActivityExpandPreference.set(false));
      expect(expanded()).toEqual(['false', 'false']);
      expect(editExpanded()).toBe('true');

      act(() => toolActivityExpandPreference.set(true));
      expect(expanded()).toEqual(['false', 'true']);
    } finally {
      act(() => toolActivityExpandPreference.set(false));
    }
  });

  it('keeps unanswered calls of earlier groups running while the turn streams', () => {
    const messages = [assistant(command), assistant(text, file)];
    const { container, rerender } = render(view(messages));
    expect(container.querySelectorAll('.activity-summary')).toHaveLength(2);
    expect(container.querySelectorAll('.activity-summary .codicon-loading')).toHaveLength(1);
    expect(container.querySelector('.activity-row.pending')).not.toBeNull();
    rerender(view(messages, 'codex', false));
    expect(container.querySelector('.activity-summary .codicon-loading')).toBeNull();
    expect(container.querySelector('.activity-row.pending')).toBeNull();
  });

  it('keeps an exec script pending until its turn ends, even after later text', () => {
    const messages = [assistant(tool('script', 'exec', { code: 'await tools.custom()' })), assistant(text)];
    const { container, rerender } = render(view(messages));
    expect(container.querySelector('.inline-tool .pending')).toBeTruthy();
    rerender(view(messages, 'codex', false));
    expect(container.querySelector('.inline-tool .unknown')).toBeTruthy();
  });

  it('keeps expanded exec details with the same call when an earlier block appears', () => {
    const script = tool('original', 'exec', { code: 'await tools.original()' });
    const { container, rerender } = render(view([assistant(script)]));
    fireEvent.click(container.querySelector('.inline-tool .task-header')!);
    rerender(view([assistant(tool('other', 'exec', { code: 'await tools.other()' }), script)]));
    expect(container.querySelector('.task-details-accordion.expanded')?.textContent).toContain('tools.original()');
  });

  it('keeps errors inside rows, opens the actual file at its lines and mounts a single detail on demand', () => {
    const { container, getByText } = render(view([assistant(command, file, image, tool('j', 'view_file', { AbsolutePath: 'Main.java' }))],
      'claude', false, id => id === 'c' ? { type: 'tool_result', is_error: true, content: 'failed output' } : null));
    expect(container.querySelector('.activity-summary .codicon-error')).toBeNull();
    expect(container.querySelectorAll('.activity-row.error')).toHaveLength(1);
    expect(container.querySelectorAll('.activity-row.pending')).toHaveLength(0);
    expect(new Set(Array.from(container.querySelectorAll('.activity-file-icon svg'), el => el.outerHTML)).size).toBe(3);
    expect(container.querySelector('.activity-detail')).toBeNull();
    fireEvent.click(getByText('pwd'));
    expect(container.textContent).toContain('failed output');
    fireEvent.click(container.querySelectorAll('.activity-toggle')[1]);
    expect(container.querySelectorAll('.activity-detail')).toHaveLength(1);
    fireEvent.click(container.querySelector('.activity-detail .tool-file-link')!);
    expect(openFile).toHaveBeenCalledWith('/src/App.vue', 10, 12);
  });

  it('uses Codex MCP arguments for file links, queries and command labels', () => {
    const wrap = (args: Record<string, unknown>) => ({ server: 'jetbrains', arguments: args });
    const { container } = render(view([assistant(
      tool('read', 'get_file_text_by_path', wrap({ pathInProject: 'src/main.ts', projectPath: '/proj' })),
      tool('search', 'search_files', wrap({ pattern: 'class Example' })),
      tool('cmd', 'exec_command', wrap({ cmd: 'pwd' })),
    )]));
    expect([...container.querySelectorAll('.activity-label')].map(node => node.textContent)).toEqual(['main.ts', 'class Example', 'pwd']);
    fireEvent.click(container.querySelector('.activity-toggle')!);
    fireEvent.click(container.querySelector('.tool-file-link')!);
    expect(openFile).toHaveBeenCalledWith('/proj/src/main.ts', undefined, undefined);
  });

  it('uses current JetBrains MCP names and resolves read_file against the requested project', () => {
    const wrap = (args: Record<string, unknown>) => ({ server: 'jetbrains', arguments: { projectPath: '/proj', ...args } });
    const { container } = render(view([assistant(
      tool('read', 'read_file', wrap({ file_path: 'src/main.ts', offset: 10, limit: 3 })),
      tool('search', 'search_text', wrap({ q: 'needle', paths: ['src'] })),
      tool('cmd', 'execute_terminal_command', wrap({ command: 'pwd' })),
    )]));
    expect([...container.querySelectorAll('.activity-label')].map(node => node.textContent)).toEqual(['main.ts', 'needle', 'pwd']);
    fireEvent.click(container.querySelector('.activity-toggle')!);
    fireEvent.click(container.querySelector('.tool-file-link')!);
    expect(openFile).toHaveBeenCalledWith('/proj/src/main.ts', 10, 12);
    expect(container.querySelector('.activity-input')?.textContent).not.toContain('"arguments"');
  });

  it.each([
    [{ offset: 18 }, 18, undefined],
    [{ limit: 6 }, 1, 6],
  ] as const)('opens the requested MCP read range with only %j', (range, start, end) => {
    const { container } = render(view([assistant(tool('read', 'read_file', {
      server: 'jetbrains', arguments: { file_path: 'src/part.ts', projectPath: '/proj', ...range },
    }))]));
    fireEvent.click(container.querySelector('.activity-toggle')!);
    fireEvent.click(container.querySelector('.tool-file-link')!);
    expect(openFile).toHaveBeenLastCalledWith('/proj/src/part.ts', start, end);
  });

  it('keeps native turn boundaries and looks up late results in the original source row', () => {
    const a = assistant(command);
    const b = assistant(search);
    const c = { ...assistant(file), __turnId: 2 };
    const lookup = vi.fn((id?: string, i?: number): ToolResultBlock | null =>
      id === 'w' && i === 1 ? { type: 'tool_result', content: 'late result' } : null);
    const { container } = render(view([a, b, c], 'pi', false, lookup));
    expect(container.querySelectorAll('.activity-summary')).toHaveLength(2);
    fireEvent.click(container.querySelector('.activity-summary')!);
    fireEvent.click(container.querySelectorAll('.activity-toggle')[1]);
    expect(container.textContent).toContain('late result');
  });

  it('groups 42 interleaved actions in six runs and leaves other renderers intact', () => {
    // Original tool order only; never include paths, queries or screenshots.
    const kinds: Record<string, string> = { b: 'bash', w: 'webSearch', i: 'imageView' };
    const runs = ['bbwwwwwwwwwbbbwb', 'bbbb', 'bbbbiii', 'biiiiibbii', 'bbii', 'b'];
    const calls = runs.flatMap((run, s) => [
      ...Array.from(run, (kind, i) => tool(s + '-' + i, kinds[kind])), text,
    ]);
    const activities = groupBlocks(calls).filter(g => g.type === 'activity');
    expect(activities.map(g => g.blocks.length)).toEqual([16, 4, 7, 10, 4, 1]);
    expect(groupBlocks([command, tool('q', 'codex_user_input'), tool('x', 'unknown'), file,
      tool('e', 'Edit'), tool('a', 'Task'), search, tool('report', 'ReportFindings')]).map(g => g.type))
      .toEqual(['activity', 'single', 'single', 'activity', 'edit_group', 'agent_group', 'single']);
  });
});

it('preserves the first slot when a later snapshot supplies a real path and timestamp', () => {
  const { container } = render(view([assistant(tool('r', 'Read'), command, { ...file, timestamp: '2026-01-01T01:02:03Z' } as ClaudeContentBlock)]));
  expect(container.querySelectorAll('.activity-row')).toHaveLength(2);
  expect(container.querySelector('.activity-label')?.textContent).toContain('App.vue');
  expect(container.querySelectorAll('time')).toHaveLength(1);
});

it('keeps a user prompt as a hard boundary even without native turn ids', () => {
  const { container } = render(view([{ ...assistant(file), __turnId: undefined },
    { type: 'user', content: 'next' }, { ...assistant(command), __turnId: undefined }]));
  expect(container.querySelectorAll('.activity-summary')).toHaveLength(2);
  expect(container.querySelectorAll('.activity-row')).toHaveLength(1);
});

it('retains manual choices when the streaming fragment joins a different message', () => {
  const { container, rerender } = render(view([assistant(text), assistant(command)]));
  fireEvent.click(container.querySelector('.activity-summary')!);
  rerender(view([assistant(text, command, search)], 'codex', false));
  expect(container.querySelector('.activity-summary')?.getAttribute('aria-expanded')).toBe('false');
});

it('presents a whole-file write without hiding patch and diff controls', () => {
  const write = tool('write', 'Write', { file_path: '/src/App.vue', content: '<template>OK</template>' });
  const { container } = render(view([assistant(command, write)]));
  expect(container.querySelectorAll('.activity-summary')).toHaveLength(1);
  fireEvent.click(container.querySelector('.edit-line')!);
  expect(container.querySelector('.edit-preview pre')?.textContent).toBe('<template>OK</template>');
  expect(container.querySelector('.edit-stats')).toBeNull();
  expect(groupBlocks([write, tool('patch', 'apply_patch'), tool('edit', 'Edit')]).map(group => group.type))
    .toEqual(['edit_group']);
});

it('keeps structured results and images lazy, with the full file path shown only once', () => {
  const { container } = render(view([assistant(file)], 'gemini', false, () => ({
    type: 'tool_result', content: [
      { type: 'resource', resource: { uri: 'file:///src/App.vue' } },
      { type: 'image', source: { type: 'base64', data: 'AA==' } },
    ],
  })));
  expect(container.querySelector('img')).toBeNull();
  const toggle = container.querySelector('.activity-toggle')!;
  fireEvent.click(toggle);
  expect(container.querySelector('.activity-detail img')).toBeTruthy();
  expect(container.querySelector('.activity-output')?.textContent).toContain('file:///src/App.vue');
  expect(container.querySelector('.activity-input')).toBeNull();
  fireEvent.keyDown(toggle, { key: 'Escape' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(toggle);
});

it('loads a path-only screenshot on expansion and ignores replies for a previous row', () => {
  const path = 'file:///project/hello%20%E4%B8%96%E7%95%8C/first.png';
  const send = vi.mocked(sendBridgeEvent).mockClear().mockReturnValue(true);
  const { container } = render(view([assistant(tool('first', 'imageView', { path }), image)], 'codex', false,
    () => ({ type: 'tool_result', content: '' })));
  const requests = () => send.mock.calls.filter(([type]) => type === 'preview_local_image')
    .map(([, json]) => JSON.parse(json!));
  const reply = (index: number, src?: string) => act(() => {
    window.dispatchEvent(new CustomEvent('java-local-image-preview', { detail: { requestId: requests()[index].requestId, src } }));
  });
  expect(requests()).toHaveLength(0);
  const toggles = container.querySelectorAll('.activity-toggle');
  fireEvent.click(toggles[0]);
  expect(requests()).toEqual([{ requestId: expect.any(String), path }]);
  expect(container.querySelector('.tool-file-link')?.textContent).toBe('/project/hello 世界/first.png');
  expect(container.textContent).not.toContain('tools.bashGroupNoOutput');
  fireEvent.click(toggles[1]);
  reply(0, 'data:image/png;base64,AAAA');
  expect(container.querySelector('img')).toBeNull();
  reply(1);
  expect(container.textContent).toContain('tools.activity.imageUnavailable');
  expect(container.querySelector('.tool-file-link')?.textContent).toBe('/out/demo.png');
  fireEvent.click(toggles[0]);
  reply(2, 'data:image/png;base64,AA==');
  const thumbnail = container.querySelector('img')!;
  expect(thumbnail.getAttribute('src')).toBe('data:image/png;base64,AA==');
  fireEvent.click(thumbnail);
  expect(document.querySelector('.image-preview-overlay img')?.getAttribute('src')).toBe(thumbnail.src);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(document.querySelector('.image-preview-overlay')).toBeNull();
  fireEvent.error(thumbnail);
  expect(container.textContent).toContain('tools.activity.imageUnavailable');
  expect(container.querySelector('img')).toBeNull();
});

it('skips local reads for embedded images, failed or pending calls, and regular file reads', () => {
  const send = vi.mocked(sendBridgeEvent).mockClear().mockReturnValue(true);
  const { container } = render(view([assistant(image, tool('f', 'view_image', { path: 'failed.png' }),
    tool('p', 'imageView', { path: 'pending.png' }), file)], 'codex', true, id => {
    if (id === 'p') return null;
    if (id === 'i') return { type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: 'AA==' } }] };
    return { type: 'tool_result', content: '', is_error: id === 'f' };
  }));
  for (const toggle of container.querySelectorAll('.activity-toggle')) fireEvent.click(toggle);
  expect(send.mock.calls.some(([type]) => type === 'preview_local_image')).toBe(false);
  expect(container.textContent).toContain('tools.bashGroupNoOutput');
});
