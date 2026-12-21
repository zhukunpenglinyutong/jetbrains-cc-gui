import { finishSessionTransition, prepareSessionTransition } from '../utils/sessionTransitionState';
import { act, fireEvent, render, screen } from '@testing-library/react';
import SideQuestionPanel from './SideQuestionPanel';
import {
  bindSideQuestionSession,
  openSideQuestion,
  resetSideQuestionState,
  resolveSideQuestion,
  startSideQuestionTurn,
} from '../utils/sideQuestionStore';

vi.mock('./MarkdownBlock', () => ({
  default: ({ content }: { content?: string }) => <div data-testid="markdown">{content}</div>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

describe('SideQuestionPanel', () => {
  beforeEach(() => {
    resetSideQuestionState();
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p1' });
    window.sendToJava = vi.fn();
  });

  it('renders nothing while closed', () => {
    const { container } = render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    expect(container.innerHTML).toBe('');
  });

  it('shows a pending question, then the resolved answer, and closes on Escape', () => {
    const { rerender } = render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('What is foo?', 'req-1'));
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('What is foo?')).toBeTruthy();
    expect(screen.getByText('Thinking…')).toBeTruthy();

    act(() => resolveSideQuestion('req-1', { success: true, response: 'Foo is a **bar**.' }));
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);
    expect(screen.getByTestId('markdown').textContent).toBe('Foo is a **bar**.');

    fireEvent.keyDown(window, { key: 'Escape' });
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('sends a follow-up with the side-only history, clears the input and keeps focus', () => {
    const { rerender } = render(<SideQuestionPanel selectedModel="claude-opus-5" longContextEnabled />);
    act(() => startSideQuestionTurn('First?', 'req-1'));
    act(() => resolveSideQuestion('req-1', { success: true, response: 'First answer' }));
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" longContextEnabled />);

    const input = screen.getByPlaceholderText('Ask a follow-up…') as HTMLInputElement;
    input.blur();
    expect(document.activeElement).not.toBe(input);
    fireEvent.change(input, { target: { value: 'Second?' } });
    fireEvent.submit(input.closest('form')!);

    const sent = (window.sendToJava as any).mock.calls[0][0] as string;
    expect(sent.startsWith('ask_side_question:')).toBe(true);
    const payload = JSON.parse(sent.substring('ask_side_question:'.length));
    expect(payload.question).toBe('Second?');
    expect(payload.history).toEqual([{ question: 'First?', response: 'First answer' }]);
    expect(payload.model).toBe('claude-opus-5[1m]');
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    act(() => resolveSideQuestion(payload.requestId, { success: true, response: 'Second answer' }));
    expect(document.activeElement).toBe(input);
  });

  it('blocks follow-ups during a switch and retains the draft if the switch fails', () => {
    render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('First?', 'first'));
    act(() => resolveSideQuestion('first', { success: true, response: 'Private' }));
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Second?' } });
    act(() => prepareSessionTransition('B', vi.fn()));
    try {
      expect(input.disabled).toBe(true);
      fireEvent.submit(input.closest('form')!);
      expect(window.sendToJava).not.toHaveBeenCalled();
    } finally {
      act(() => finishSessionTransition());
    }
    expect(input.value).toBe('Second?');
    expect(input.disabled).toBe(false);
  });

  it('keeps the input usable while pending and lets the next question replace the pending one', () => {
    render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('Broken?', 'req-1'));
    act(() => resolveSideQuestion('req-1', { success: false, error: 'SDK too old' }));
    act(() => startSideQuestionTurn('Still waiting?', 'req-2'));

    expect(screen.getByRole('alert').textContent).toBe('SDK too old');
    const input = screen.getByPlaceholderText('Ask a follow-up…') as HTMLInputElement;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { value: 'Next?' } });
    fireEvent.submit(input.closest('form')!);

    const events = (window.sendToJava as any).mock.calls.map(([event]: [string]) => event);
    expect(events).toContain('cancel_side_question:{"requestId":"req-2"}');
    expect(events.some((event: string) => event.startsWith('ask_side_question:'))).toBe(true);
    expect(screen.getByText('Next?')).toBeTruthy();
    const alerts = screen.getAllByRole('alert');
    expect(alerts[alerts.length - 1].textContent).toBe('Replaced by your next question.');
  });

  it('keeps the follow-up input enabled and focused while a side question is pending', () => {
    const { rerender } = render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('First?', 'req-focus-1'));
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);

    const input = screen.getByPlaceholderText('Ask a follow-up…') as HTMLInputElement;
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  it('does not steal focus when the user moved it elsewhere after asking', () => {
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    try {
      const { rerender } = render(<SideQuestionPanel selectedModel="claude-opus-5" />);
      act(() => startSideQuestionTurn('First?', 'req-focus-2'));
      rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);
      act(() => { outside.focus(); });

      act(() => resolveSideQuestion('req-focus-2', { success: true, response: 'Answer' }));
      rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it('ignores Escape while an IME composition is active', () => {
    const { rerender } = render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('What is foo?', 'req-ime'));
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('returns focus to the main input when the panel closes', () => {
    const focusMain = vi.fn();
    window.focusChatInput = focusMain;
    try {
      render(<SideQuestionPanel selectedModel="claude-opus-5" />);
      act(() => { openSideQuestion(); });
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(focusMain).toHaveBeenCalledTimes(1);

      act(() => { openSideQuestion(); });
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(focusMain).toHaveBeenCalledTimes(2);
    } finally {
      delete window.focusChatInput;
    }
  });

  it('restores the previous side thread when /btw is used again after closing', () => {
    render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('First?', 'req-1'));
    act(() => resolveSideQuestion('req-1', { success: true, response: 'First answer' }));
    expect(screen.getByText('First answer')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => startSideQuestionTurn('Second?', 'req-2'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('First?')).toBeTruthy();
    expect(screen.getByTestId('markdown').textContent).toBe('First answer');
    expect(screen.getByText('Second?')).toBeTruthy();
    expect(screen.getByText('Thinking…')).toBeTruthy();
  });

  it('clears the side thread from the header button without closing the panel', () => {
    render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('First?', 'req-1'));
    act(() => resolveSideQuestion('req-1', { success: true, response: 'First answer' }));

    const clearButton = screen.getByRole('button', { name: 'Clear side questions' }) as HTMLButtonElement;
    expect(clearButton.disabled).toBe(false);
    fireEvent.click(clearButton);

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByText('First?')).toBeNull();
    expect(screen.queryByTestId('markdown')).toBeNull();
    expect(clearButton.disabled).toBe(true);

    const input = screen.getByPlaceholderText('Ask a follow-up…');
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'Fresh?' } });
    fireEvent.submit(input.closest('form')!);
    const sent = (window.sendToJava as any).mock.calls[0][0] as string;
    const payload = JSON.parse(sent.substring('ask_side_question:'.length));
    expect(payload.question).toBe('Fresh?');
    expect(payload.history).toEqual([]);
  });

  it('opens an empty panel with the input focused when bare /btw reopens it', () => {
    render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => { expect(openSideQuestion()).toBe(true); });

    expect(screen.getByRole('dialog')).toBeTruthy();
    const input = screen.getByPlaceholderText('Ask a follow-up…');
    expect(document.activeElement).toBe(input);
    expect((screen.getByRole('button', { name: 'Clear side questions' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the answer that arrived after the panel was closed when reopened', () => {
    render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('Slow?', 'req-slow'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.sendToJava).not.toHaveBeenCalled();

    act(() => resolveSideQuestion('req-slow', { success: true, response: 'Arrived later' }));
    act(() => { expect(openSideQuestion()).toBe(true); });
    expect(screen.getByText('Slow?')).toBeTruthy();
    expect(screen.getByTestId('markdown').textContent).toBe('Arrived later');
  });

  it('shows a notice when a pending question is replaced by the next one', () => {
    render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('Slow?', 'req-slow'));
    act(() => startSideQuestionTurn('Next?', 'req-next'));

    expect(screen.getByText('Slow?')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('Replaced by your next question.');
    expect(screen.getByText('Next?')).toBeTruthy();
  });
});
