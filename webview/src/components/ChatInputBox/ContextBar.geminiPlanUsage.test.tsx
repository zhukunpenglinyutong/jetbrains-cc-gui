import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextBar } from './ContextBar';

const w = window as unknown as {
  sendToJava?: (cmd: string) => void;
  updateGeminiPlanUsage?: (requestId: string, json: string) => void;
};

const baseProps = {
  showUsage: true,
  selectedModel: 'gemini-3.7-flash-high',
};

afterEach(() => {
  delete w.sendToJava;
  delete w.updateGeminiPlanUsage;
  localStorage.clear();
});

function sentCommands(): string[] {
  return (w.sendToJava as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as string);
}

/**
 * Review round 2: the bar keeps the v0.6.7 plan usage indicator, fed by the
 * account-wide bridge probe. These tests pin the wiring end to end — the
 * gemini gate, the requestId contract and the remaining share by family.
 */
describe('ContextBar Antigravity quota', () => {
  it('polls get_gemini_plan_usage with a request id when provider is gemini', () => {
    w.sendToJava = vi.fn();
    render(<ContextBar {...baseProps} currentProvider="gemini" />);

    expect(sentCommands()).toEqual([expect.stringMatching(/^get_gemini_plan_usage:\d+$/)]);
  });

  it('renders the selected model billing family as remaining percent', () => {
    w.sendToJava = vi.fn();
    render(<ContextBar {...baseProps} currentProvider="gemini" />);
    const command = sentCommands()[0];

    act(() => {
      w.updateGeminiPlanUsage?.(command.slice('get_gemini_plan_usage:'.length), JSON.stringify({
        status: 'ok',
        fetchedAt: 1_790_000_000_000,
        windows: [
          { id: 'gemini-5h', remainingPercent: 42 },
          { id: 'gemini-weekly', remainingPercent: 10 },
          { id: '3p-5h', remainingPercent: 0 },
          { id: '3p-weekly', remainingPercent: 0 },
        ],
      }));
    });
    // Show the remaining share of the gemini family 5h window; 3p rows stay out of the bar.
    expect(screen.getByText('42%')).toBeTruthy();
    expect(screen.queryByText('100%')).toBeNull();
    expect(screen.getByRole('group').getAttribute('data-tooltip')).toContain('Antigravity plan usage');
  });

  it('keeps its window choice under the gemini storage key, apart from Claude', () => {
    w.sendToJava = vi.fn();
    render(<ContextBar {...baseProps} currentProvider="gemini" />);
    const command = sentCommands()[0];

    act(() => {
      w.updateGeminiPlanUsage?.(command.slice('get_gemini_plan_usage:'.length), JSON.stringify({
        status: 'ok',
        fetchedAt: 1_790_000_000_000,
        windows: [
          { id: 'gemini-5h', remainingPercent: 42 },
          { id: 'gemini-weekly', remainingPercent: 10 },
        ],
      }));
    });

    fireEvent.click(screen.getByRole('button', { name: 'Click period label to switch window' }));
    expect(localStorage.getItem('ccgui.planUsage.gemini.windowId')).toBe('gemini-weekly');
    expect(localStorage.getItem('ccgui.planUsage.windowId')).toBeNull();
  });

  it('never polls gemini usage for other providers', () => {
    w.sendToJava = vi.fn();
    render(<ContextBar {...baseProps} currentProvider="claude" />);

    expect(sentCommands().filter((command) => command.startsWith('get_gemini_plan_usage'))).toEqual([]);
  });
});
