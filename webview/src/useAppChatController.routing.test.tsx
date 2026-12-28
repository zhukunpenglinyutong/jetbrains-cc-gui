import { act } from '@testing-library/react';
import { lastRequest, renderSessionController, sentTurns } from './useAppChatController.fixture';
import { getSessionTransitionToken } from './utils/sessionTransitionState';
import type { ChatInputBoxHandle } from './components/ChatInputBox/types';

const attachment = { id: 'file', fileName: 'diagram.png', mediaType: 'image/png', data: 'YQ==' };
const draftAttachment = { ...attachment, id: 'draft', fileName: 'draft.png' };
const metadata = {
  draftContent: 'see @diagram',
  draftFileReferences: { diagram: '/project/diagram' },
  fileReferences: { diagram: '/project/diagram' },
};

function createDraft() {
  return {
    getValue: () => 'unfinished',
    setValue: vi.fn(),
    focus: vi.fn(),
    clear: vi.fn(),
    hasContent: () => true,
    getFileTags: () => [],
    getAttachments: () => [draftAttachment],
    setAttachments: vi.fn(() => true),
    canApplyAttachments: vi.fn(() => true),
    hasPendingImagePastes: vi.fn(() => false),
  } satisfies ChatInputBoxHandle;
}

function interrupts() {
  return vi.mocked(window.sendToJava!).mock.calls.filter(([line]) => line === 'interrupt_session:');
}

describe('submission ownership', () => {
  it.each(['/new', '/clear', '/reset'])('lets %s replace a timed-out load before routing pending messages', command => {
    const { result } = renderSessionController();
    act(() => result.current.controller.loadHistorySession('abandoned', 'claude'));
    const abandoned = lastRequest('load_session').transitionToken;
    act(() => {
      result.current.controller.handleSubmit('same text', [attachment]);
      vi.advanceTimersByTime(15_001);
    });
    act(() => result.current.controller.handleSubmit(command));
    const accepted = lastRequest('create_new_session').transitionToken;
    expect(accepted).not.toBe(abandoned);
    expect(getSessionTransitionToken()).toBe(accepted);
    act(() => {
      result.current.controller.handleSubmit('same text', [draftAttachment], metadata);
      result.current.controller.handleSubmit('same text', [attachment], metadata, 'outgoing');
      result.current.controller.handleSubmit('/btw private');
    });
    const rows = result.current.controller.messageQueue;
    expect(rows.map(row => row.content)).toEqual(['same text', 'same text', 'same text']);
    expect(rows[1]).toMatchObject({ ...metadata, attachments: [draftAttachment] });
    expect(new Set(rows.map(row => row.id)).size).toBe(3);
    act(() => {
      window.clearMessages!(undefined, abandoned);
      window.historyLoadComplete!(0, abandoned);
    });
    expect(sentTurns()).toEqual([]);
    expect(result.current.controller.messageQueue).toEqual(rows);

    act(() => {
      window.clearMessages!(undefined, accepted);
      window.historyLoadComplete!(0, accepted);
    });
    expect(sentTurns()).toHaveLength(1);
    expect(lastRequest('send_message_with_attachments')).toMatchObject({
      text: 'same text', attachments: [{ fileName: 'draft.png' }],
    });
    expect(result.current.controller.messageQueue).toEqual([]);
  });

  it('keeps an outgoing lifecycle command and a local command scoped to a switch', () => {
    const { result } = renderSessionController();
    act(() => result.current.controller.loadHistorySession('destination', 'claude'));
    const token = lastRequest('load_session').transitionToken;
    act(() => {
      result.current.controller.handleSubmit('/new', [attachment], metadata, 'outgoing');
      result.current.controller.handleSubmit('/resume');
    });
    expect(getSessionTransitionToken()).toBe(token);
    expect(result.current.ui.currentView).toBe('chat');
    expect(result.current.controller.messageQueue).toMatchObject([
      { content: '/new', ...metadata, attachments: [attachment] },
      { content: '/resume' },
    ]);
    expect(window.sendToJava).not.toHaveBeenCalledWith(expect.stringMatching(/^create_new_session:/));
    expect(sentTurns()).toHaveLength(0);
  });

  it('distinguishes empty drafts, attachment-only input and local commands during a turn', () => {
    const { result } = renderSessionController();
    act(() => window.showLoading!('true'));
    const empty = ' \u200B\u200C\u200D\uFEFF ';
    act(() => {
      result.current.controller.handleSubmit(empty);
      result.current.controller.handleSubmit(empty, [attachment], metadata);
      result.current.controller.handleSubmit(' /p\u200Blan prepare a fix ');
      result.current.controller.handleSubmit('/continue');
    });
    expect(result.current.controller.messageQueue).toMatchObject([
      { content: empty, ...metadata, attachments: [attachment] },
    ]);
    expect(result.current.ui.toasts).toContainEqual(expect.objectContaining({ message: 'Plan mode enabled' }));
    expect(result.current.ui.currentView).toBe('history');
    expect(sentTurns()).toHaveLength(0);
  });
});

describe('queued message controls', () => {
  it('rechecks transition state before a previously rendered send can interrupt a turn', () => {
    const { result } = renderSessionController();
    act(() => window.showLoading!('true'));
    act(() => result.current.controller.handleSubmit('keep me', [attachment]));
    const { messageQueue, handleSendQueuedMessage } = result.current.controller;
    act(() => {
      window.sessionTransitionStarted!('new-session', '', 'backend:pending');
      handleSendQueuedMessage!(messageQueue[0].id);
    });
    expect(result.current.controller.handleSendQueuedMessage).toBeUndefined();
    expect(result.current.controller.messageQueue).toEqual(messageQueue);
    expect(interrupts()).toHaveLength(0);
    expect(sentTurns()).toHaveLength(0);
  });

  it('interrupts once for synchronous clicks on different rows and dispatches the latest choice', () => {
    const { result } = renderSessionController();
    act(() => window.showLoading!('true'));
    act(() => {
      result.current.controller.handleSubmit('first');
      result.current.controller.handleSubmit('second', [attachment]);
      result.current.controller.handleSubmit('third');
    });
    const { messageQueue: [first, second, third], handleSendQueuedMessage } = result.current.controller;
    act(() => {
      handleSendQueuedMessage!(third.id);
      handleSendQueuedMessage!(second.id);
    });
    expect(interrupts()).toHaveLength(1);
    expect(sentTurns()).toEqual([]);
    act(() => window.showLoading!('false'));
    expect(sentTurns()).toHaveLength(1);
    expect(lastRequest('send_message_with_attachments')).toMatchObject({
      text: 'second', attachments: [{ fileName: 'diagram.png' }],
    });
    expect(result.current.controller.messageQueue).toEqual([third, first]);
  });

  it('leaves the row intact until the draft accepts both text and attachments, then takes it once', () => {
    const { result, rerender } = renderSessionController();
    act(() => window.showLoading!('true'));
    act(() => result.current.controller.handleSubmit('resolved', [attachment], metadata));
    const { messageQueue: [row], chatInputRef } = result.current.controller;
    const edit = () => result.current.controller.handleEditQueuedMessage(row.id);
    act(edit);
    expect(result.current.controller.messageQueue).toEqual([row]);
    const draft = createDraft();
    chatInputRef.current = draft;
    rerender();
    expect(result.current.controller.chatInputRef).toBe(chatInputRef);

    draft.canApplyAttachments.mockReturnValueOnce(false);
    act(edit);
    expect(result.current.ui.toasts.at(-1)).toMatchObject({ message: 'chat.queue.editBlockedAttachments', type: 'warning' });
    expect(result.current.controller.messageQueue).toEqual([row]);

    draft.hasPendingImagePastes.mockReturnValueOnce(true);
    act(edit);
    expect(result.current.ui.toasts.at(-1)).toMatchObject({ message: 'chat.pasteImagePreparing', type: 'info' });
    expect(result.current.controller.messageQueue).toEqual([row]);
    expect(draft.setValue).not.toHaveBeenCalled();
    expect(draft.setAttachments).not.toHaveBeenCalled();

    act(() => { edit(); edit(); });
    expect(draft.setValue).toHaveBeenCalledOnce();
    expect(draft.setValue).toHaveBeenCalledWith('unfinished\n\nsee @diagram', metadata.draftFileReferences);
    expect(draft.setAttachments).toHaveBeenCalledWith([draftAttachment, attachment]);
    expect(draft.focus).toHaveBeenCalledOnce();
    expect(result.current.ui.draftInput).toBe('unfinished\n\nsee @diagram');
    expect(result.current.ui.toasts.at(-1)).toMatchObject({ message: 'chat.queue.mergedIntoDraft', type: 'info' });
    expect(result.current.controller.messageQueue).toEqual([]);
    expect(sentTurns()).toEqual([]);
  });
});
