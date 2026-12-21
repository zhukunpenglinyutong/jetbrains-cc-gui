import { setSessionClaudeModelMapping } from './claudeModelMapping';
import { advanceTranscriptIdentity, noteTranscriptSessionId } from './sessionTransitionState';
import {
  bindSideQuestionSession,
  clearSideQuestionHistory,
  closeSideQuestion,
  consumeSideQuestionFocus,
  createSideQuestionRequestId,
  getSideQuestionHistory,
  getSideQuestionState,
  openSideQuestion,
  resetSideQuestionState,
  resolveSideQuestion,
  startSideQuestionTurn,
  subscribeSideQuestion,
} from './sideQuestionStore';
import {
  handleSideQuestionResult,
  isLocalSideQuestionCommand,
  parseSideQuestionCommand,
  submitSideQuestion,
} from './sideQuestion';

describe('parseSideQuestionCommand', () => {
  it('extracts the question after /btw', () => {
    expect(parseSideQuestionCommand('/btw what is foo?')).toEqual({ question: 'what is foo?' });
    expect(parseSideQuestionCommand('  /BTW   spaced  ')).toEqual({ question: 'spaced' });
  });

  it('returns an empty question for bare /btw', () => {
    expect(parseSideQuestionCommand('/btw')).toEqual({ question: '' });
    expect(parseSideQuestionCommand('/btw   ')).toEqual({ question: '' });
  });

  it('ignores other commands and normal messages', () => {
    expect(parseSideQuestionCommand('/btwfoo bar')).toBeNull();
    expect(parseSideQuestionCommand('/context')).toBeNull();
    expect(parseSideQuestionCommand('hello /btw')).toBeNull();
    expect(isLocalSideQuestionCommand('/btw why?')).toBe(true);
    expect(isLocalSideQuestionCommand('/btwfoo')).toBe(false);
  });
});

describe('side question store', () => {
  beforeEach(() => {
    resetSideQuestionState();
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p1' });
    window.sendToJava = vi.fn();
  });

  it('opens a fresh panel on the first question and keeps pending turns out of history', () => {
    startSideQuestionTurn('first?', 'req-1');
    expect(getSideQuestionState().open).toBe(true);
    expect(getSideQuestionState().turns).toHaveLength(1);
    expect(getSideQuestionState().turns[0]).toMatchObject({ question: 'first?', status: 'pending', answer: null });
    expect(getSideQuestionHistory()).toEqual([]);
  });

  it('resolves an answer and exposes it as follow-up history', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSideQuestion(listener);
    startSideQuestionTurn('q1', 'req-1');
    handleSideQuestionResult(JSON.stringify({ success: true, requestId: 'req-1', response: 'a1' }));

    expect(getSideQuestionState().turns[0]).toMatchObject({ status: 'done', answer: 'a1' });
    expect(getSideQuestionHistory()).toEqual([{ question: 'q1', response: 'a1' }]);

    startSideQuestionTurn('q2', 'req-2');
    expect(getSideQuestionState().turns).toHaveLength(2);
    expect(getSideQuestionHistory()).toEqual([{ question: 'q1', response: 'a1' }]);

    resolveSideQuestion('req-2', { success: true, requestId: 'req-2', response: 'a2' });
    expect(getSideQuestionHistory()).toEqual([
      { question: 'q1', response: 'a1' },
      { question: 'q2', response: 'a2' },
    ]);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });

  it('marks failed and unanswered requests as errors', () => {
    startSideQuestionTurn('q1', 'req-1');
    handleSideQuestionResult(JSON.stringify({ success: false, requestId: 'req-1', error: 'SDK missing' }));
    expect(getSideQuestionState().turns[0]).toMatchObject({ status: 'error', error: 'SDK missing' });

    startSideQuestionTurn('q2', 'req-2');
    handleSideQuestionResult(JSON.stringify({ success: true, requestId: 'req-2', response: null }));
    expect(getSideQuestionState().turns[1].status).toBe('error');
    expect(getSideQuestionState().turns[1].code).toBe('side_question_no_answer');
  });

  it('ignores results for unknown or already settled requests', () => {
    startSideQuestionTurn('q1', 'req-1');
    resolveSideQuestion('req-1', { success: true, response: 'first' });
    resolveSideQuestion('req-1', { success: false, error: 'late' });
    expect(getSideQuestionState().turns[0]).toMatchObject({ status: 'done', answer: 'first' });
    resolveSideQuestion('missing', { success: true, response: 'nope' });
    expect(getSideQuestionState().turns).toHaveLength(1);
  });

  it('disables inherited effort for a side question on a model without effort support', () => {
    setSessionClaudeModelMapping({ modelCapabilities: 'auto/glm=-effort' });
    try {
      expect(submitSideQuestion('what is foo?', 'auto/glm')).toBe(true);
      const first = (window.sendToJava as any).mock.calls[0][0] as string;
      const payload = JSON.parse(first.substring('ask_side_question:'.length));
      expect(payload.reasoningEffort).toBe('disabled');
    } finally {
      setSessionClaudeModelMapping(null);
    }
  });

  it('sends side questions with side-only history and never uses the main send event', () => {
    expect(submitSideQuestion('what is foo?', 'claude-opus-5')).toBe(true);
    const first = (window.sendToJava as any).mock.calls[0][0] as string;
    expect(first.startsWith('ask_side_question:')).toBe(true);
    const firstPayload = JSON.parse(first.substring('ask_side_question:'.length));
    expect(firstPayload).toMatchObject({ question: 'what is foo?', history: [], model: 'claude-opus-5' });
    expect(typeof firstPayload.requestId).toBe('string');
    expect(firstPayload.requestId.length).toBeGreaterThan(0);

    handleSideQuestionResult(JSON.stringify({ success: true, requestId: firstPayload.requestId, response: 'Foo is bar.' }));
    window.sendToJava = vi.fn();
    expect(submitSideQuestion('and baz?', 'claude-opus-5')).toBe(true);

    const followUp = (window.sendToJava as any).mock.calls[0][0] as string;
    const payload = JSON.parse(followUp.substring('ask_side_question:'.length));
    expect(payload).toMatchObject({
      sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p1', question: 'and baz?',
    });
    expect(payload.history).toEqual([{ question: 'what is foo?', response: 'Foo is bar.' }]);
    expect(payload.requestId).not.toBe(firstPayload.requestId);
    expect(payload.model).toBe('claude-opus-5');
    expect(submitSideQuestion('   ')).toBe(false);
  });

  it('opens the panel without asking and restores the session thread', () => {
    expect(openSideQuestion()).toBe(true);
    expect(getSideQuestionState()).toEqual({ open: true, turns: [], focusRequested: true });
    expect(window.sendToJava).not.toHaveBeenCalled();
    consumeSideQuestionFocus();
    expect(getSideQuestionState().focusRequested).toBe(false);

    startSideQuestionTurn('q1', 'r1');
    resolveSideQuestion('r1', { success: true, response: 'a1' });
    closeSideQuestion();
    expect(openSideQuestion()).toBe(true);
    expect(getSideQuestionState()).toMatchObject({
      open: true,
      turns: [{ question: 'q1', answer: 'a1', status: 'done' }],
      focusRequested: true,
    });
    expect(window.sendToJava).not.toHaveBeenCalled();

    bindSideQuestionSession(null);
    expect(openSideQuestion()).toBe(false);
  });

  it('keeps answers for the first ID of this transcript, never for a later ID', () => {
    advanceTranscriptIdentity();
    const scope = { supplierId: 'a', runtimeSessionEpoch: 'epoch' };
    bindSideQuestionSession({ ...scope, sessionId: null });
    startSideQuestionTurn('First', 'r');
    resolveSideQuestion('r', { success: true, response: 'Private' });
    noteTranscriptSessionId('assigned');
    bindSideQuestionSession({ ...scope, sessionId: 'assigned' });
    expect(getSideQuestionHistory()).toHaveLength(1);
    bindSideQuestionSession({ ...scope, sessionId: 'different' });
    expect(getSideQuestionHistory()).toEqual([]);
    bindSideQuestionSession({ ...scope, sessionId: 'assigned' });
    expect(getSideQuestionHistory()).toEqual([{ question: 'First', response: 'Private' }]);
    advanceTranscriptIdentity();
    expect(submitSideQuestion('no fresh binding')).toBe(false);
  });

  it('carries the anonymous thread to the first assigned session ID after a binding reset', () => {
    advanceTranscriptIdentity();
    const scope = { supplierId: 'p1', runtimeSessionEpoch: 'epoch-new' };
    bindSideQuestionSession({ ...scope, sessionId: null });
    startSideQuestionTurn('Before ID', 'r1');
    resolveSideQuestion('r1', { success: true, response: 'kept' });
    closeSideQuestion();
    bindSideQuestionSession(null);
    expect(getSideQuestionState()).toEqual({ open: false, turns: [], focusRequested: false });
    noteTranscriptSessionId('assigned-1');
    bindSideQuestionSession({ ...scope, sessionId: 'assigned-1' });
    expect(getSideQuestionState()).toEqual({
      open: false,
      focusRequested: false,
      turns: [expect.objectContaining({ question: 'Before ID', answer: 'kept', status: 'done' })],
    });
    expect(getSideQuestionHistory()).toEqual([{ question: 'Before ID', response: 'kept' }]);
  });

  it('keeps a pending side question running when the first session ID is assigned', () => {
    advanceTranscriptIdentity();
    const scope = { supplierId: 'p1', runtimeSessionEpoch: 'epoch-new' };
    bindSideQuestionSession({ ...scope, sessionId: null });
    window.sendToJava = vi.fn();
    expect(submitSideQuestion('While anonymous?')).toBe(true);
    const payload = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));

    noteTranscriptSessionId('assigned-live');
    bindSideQuestionSession({ ...scope, sessionId: 'assigned-live' });
    expect(window.sendToJava).toHaveBeenCalledTimes(1);
    expect(getSideQuestionState().open).toBe(true);
    resolveSideQuestion(payload.requestId, { success: true, response: 'Answer' });
    expect(getSideQuestionState().turns).toMatchObject([
      { question: 'While anonymous?', status: 'done', answer: 'Answer' },
    ]);
    expect(getSideQuestionHistory()).toEqual([{ question: 'While anonymous?', response: 'Answer' }]);
  });

  it('closes the panel and settles pending work on a same-ID epoch change while keeping completed history', () => {
    startSideQuestionTurn('Private', 'req-1');
    resolveSideQuestion('req-1', { success: true, response: 'answer' });
    startSideQuestionTurn('Follow up', 'req-2');
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-B', supplierId: 'p1' });
    expect(window.sendToJava).toHaveBeenCalledWith('cancel_side_question:{"requestId":"req-2"}');
    expect(getSideQuestionState().open).toBe(false);
    expect(getSideQuestionState().turns).toMatchObject([
      { question: 'Private', status: 'done', answer: 'answer' },
      { question: 'Follow up', status: 'error', code: 'side_question_cancelled' },
    ]);
    expect(getSideQuestionHistory()).toEqual([{ question: 'Private', response: 'answer' }]);
    // A late reply for the cancelled request is ignored.
    resolveSideQuestion('req-2', { success: true, response: 'late' });
    expect(getSideQuestionState().turns[1].status).toBe('error');

    window.sendToJava = vi.fn();
    expect(submitSideQuestion('Again?')).toBe(true);
    const sent = (window.sendToJava as any).mock.calls[0][0] as string;
    const payload = JSON.parse(sent.substring('ask_side_question:'.length));
    expect(payload).toMatchObject({
      runtimeSessionEpoch: 'epoch-B', question: 'Again?', history: [{ question: 'Private', response: 'answer' }],
    });
    expect(getSideQuestionState().turns.map((turn) => turn.question)).toEqual(['Private', 'Follow up', 'Again?']);
    resolveSideQuestion(payload.requestId, { success: true, response: 'ok' });
    bindSideQuestionSession(null);
    expect(getSideQuestionState()).toEqual({ open: false, turns: [], focusRequested: false });
    expect(submitSideQuestion('no session')).toBe(false);
    expect(window.sendToJava).toHaveBeenCalledTimes(1);
  });

  it('restores the thread when the supplier snapshot is re-read for the same session', () => {
    startSideQuestionTurn('q1', 'r1');
    resolveSideQuestion('r1', { success: true, response: 'a1' });
    bindSideQuestionSession(null);
    expect(getSideQuestionState()).toEqual({ open: false, turns: [], focusRequested: false });
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A2', supplierId: 'p2' });
    expect(getSideQuestionState()).toEqual({
      open: false,
      focusRequested: false,
      turns: [expect.objectContaining({ question: 'q1', answer: 'a1', status: 'done' })],
    });
  });

  it('keeps side threads isolated per session and restores them on return', () => {
    startSideQuestionTurn('A question', 'a-1');
    resolveSideQuestion('a-1', { success: true, response: 'A answer' });
    closeSideQuestion();
    window.sendToJava = vi.fn();

    bindSideQuestionSession({ sessionId: 'B', runtimeSessionEpoch: 'epoch-B', supplierId: 'p1' });
    expect(getSideQuestionState()).toEqual({ open: false, turns: [], focusRequested: false });
    expect(submitSideQuestion('B question')).toBe(true);
    const bPayload = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));
    expect(bPayload).toMatchObject({ sessionId: 'B', history: [] });
    resolveSideQuestion(bPayload.requestId, { success: true, response: 'B answer' });

    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p1' });
    expect(getSideQuestionState().open).toBe(false);
    expect(getSideQuestionState().turns).toMatchObject([{ question: 'A question', answer: 'A answer', status: 'done' }]);
    expect(getSideQuestionHistory()).toEqual([{ question: 'A question', response: 'A answer' }]);

    window.sendToJava = vi.fn();
    expect(submitSideQuestion('A follow-up')).toBe(true);
    const aPayload = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));
    expect(aPayload).toMatchObject({
      sessionId: 'A', history: [{ question: 'A question', response: 'A answer' }],
    });
    expect(getSideQuestionState().turns.map((turn) => turn.question)).toEqual(['A question', 'A follow-up']);

    bindSideQuestionSession({ sessionId: 'B', runtimeSessionEpoch: 'epoch-B', supplierId: 'p1' });
    expect(window.sendToJava).toHaveBeenCalledWith('cancel_side_question:' + JSON.stringify({ requestId: aPayload.requestId }));
    expect(getSideQuestionState().turns).toMatchObject([{ question: 'B question', answer: 'B answer', status: 'done' }]);
  });

  it('records an error turn when the bridge refuses the request', () => {
    window.sendToJava = vi.fn(() => { throw new Error('no bridge'); });
    expect(submitSideQuestion('hello')).toBe(false);
    expect(getSideQuestionState().turns[0]).toMatchObject({ status: 'error' });
  });

  it('keeps the thread when the panel closes and restores it on the next /btw', () => {
    startSideQuestionTurn('q1', 'req-1');
    resolveSideQuestion('req-1', { success: true, response: 'a1' });
    closeSideQuestion();
    expect(getSideQuestionState()).toEqual({
      open: false,
      focusRequested: false,
      turns: [expect.objectContaining({ question: 'q1', status: 'done', answer: 'a1' })],
    });
    expect(getSideQuestionHistory()).toEqual([{ question: 'q1', response: 'a1' }]);
    expect(createSideQuestionRequestId()).toBeTruthy();

    window.sendToJava = vi.fn();
    expect(submitSideQuestion('q2')).toBe(true);
    const sent = (window.sendToJava as any).mock.calls[0][0] as string;
    const payload = JSON.parse(sent.substring('ask_side_question:'.length));
    expect(payload).toMatchObject({ question: 'q2', history: [{ question: 'q1', response: 'a1' }] });
    expect(getSideQuestionState().open).toBe(true);
    expect(getSideQuestionState().turns.map((turn) => turn.question)).toEqual(['q1', 'q2']);
  });

  it('keeps a pending turn running when the panel closes and resolves it into the restored thread', () => {
    startSideQuestionTurn('q1', 'req-1');
    resolveSideQuestion('req-1', { success: true, response: 'a1' });
    startSideQuestionTurn('q2', 'req-2');
    closeSideQuestion();
    expect(window.sendToJava).not.toHaveBeenCalled();
    expect(getSideQuestionState().open).toBe(false);
    expect(getSideQuestionState().turns[1]).toMatchObject({ question: 'q2', status: 'pending' });

    resolveSideQuestion('req-2', { success: true, response: 'late answer' });
    expect(getSideQuestionState().turns[1]).toMatchObject({ status: 'done', answer: 'late answer' });
    expect(getSideQuestionHistory()).toEqual([
      { question: 'q1', response: 'a1' },
      { question: 'q2', response: 'late answer' },
    ]);
    expect(openSideQuestion()).toBe(true);
    expect(getSideQuestionState()).toMatchObject({ open: true, focusRequested: true });
  });

  it('supersedes a pending side question when a new one is asked', () => {
    startSideQuestionTurn('q1', 'r1');
    startSideQuestionTurn('q2', 'r2');
    expect(window.sendToJava).toHaveBeenCalledWith('cancel_side_question:{"requestId":"r1"}');
    expect(getSideQuestionState().turns).toMatchObject([
      { question: 'q1', status: 'error', code: 'side_question_superseded' },
      { question: 'q2', status: 'pending' },
    ]);
    resolveSideQuestion('r1', { success: true, response: 'late' });
    expect(getSideQuestionState().turns[0]).toMatchObject({ status: 'error', code: 'side_question_superseded' });
    resolveSideQuestion('r2', { success: true, response: 'a2' });
    expect(getSideQuestionHistory()).toEqual([{ question: 'q2', response: 'a2' }]);
  });

  it('clears the active session history from the panel without closing it', () => {
    startSideQuestionTurn('q1', 'req-1');
    resolveSideQuestion('req-1', { success: true, response: 'a1' });
    startSideQuestionTurn('q2', 'req-2');
    clearSideQuestionHistory();
    expect(window.sendToJava).toHaveBeenCalledWith('cancel_side_question:{"requestId":"req-2"}');
    expect(getSideQuestionState()).toEqual({ open: true, turns: [], focusRequested: true });
    expect(getSideQuestionHistory()).toEqual([]);
    resolveSideQuestion('req-2', { success: true, response: 'late' });
    expect(getSideQuestionState().turns).toEqual([]);

    window.sendToJava = vi.fn();
    expect(submitSideQuestion('fresh?')).toBe(true);
    const payload = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));
    expect(payload.history).toEqual([]);
    expect(getSideQuestionState().turns.map((turn) => turn.question)).toEqual(['fresh?']);
  });

  it('clears only the active session thread', () => {
    startSideQuestionTurn('A question', 'a-1');
    resolveSideQuestion('a-1', { success: true, response: 'A answer' });
    bindSideQuestionSession({ sessionId: 'B', runtimeSessionEpoch: 'epoch-B', supplierId: 'p1' });
    startSideQuestionTurn('B question', 'b-1');
    resolveSideQuestion('b-1', { success: true, response: 'B answer' });
    clearSideQuestionHistory();
    expect(getSideQuestionState().turns).toEqual([]);
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p1' });
    expect(getSideQuestionHistory()).toEqual([{ question: 'A question', response: 'A answer' }]);
  });
});

describe('side question persistence', () => {
  beforeEach(() => {
    localStorage.clear();
    resetSideQuestionState();
  });

  it('restores a named session thread after a webview reload', () => {
    bindSideQuestionSession({ sessionId: 'S1', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
    startSideQuestionTurn('Persisted?', 'r1');
    resolveSideQuestion('r1', { success: true, response: 'Saved answer' });
    // An unfinished question is not persisted.
    startSideQuestionTurn('Unfinished?', 'r2');

    // Simulate a full webview reload that keeps localStorage but drops memory.
    resetSideQuestionState({ keepStorage: true });
    bindSideQuestionSession({ sessionId: 'S1', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
    expect(getSideQuestionState().turns).toMatchObject([
      { question: 'Persisted?', answer: 'Saved answer', status: 'done' },
    ]);
    expect(getSideQuestionHistory()).toEqual([{ question: 'Persisted?', response: 'Saved answer' }]);
  });

  it('does not restore a cleared session thread and ignores anonymous threads', () => {
    bindSideQuestionSession({ sessionId: 'S1', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
    startSideQuestionTurn('To clear?', 'r1');
    resolveSideQuestion('r1', { success: true, response: 'answer' });
    clearSideQuestionHistory();

    resetSideQuestionState({ keepStorage: true });
    bindSideQuestionSession({ sessionId: 'S1', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
    expect(getSideQuestionState().turns).toEqual([]);
  });
});
