import { setSessionClaudeModelMapping } from './claudeModelMapping';
import { advanceTranscriptIdentity, noteTranscriptSessionId } from './sessionTransitionState';
import {
  bindSideQuestionSession,
  clearSideQuestionHistory,
  closeSideQuestion,
  consumeSideQuestionFocus,
  createSideQuestionRequestId,
  deleteSideQuestionThreads,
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
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A2', supplierId: 'p1' });
    expect(getSideQuestionState()).toEqual({
      open: false,
      focusRequested: false,
      turns: [expect.objectContaining({ question: 'q1', answer: 'a1', status: 'done' })],
    });
  });

  it('keeps side threads scoped to the active supplier in the same session', () => {
    window.sendToJava = vi.fn();
    expect(submitSideQuestion('Secret for p1?')).toBe(true);
    const first = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));
    resolveSideQuestion(first.requestId, { success: true, response: 'p1 secret answer' });
    closeSideQuestion();

    window.sendToJava = vi.fn();
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-B', supplierId: 'p2' });
    expect(getSideQuestionState().turns).toEqual([]);
    expect(getSideQuestionHistory()).toEqual([]);
    expect(submitSideQuestion('Unrelated for p2?')).toBe(true);
    const second = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));
    expect(second).toMatchObject({ supplierId: 'p2', question: 'Unrelated for p2?', history: [] });
    resolveSideQuestion(second.requestId, { success: true, response: 'p2 answer' });

    // Returning to the original supplier restores only its own thread.
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p1' });
    expect(getSideQuestionHistory()).toEqual([{ question: 'Secret for p1?', response: 'p1 secret answer' }]);
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-B', supplierId: 'p2' });
    expect(getSideQuestionHistory()).toEqual([{ question: 'Unrelated for p2?', response: 'p2 answer' }]);
  });

  it('does not forward a supplier thread to another supplier after a reload', () => {
    window.sendToJava = vi.fn();
    expect(submitSideQuestion('Private to p1?')).toBe(true);
    const first = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));
    resolveSideQuestion(first.requestId, { success: true, response: 'Private p1 answer' });
    closeSideQuestion();

    resetSideQuestionState({ keepStorage: true });
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-B', supplierId: 'p2' });
    expect(getSideQuestionState().turns).toEqual([]);
    window.sendToJava = vi.fn();
    expect(submitSideQuestion('For p2?')).toBe(true);
    const second = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));
    expect(second).toMatchObject({ supplierId: 'p2', question: 'For p2?', history: [] });
    expect(getSideQuestionState().turns.map((turn) => turn.question)).toEqual(['For p2?']);
  });

  it.each([
    ['supplier', { supplierId: 'p2', runtimeSessionEpoch: 'epoch-new' }],
    ['runtime epoch', { supplierId: 'p1', runtimeSessionEpoch: 'epoch-other' }],
  ])('cancels an anonymous pending question when the first ID changes the %s', (_label, scope) => {
    advanceTranscriptIdentity();
    bindSideQuestionSession({ sessionId: null, runtimeSessionEpoch: 'epoch-new', supplierId: 'p1' });
    window.sendToJava = vi.fn();
    expect(submitSideQuestion('While anonymous?')).toBe(true);
    const payload = JSON.parse(((window.sendToJava as any).mock.calls[0][0] as string).substring('ask_side_question:'.length));
    window.sendToJava = vi.fn();

    noteTranscriptSessionId('assigned-changed');
    bindSideQuestionSession({ sessionId: 'assigned-changed', ...scope });
    expect(window.sendToJava).toHaveBeenCalledWith(
      'cancel_side_question:' + JSON.stringify({ requestId: payload.requestId }),
    );
    expect(getSideQuestionState().open).toBe(false);
    expect(getSideQuestionState().turns).toEqual([]);
    // A late reply for the cancelled request is ignored.
    resolveSideQuestion(payload.requestId, { success: true, response: 'late answer' });
    expect(getSideQuestionState().turns).toEqual([]);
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

  it('clears every supplier scope of the active session', () => {
    startSideQuestionTurn('P1 question', 'p1-q');
    resolveSideQuestion('p1-q', { success: true, response: 'P1 answer' });
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p2' });
    startSideQuestionTurn('P2 question', 'p2-q');
    resolveSideQuestion('p2-q', { success: true, response: 'P2 answer' });

    clearSideQuestionHistory();
    expect(getSideQuestionState().turns).toEqual([]);
    expect(localStorage.getItem('ccgui:side-question:v1:A')).toBeNull();

    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p1' });
    expect(getSideQuestionHistory()).toEqual([]);
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-A', supplierId: 'p2' });
    expect(getSideQuestionHistory()).toEqual([]);
  });

  it('bounds the side-only history sent with the next question', () => {
    startSideQuestionTurn('Huge?', 'huge-1');
    resolveSideQuestion('huge-1', { success: true, response: 'z'.repeat(500_000) });
    window.sendToJava = vi.fn();
    expect(submitSideQuestion('Follow-up?')).toBe(true);

    const sent = (window.sendToJava as any).mock.calls[0][0] as string;
    const payload = JSON.parse(sent.substring('ask_side_question:'.length));
    expect(payload.question).toBe('Follow-up?');
    expect(payload.history).toHaveLength(1);
    expect(payload.history[0].question).toBe('Huge?');
    expect(payload.history[0].response.length).toBeGreaterThan(0);
    expect(payload.history[0].response.length).toBeLessThanOrEqual(128 * 1024);
    // The in-memory answer stays intact for display.
    expect(getSideQuestionState().turns[0].answer).toHaveLength(500_000);
  });

  it('cancels and drops anonymous threads from an earlier transcript identity', () => {
    advanceTranscriptIdentity();
    bindSideQuestionSession({ sessionId: null, runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
    window.sendToJava = vi.fn();
    startSideQuestionTurn('Old transcript?', 'old-req');
    expect(getSideQuestionState().open).toBe(true);

    window.sendToJava = vi.fn();
    advanceTranscriptIdentity();
    bindSideQuestionSession({ sessionId: null, runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
    expect(window.sendToJava).toHaveBeenCalledWith('cancel_side_question:{"requestId":"old-req"}');
    expect(getSideQuestionState()).toEqual({ open: false, turns: [], focusRequested: false });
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

  it('deletes only the confirmed sessions from memory, storage and the index', () => {
    const bind = (sessionId: string) => bindSideQuestionSession({
      sessionId, runtimeSessionEpoch: 'epoch-1', supplierId: 'p1',
    });
    const seed = (sessionId: string, question: string, answer: string) => {
      bind(sessionId);
      startSideQuestionTurn(question, `${sessionId}-r`);
      resolveSideQuestion(`${sessionId}-r`, { success: true, response: answer });
    };
    seed('A', 'A question', 'A secret');
    seed('B', 'B question', 'B secret');
    seed('C', 'C question', 'C secret');
    expect(JSON.parse(localStorage.getItem('ccgui:side-question:v1:index') ?? '[]')).toEqual(['A', 'B', 'C']);

    // B is active; deleting A and C must leave B's live thread untouched.
    bind('B');
    deleteSideQuestionThreads(['A', 'C']);
    expect(getSideQuestionHistory()).toEqual([{ question: 'B question', response: 'B secret' }]);
    expect(localStorage.getItem('ccgui:side-question:v1:A')).toBeNull();
    expect(localStorage.getItem('ccgui:side-question:v1:C')).toBeNull();
    expect(JSON.parse(localStorage.getItem('ccgui:side-question:v1:index') ?? '[]')).toEqual(['B']);

    resetSideQuestionState({ keepStorage: true });
    bind('A');
    expect(getSideQuestionState().turns).toEqual([]);
    bind('C');
    expect(getSideQuestionState().turns).toEqual([]);
    bind('B');
    expect(getSideQuestionHistory()).toEqual([{ question: 'B question', response: 'B secret' }]);
  });

  it('trims one oversized thread instead of evicting other saved sessions', () => {
    const bind = (sessionId: string) => bindSideQuestionSession({
      sessionId, runtimeSessionEpoch: 'epoch-1', supplierId: 'p1',
    });
    bind('A');
    startSideQuestionTurn('A question', 'a1');
    resolveSideQuestion('a1', { success: true, response: 'A answer' });
    bind('B');
    startSideQuestionTurn('B question', 'b1');
    resolveSideQuestion('b1', { success: true, response: 'B answer' });

    bind('C');
    startSideQuestionTurn('C question', 'c1');
    resolveSideQuestion('c1', { success: true, response: 'x'.repeat(500_000) });

    expect(JSON.parse(localStorage.getItem('ccgui:side-question:v1:index') ?? '[]')).toEqual(['A', 'B', 'C']);
    expect(localStorage.getItem('ccgui:side-question:v1:A')).not.toBeNull();
    expect(localStorage.getItem('ccgui:side-question:v1:B')).not.toBeNull();
    const storedC = localStorage.getItem('ccgui:side-question:v1:C') ?? '';
    expect(storedC.length).toBeGreaterThan(0);
    expect(storedC.length).toBeLessThan(500_000);
    // The in-memory answer is untouched by storage trimming.
    expect(getSideQuestionState().turns[0].answer).toBe('x'.repeat(500_000));

    resetSideQuestionState({ keepStorage: true });
    bind('A');
    expect(getSideQuestionHistory()).toEqual([{ question: 'A question', response: 'A answer' }]);
    bind('B');
    expect(getSideQuestionHistory()).toEqual([{ question: 'B question', response: 'B answer' }]);
    bind('C');
    expect(getSideQuestionState().turns[0].question).toBe('C question');
    expect(getSideQuestionState().turns[0].status).toBe('done');
  });

  it('falls back to memory without evicting when a trimmed payload is rejected', () => {
    const bind = (sessionId: string) => bindSideQuestionSession({
      sessionId, runtimeSessionEpoch: 'epoch-1', supplierId: 'p1',
    });
    bind('A');
    startSideQuestionTurn('A question', 'a1');
    resolveSideQuestion('a1', { success: true, response: 'A answer' });
    bind('B');
    startSideQuestionTurn('B question', 'b1');
    resolveSideQuestion('b1', { success: true, response: 'B answer' });
    const rawA = localStorage.getItem('ccgui:side-question:v1:A');
    const rawB = localStorage.getItem('ccgui:side-question:v1:B');

    const originalSetItem = localStorage.setItem.bind(localStorage);
    const removeSpy = vi.spyOn(localStorage, 'removeItem');
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === 'ccgui:side-question:v1:C') {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      originalSetItem(key, value);
    });
    try {
      bind('C');
      startSideQuestionTurn('C question', 'c1');
      resolveSideQuestion('c1', { success: true, response: 'y'.repeat(500_000) });

      expect(localStorage.getItem('ccgui:side-question:v1:A')).toBe(rawA);
      expect(localStorage.getItem('ccgui:side-question:v1:B')).toBe(rawB);
      expect(localStorage.getItem('ccgui:side-question:v1:C')).toBeNull();
      expect(JSON.parse(localStorage.getItem('ccgui:side-question:v1:index') ?? '[]')).toEqual(['A', 'B']);
      // A trimmed payload never evicts other sessions when quota still rejects it.
      expect(removeSpy).not.toHaveBeenCalled();
      // C stays available in memory even though it could not be persisted.
      expect(getSideQuestionState().turns[0]).toMatchObject({ question: 'C question', status: 'done' });
      expect(getSideQuestionState().turns[0].answer).toBe('y'.repeat(500_000));
    } finally {
      spy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it('evicts the oldest saved session only when quota requires it', () => {
    const bind = (sessionId: string) => bindSideQuestionSession({
      sessionId, runtimeSessionEpoch: 'epoch-1', supplierId: 'p1',
    });
    bind('A');
    startSideQuestionTurn('A question', 'a1');
    resolveSideQuestion('a1', { success: true, response: 'A answer' });
    bind('B');
    startSideQuestionTurn('B question', 'b1');
    resolveSideQuestion('b1', { success: true, response: 'B answer' });

    const originalSetItem = localStorage.setItem.bind(localStorage);
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      // Only fits once the oldest saved session has been evicted.
      if (key === 'ccgui:side-question:v1:C' && localStorage.getItem('ccgui:side-question:v1:A') !== null) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      originalSetItem(key, value);
    });
    try {
      bind('C');
      startSideQuestionTurn('C question', 'c1');
      resolveSideQuestion('c1', { success: true, response: 'C answer' });

      expect(localStorage.getItem('ccgui:side-question:v1:A')).toBeNull();
      expect(localStorage.getItem('ccgui:side-question:v1:B')).not.toBeNull();
      expect(localStorage.getItem('ccgui:side-question:v1:C')).not.toBeNull();
      expect(JSON.parse(localStorage.getItem('ccgui:side-question:v1:index') ?? '[]')).toEqual(['B', 'C']);
    } finally {
      spy.mockRestore();
    }
  });

  it('restores evicted sessions when the payload still cannot fit', () => {
    const bind = (sessionId: string) => bindSideQuestionSession({
      sessionId, runtimeSessionEpoch: 'epoch-1', supplierId: 'p1',
    });
    bind('A');
    startSideQuestionTurn('A question', 'a1');
    resolveSideQuestion('a1', { success: true, response: 'A answer' });
    bind('B');
    startSideQuestionTurn('B question', 'b1');
    resolveSideQuestion('b1', { success: true, response: 'B answer' });
    const rawA = localStorage.getItem('ccgui:side-question:v1:A');
    const rawB = localStorage.getItem('ccgui:side-question:v1:B');

    const originalSetItem = localStorage.setItem.bind(localStorage);
    const removeSpy = vi.spyOn(localStorage, 'removeItem');
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === 'ccgui:side-question:v1:C') {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      originalSetItem(key, value);
    });
    try {
      bind('C');
      startSideQuestionTurn('C question', 'c1');
      resolveSideQuestion('c1', { success: true, response: 'C answer' });

      expect(removeSpy).toHaveBeenCalled();
      expect(localStorage.getItem('ccgui:side-question:v1:A')).toBe(rawA);
      expect(localStorage.getItem('ccgui:side-question:v1:B')).toBe(rawB);
      expect(localStorage.getItem('ccgui:side-question:v1:C')).toBeNull();
      expect(JSON.parse(localStorage.getItem('ccgui:side-question:v1:index') ?? '[]')).toEqual(['A', 'B']);
      expect(getSideQuestionState().turns[0]).toMatchObject({
        question: 'C question', status: 'done', answer: 'C answer',
      });
    } finally {
      spy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it('trims only the supplier being saved when another supplier has a large thread', () => {
    bindSideQuestionSession({ sessionId: 'S', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
    startSideQuestionTurn('P1 question', 'p1-1');
    resolveSideQuestion('p1-1', { success: true, response: 'a'.repeat(100_000) });
    const afterP1 = JSON.parse(localStorage.getItem('ccgui:side-question:v1:S') ?? '{}');
    expect(afterP1.p1.turns[0].answer).toHaveLength(100_000);

    bindSideQuestionSession({ sessionId: 'S', runtimeSessionEpoch: 'epoch-1', supplierId: 'p2' });
    startSideQuestionTurn('P2 question', 'p2-1');
    resolveSideQuestion('p2-1', { success: true, response: 'b'.repeat(50_000) });

    const stored = JSON.parse(localStorage.getItem('ccgui:side-question:v1:S') ?? '{}');
    // P1's persisted thread is untouched; only the scope being saved is trimmed.
    expect(stored.p1.turns[0].answer).toHaveLength(100_000);
    expect(stored.p2.turns[0].answer.length).toBeLessThan(50_000);
    expect(getSideQuestionState().turns[0].answer).toHaveLength(50_000);
  });

  it('adopts a legacy flat session record on read and migrates it on the next write', () => {
    const legacyTurn = { id: 'r1', requestId: 'r1', question: 'Legacy?', answer: 'Old answer', status: 'done' };
    localStorage.setItem('ccgui:side-question:v1:S1', JSON.stringify([legacyTurn]));
    localStorage.setItem('ccgui:side-question:v1:index', JSON.stringify(['S1']));

    bindSideQuestionSession({ sessionId: 'S1', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
    expect(getSideQuestionHistory()).toEqual([{ question: 'Legacy?', response: 'Old answer' }]);
    const stored = JSON.parse(localStorage.getItem('ccgui:side-question:v1:S1') ?? '{}');
    expect(stored['']).toBeUndefined();
    expect(stored.p1.turns[0]).toMatchObject({ question: 'Legacy?', answer: 'Old answer' });
  });

  it('does not rewrite persisted turns when only a pending question is added', () => {
    bindSideQuestionSession({ sessionId: 'S1', runtimeSessionEpoch: 'epoch-1', supplierId: 'p1' });
    startSideQuestionTurn('First?', 'r1');
    resolveSideQuestion('r1', { success: true, response: 'answer' });
    const raw = localStorage.getItem('ccgui:side-question:v1:S1');
    const spy = vi.spyOn(localStorage, 'setItem');
    try {
      startSideQuestionTurn('Second?', 'r2');
      expect(spy).not.toHaveBeenCalled();
      expect(localStorage.getItem('ccgui:side-question:v1:S1')).toBe(raw);
    } finally {
      spy.mockRestore();
    }
  });
});
