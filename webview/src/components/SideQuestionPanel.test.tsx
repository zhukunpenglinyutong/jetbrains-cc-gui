import { act, fireEvent, render, screen } from '@testing-library/react';
import SideQuestionPanel from './SideQuestionPanel';
import {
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

  it('sends a follow-up with the side-only history and clears the input', () => {
    const { rerender } = render(<SideQuestionPanel selectedModel="claude-opus-5" longContextEnabled />);
    act(() => startSideQuestionTurn('First?', 'req-1'));
    act(() => resolveSideQuestion('req-1', { success: true, response: 'First answer' }));
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" longContextEnabled />);

    const input = screen.getByPlaceholderText('Ask a follow-up…');
    fireEvent.change(input, { target: { value: 'Second?' } });
    fireEvent.submit(input.closest('form')!);

    const sent = (window.sendToJava as any).mock.calls[0][0] as string;
    expect(sent.startsWith('ask_side_question:')).toBe(true);
    const payload = JSON.parse(sent.substring('ask_side_question:'.length));
    expect(payload.question).toBe('Second?');
    expect(payload.history).toEqual([{ question: 'First?', response: 'First answer' }]);
    expect(payload.model).toBe('claude-opus-5[1m]');
    expect((input as HTMLInputElement).value).toBe('');
  });

  it('renders errors and disables the input while a side question is pending', () => {
    const { rerender } = render(<SideQuestionPanel selectedModel="claude-opus-5" />);
    act(() => startSideQuestionTurn('Broken?', 'req-1'));
    act(() => resolveSideQuestion('req-1', { success: false, error: 'SDK too old' }));
    act(() => startSideQuestionTurn('Still waiting?', 'req-2'));
    rerender(<SideQuestionPanel selectedModel="claude-opus-5" />);

    expect(screen.getByRole('alert').textContent).toBe('SDK too old');
    expect((screen.getByPlaceholderText('Ask a follow-up…') as HTMLInputElement).disabled).toBe(true);
  });
});
