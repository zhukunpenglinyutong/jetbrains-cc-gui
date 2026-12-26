import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { TFunction } from 'i18next';
import type { ClaudeContentBlock } from '../../types';
import { GroupedBlocksRenderer } from './GroupedBlocksRenderer';
import { groupBlocks } from './groupBlocks';
import { matchErrorPattern } from '../../utils/errorMatcher';
import { displayToolResults } from '../../utils/displayToolResults';
import {
  BASH_GROUP_COLLAPSED_KEY,
  bashGroupCollapsePreference,
} from '../../utils/bashGroupCollapsePreference';
import {
  EDIT_GROUP_COLLAPSED_KEY,
  editGroupCollapsePreference,
} from '../../utils/editGroupCollapsePreference';
import {
  TOOL_ACTIVITY_EXPANDED_KEY,
  toolActivityExpandPreference,
} from '../../utils/toolActivityExpandPreference';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../utils/bridge', () => ({
  openFile: vi.fn(),
  showDiff: vi.fn(),
  refreshFile: vi.fn(),
  sendToJava: vi.fn(),
}));
vi.mock('../../hooks/useResolvedFileLinkTooltip', () => ({
  useResolvedFileLinkTooltip: (filePath: string) => ({ title: filePath }),
}));

function renderGroups(provider: string, blocks: ClaudeContentBlock[], overrides: Partial<ComponentProps<typeof GroupedBlocksRenderer>> = {}) {
  const props: ComponentProps<typeof GroupedBlocksRenderer> = {
    message: { type: 'assistant', raw: { content: blocks } },
    messageIndex: 0,
    messageKey: 'message-1',
    t: ((key: string) => key) as TFunction,
    getMessageText: () => '',
    findToolResult: () => undefined,
    isProviderNotConfigured: false,
    errorDiagnosticPattern: null,
    isEmptyStreamingPlaceholder: false,
    currentProvider: provider,
    groupedBlocks: groupBlocks(blocks),
    renderedBlockCount: blocks.length,
    isMessageStreaming: true,
    isThinking: false,
    isLast: true,
    isThinkingExpanded: () => false,
    onToggleThinking: vi.fn(),
    ...overrides,
  };
  return render(<GroupedBlocksRenderer {...props} />);
}

it('looks up each single and grouped search result once at the original message index', () => {
  const findToolResult = vi.fn(() => undefined);
  const { container } = renderGroups('claude', [
    { type: 'tool_use', name: 'Grep', id: 'one', input: { pattern: 'first' } },
    { type: 'tool_use', name: 'Read', id: 'read', input: { file_path: 'notes.md' } },
    { type: 'tool_use', name: 'Grep', id: 'two', input: { pattern: 'second' } },
    { type: 'tool_use', name: 'Glob', id: 'three', input: { pattern: '*.ts' } },
  ], { messageIndex: 17, findToolResult });
  expect(container.querySelectorAll('.content-block')).toHaveLength(1);
  expect(container.textContent).toContain('tools.activity.search');
  expect(findToolResult.mock.calls.map(args => args.slice(0, 2))).toEqual([['one', 17], ['read', 17], ['two', 17], ['three', 17]]);
});

it('keeps exec and dry-run receipts distinct when merged into one row with a repeated ID', () => {
  const calls: ClaudeContentBlock[] = [
    { type: 'tool_use', name: 'exec', id: 'tool', input: { code: 'await tools.custom()' } },
    { type: 'tool_use', name: 'apply_patch', id: 'tool', input: { server: 'jetbrains', arguments: { dryRun: true } } },
  ];
  const lookup = displayToolResults(new Set(['tool']), calls.flatMap((call, index) => [
    { type: 'assistant' as const, raw: { content: [call] } },
    { type: 'user' as const, raw: { content: [{ type: 'tool_result' as const, tool_use_id: 'tool',
      content: index ? 'preview' : 'failure', is_error: !index }] } },
  ]), [{ type: 'assistant' }], () => calls, () => null);
  const { container } = renderGroups('codex', calls, { findToolResult: lookup });
  const cards = container.querySelectorAll('.inline-tool');
  expect(cards[0].querySelector('.tool-status-indicator.error')).toBeTruthy();
  expect(cards[1].querySelector('.tool-status-indicator.completed')).toBeTruthy();
});

it('preserves a denied command when a batch also has pending commands', () => {
  const previous = window.__deniedToolIds;
  window.__deniedToolIds = new Set(['denied']);
  try {
    const { container } = renderGroups('codex', [
      { type: 'tool_use', name: 'Bash', id: 'denied', input: { command: 'echo one' } },
      { type: 'tool_use', name: 'Bash', id: 'pending', input: { command: 'echo two' } },
    ]);
    expect(container.querySelector('.activity-row.error')).toBeTruthy();
    expect(container.querySelector('.activity-row.pending')).toBeTruthy();
  } finally {
    window.__deniedToolIds = previous;
  }
});

describe('GroupedBlocksRenderer recovery diagnostics', () => {
  it.each([
    'thread saved already has an active writer',
    'thread saved already has a live local writer',
    'Codex thread is already owned by another window',
    'Codex thread is already owned by another chat window',
  ])('shows release instructions alongside the original writer error: %s', (error) => {
    const { getByText } = renderGroups('codex', [], {
      message: { type: 'error', content: error },
      getMessageText: () => error,
      errorDiagnosticPattern: matchErrorPattern(error),
    });
    expect(getByText(error)).toBeTruthy();
    expect(getByText('errorDiagnostic.codexWriterConflict.solutions.releaseWriter.step0')).toBeTruthy();
  });
});

describe('GroupedBlocksRenderer shared CLI collapse preferences', () => {
  beforeEach(() => {
    localStorage.removeItem(BASH_GROUP_COLLAPSED_KEY);
    localStorage.removeItem(EDIT_GROUP_COLLAPSED_KEY);
    localStorage.removeItem(TOOL_ACTIVITY_EXPANDED_KEY);
  });

  const providers = ['claude', 'codex', 'grok', 'kimi', 'opencode', 'pi', 'omp', 'dsh', 'gemini', 'minimax', 'zcode'];

  it.each(providers)('uses the command preference for %s command groups', (provider) => {
    bashGroupCollapsePreference.set(true);
    const blocks: ClaudeContentBlock[] = [
      'Bash', 'run_terminal_cmd', 'exec_command', 'execute_command', 'shell_command',
    ].map((name, index) => ({
      type: 'tool_use', id: `command-${index}`, name, input: { command: `echo ${index}` },
    }));
    const { container } = renderGroups(provider, blocks);
    expect(container.querySelector('.activity-summary')?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.activity-list')).toBeNull();

    act(() => bashGroupCollapsePreference.set(false));
    expect(container.querySelectorAll('.activity-row')).toHaveLength(5);
  });

  it.each(providers)('uses an independent preference for %s file edit groups', (provider) => {
    editGroupCollapsePreference.set(true);
    const blocks: ClaudeContentBlock[] = [
      { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'echo one' } },
      { type: 'tool_use', id: 'bash-2', name: 'Bash', input: { command: 'echo two' } },
      { type: 'tool_use', id: 'edit-1', name: 'Edit', input: {
        file_path: '/project/one.ts', old_string: 'old', new_string: 'new',
      } },
      { type: 'tool_use', id: 'edit-2', name: 'Edit', input: {
        file_path: '/project/two.ts', old_string: 'old', new_string: 'new',
      } },
    ];
    const { container, getByText } = renderGroups(provider, blocks);
    // An edit starts the next activity. A manual look back must survive preference changes.
    expect(container.querySelector('.activity-summary')?.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(container.querySelector('.activity-summary')!);
    expect(container.querySelectorAll('.activity-row')).toHaveLength(2);
    expect(container.querySelector('.file-list-container')).toBeNull();

    act(() => editGroupCollapsePreference.set(false));
    expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);
    fireEvent.click(getByText('tools.editBatchTitle').closest('.task-header') as HTMLElement);
    expect(container.querySelector('.file-list-container')).toBeNull();
    expect(container.querySelectorAll('.activity-row')).toHaveLength(2);
  });

  it.each(providers)('expands every group in %s messages when the expand preference is on', (provider) => {
    toolActivityExpandPreference.set(true);
    try {
      const blocks: ClaudeContentBlock[] = [
        { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'echo one' } },
        { type: 'tool_use', id: 'edit-1', name: 'Edit', input: {
          file_path: '/project/one.ts', old_string: 'old', new_string: 'new',
        } },
        { type: 'tool_use', id: 'edit-2', name: 'Edit', input: {
          file_path: '/project/two.ts', old_string: 'old', new_string: 'new',
        } },
      ];
      const { container } = renderGroups(provider, blocks, { followActivity: false });
      expect(container.querySelector('.activity-summary')?.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelectorAll('.activity-row')).toHaveLength(1);
      expect(container.querySelector('.task-header')?.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);

      // Each collapse switch still overrides only its own group type.
      act(() => bashGroupCollapsePreference.set(true));
      expect(container.querySelector('.activity-summary')?.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('.task-header')?.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelectorAll('.file-list-item')).toHaveLength(2);

      act(() => editGroupCollapsePreference.set(true));
      expect(container.querySelector('.task-header')?.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('.file-list-container')).toBeNull();
    } finally {
      act(() => {
        toolActivityExpandPreference.set(false);
        bashGroupCollapsePreference.set(false);
        editGroupCollapsePreference.set(false);
      });
    }
  });
});
