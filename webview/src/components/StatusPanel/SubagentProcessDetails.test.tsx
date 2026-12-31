import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SubagentProcessDetails from './SubagentProcessDetails';
import type { SubagentHistoryResponse } from '../../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const history: SubagentHistoryResponse = {
  success: true,
  completed: true,
  messages: [
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'first reasoning step' }],
      },
    },
  ],
};

afterEach(() => cleanup());

describe('SubagentProcessDetails', () => {
  it.each(['list', 'status'])('keeps failed Gemini %s checks on the right call when IDs repeat', action => {
    const check = (task: string) => ({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'check', name: 'manage_task', input: { Action: action, TaskId: task } },
    ] } });
    const receipt = (failed: boolean) => ({ type: 'user', raw: { message: { content: [
      { type: 'tool_result', tool_use_id: 'check', is_error: failed,
        content: [{ type: 'text', text: failed ? 'Permission denied' : 'Running' }] },
    ] } } });
    const { container } = render(<SubagentProcessDetails history={{ ...history, provider: 'gemini',
      messages: [check('first'), receipt(true), check('second'), receipt(false)] }} canLoad />);
    const error = container.querySelector('.subagent-tool-chip');
    expect(error?.textContent).toContain('Permission denied');
    expect(error?.textContent).toContain('first');
    expect(error?.textContent).not.toContain('second');
    expect(container.querySelector('.subagent-loading-card')).toBeNull();
  });

  it('renders a Gemini action even if the task ID is malformed', () => {
    const { container } = render(<SubagentProcessDetails history={{ ...history, provider: 'gemini', messages: [
      { type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'stop', name: 'manage_task', input: { Action: 'kill', TaskId: { id: 'job' } } },
      ] } },
    ] }} canLoad />);
    expect(container.querySelectorAll('.subagent-tool-chip')).toHaveLength(1);
    expect(container.querySelector('.subagent-tool-chip small')).toBeNull();
  });

  it('discloses bounded history while continuing to show the task and recent activity', () => {
    const { container, rerender } = render(<SubagentProcessDetails prompt="initial task"
      history={{ ...history, truncated: true, omittedRecords: 600 }} canLoad />);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('subagent.process.historyTruncated');
    expect(container.textContent).toContain('initial task');
    expect(container.textContent).toContain('first reasoning step');
    rerender(<SubagentProcessDetails prompt="initial task" history={{ ...history, truncated: false, omittedRecords: 0 }} canLoad />);
    expect(container.querySelector('.subagent-history-truncated')).toBeNull();
  });
  it('renders the prompt section above the thought section', () => {
    const { container } = render(
      <SubagentProcessDetails prompt="investigate the bug" history={history} canLoad />,
    );
    const sections = Array.from(container.querySelectorAll('.subagent-process-section'));
    const promptIdx = sections.findIndex((s) => s.querySelector('.subagent-prompt-card'));
    const thoughtIdx = sections.findIndex((s) => s.textContent?.includes('first reasoning step'));
    expect(promptIdx).toBeGreaterThanOrEqual(0);
    expect(thoughtIdx).toBeGreaterThan(promptIdx);
  });

  it('omits the prompt section when no prompt is provided', () => {
    const { container } = render(<SubagentProcessDetails history={history} canLoad />);
    expect(container.querySelector('.subagent-prompt-card')).toBeNull();
  });

  it('shows history errors only for terminal error status', () => {
    const { container, rerender } = render(
      <SubagentProcessDetails
        history={{ success: false, provider: 'codex', status: 'running', error: 'Codex subagent activity not found yet' }}
        canLoad
      />,
    );

    expect(container.querySelector('.subagent-error')).toBeNull();

    rerender(
      <SubagentProcessDetails
        history={{ success: false, provider: 'codex', status: 'error', error: 'Subagent history failed' }}
        canLoad
      />,
    );

    expect(container.querySelector('.subagent-error')?.textContent).toBe('Subagent history failed');
  });

  it('hides Gemini pending log-not-found while the child is still running', () => {
    const { container, rerender } = render(
      <SubagentProcessDetails
        history={{ success: false, provider: 'gemini', status: 'running', error: 'Subagent log not found yet' }}
        canLoad
      />,
    );

    expect(container.querySelector('.subagent-error')).toBeNull();

    rerender(
      <SubagentProcessDetails
        history={{ success: false, provider: 'gemini', status: 'error', error: 'Invalid agent id' }}
        canLoad
      />,
    );

    expect(container.querySelector('.subagent-error')?.textContent).toBe('Invalid agent id');
  });

  it('keeps Claude lookup failures visible even with a running status', () => {
    const { container } = render(
      <SubagentProcessDetails
        history={{ success: false, provider: 'claude', status: 'running', error: 'Subagent log not found' }}
        canLoad
      />,
    );

    expect(container.querySelector('.subagent-error')?.textContent).toBe('Subagent log not found');
  });
});
