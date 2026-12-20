import { setSessionClaudeModelMapping } from './claudeModelMapping';
import { advanceTranscriptIdentity, noteTranscriptSessionId } from './sessionTransitionState';
import {
  closeSideQuestion,
  createSideQuestionRequestId,
  getSideQuestionHistory,
  getSideQuestionState,
  bindSideQuestionSession,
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
    advanceTranscriptIdentity();
    expect(submitSideQuestion('no fresh binding')).toBe(false);
  });

  it('cancels pending work and drops history on a same-ID epoch change', () => {
    startSideQuestionTurn('Private', 'req-1');
    resolveSideQuestion('req-1', { success: true, response: 'answer' });
    startSideQuestionTurn('Follow up', 'req-2');
    bindSideQuestionSession({ sessionId: 'A', runtimeSessionEpoch: 'epoch-B', supplierId: 'p1' });
    expect(window.sendToJava).toHaveBeenCalledWith('cancel_side_question:{"requestId":"req-2"}');
    expect(getSideQuestionState().open).toBe(false);
    expect(getSideQuestionHistory()).toEqual([]);
    bindSideQuestionSession(null);
    expect(submitSideQuestion('no session')).toBe(false);
    expect(window.sendToJava).toHaveBeenCalledTimes(1);
  });

  it('records an error turn when the bridge refuses the request', () => {
    window.sendToJava = vi.fn(() => { throw new Error('no bridge'); });
    expect(submitSideQuestion('hello')).toBe(false);
    expect(getSideQuestionState().turns[0]).toMatchObject({ status: 'error' });
  });

  it('closes and clears side-only state', () => {
    startSideQuestionTurn('q1', 'req-1');
    resolveSideQuestion('req-1', { success: true, response: 'a1' });
    closeSideQuestion();
    expect(getSideQuestionState()).toEqual({ open: false, turns: [] });
    expect(getSideQuestionHistory()).toEqual([]);
    expect(createSideQuestionRequestId()).toBeTruthy();
  });
});
