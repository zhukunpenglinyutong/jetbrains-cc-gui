import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionSupplierContext } from '../../contexts/SessionSupplierContext';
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

describe('ContextBar Antigravity quota', () => {
  it('queries once on selection and again when a turn settles, without clearing the current reading', () => {
    w.sendToJava = vi.fn();
    const bar = (busy: boolean, chatVisible = true) => (
      <SessionSupplierContext.Provider value={{
        provider: 'gemini', suppliers: [], busy, chatVisible, pending: false, error: false, missing: false,
        deferred: false, refresh: vi.fn(), selectSupplier: vi.fn(), thinkingSettings: null,
      }}>
        <ContextBar {...baseProps} currentProvider="gemini" />
      </SessionSupplierContext.Provider>
    );
    const { rerender } = render(bar(false));

    expect(sentCommands()).toEqual([expect.stringMatching(/^get_gemini_plan_usage:\d+$/)]);
    act(() => w.updateGeminiPlanUsage?.(sentCommands()[0].split(':')[1], JSON.stringify({
      status: 'ok', fetchedAt: Date.now(), windows: [{ id: 'gemini-5h', remainingPercent: 42 }],
    })));
    rerender(bar(true));
    rerender(bar(true));
    expect(sentCommands()).toHaveLength(1);
    expect(screen.getByText('42%')).toBeTruthy();
    rerender(bar(false));
    rerender(bar(false));
    expect(sentCommands()).toHaveLength(2);
    expect(sentCommands()[1]).toMatch(/^get_gemini_plan_usage:\d+$/);
    expect(sentCommands()[1]).not.toBe(sentCommands()[0]);
    expect(screen.getByText('42%')).toBeTruthy();
    act(() => w.updateGeminiPlanUsage?.(sentCommands()[1].split(':')[1], JSON.stringify({
      status: 'unavailable', reasonCode: 'timeout',
    })));
    expect(screen.queryByText('42%')).toBeNull();
    rerender(bar(true));
    rerender(bar(true, false));
    rerender(bar(false, false));
    expect(sentCommands()).toHaveLength(2);
    rerender(bar(false, true));
    expect(sentCommands()).toHaveLength(3);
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

  it('never requests gemini usage for other providers', () => {
    w.sendToJava = vi.fn();
    render(<ContextBar {...baseProps} currentProvider="claude" />);

    expect(sentCommands().filter((command) => command.startsWith('get_gemini_plan_usage'))).toEqual([]);
  });
});
