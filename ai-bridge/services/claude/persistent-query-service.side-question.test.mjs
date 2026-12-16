// Isolate credentials before the runtime caches the user's home directory.
import './testing/cli-login-home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  __testing,
  askSideQuestionPersistent,
} from './persistent-query-service.js';

function createIdleNext() {
  let closeReject;
  const idle = new Promise((_, reject) => { closeReject = reject; });
  return {
    next: () => idle,
    onClose: () => closeReject(new Error('runtime closed')),
  };
}

function createSideQuestionQueryFactory(answer = { response: '42', synthetic: false }) {
  const runtimes = [];
  return {
    runtimes,
    queryFn({ prompt, options }) {
      const idle = createIdleNext();
      const runtime = {
        prompt,
        options,
        closed: false,
        sideQuestions: [],
        setPermissionMode: async () => {},
        setModel: async () => {},
        setMaxThinkingTokens: async () => {},
        askSideQuestion: async (question, askOptions) => {
          runtime.sideQuestions.push({ question, options: askOptions });
          if (typeof answer === 'function') return answer(question, askOptions);
          return answer;
        },
        close() {
          this.closed = true;
          idle.onClose();
        },
        next: idle.next,
      };
      runtimes.push(runtime);
      return runtime;
    },
  };
}

test.beforeEach(async () => {
  await __testing.resetState();
});

test('askSideQuestionPersistent reuses the session runtime and forwards history', async () => {
  const factory = createSideQuestionQueryFactory({ response: 'Side answer', synthetic: false });
  __testing.setQueryFn(factory.queryFn);
  const requestContext = await __testing.buildRequestContext({
    sessionId: 'sess-btw-1',
    model: 'claude-sonnet-4-6',
    cwd: process.cwd(),
  });
  await __testing.acquireRuntime(requestContext);

  const result = await askSideQuestionPersistent({
    sessionId: 'sess-btw-1',
    model: 'claude-sonnet-4-6',
    cwd: process.cwd(),
    question: 'What does foo mean?',
    history: [
      { question: ' Earlier question ', response: 'Earlier answer' },
      null,
      { question: '', response: 'ignored' },
      { question: 'missing answer', response: 123 },
    ],
  });

  assert.equal(factory.runtimes.length, 1, 'should reuse the existing runtime');
  assert.deepEqual(factory.runtimes[0].sideQuestions, [{
    question: 'What does foo mean?',
    options: { history: [{ question: 'Earlier question', response: 'Earlier answer' }] },
  }]);
  assert.deepEqual(result, { response: 'Side answer', synthetic: false });
});

test('askSideQuestionPersistent creates a runtime when none exists', async () => {
  const factory = createSideQuestionQueryFactory({ response: 'Fresh answer', synthetic: true });
  __testing.setQueryFn(factory.queryFn);

  const result = await askSideQuestionPersistent({
    model: 'claude-sonnet-4-6',
    cwd: process.cwd(),
    question: 'Quick question',
  });

  assert.equal(factory.runtimes.length, 1);
  assert.deepEqual(factory.runtimes[0].sideQuestions, [{ question: 'Quick question', options: undefined }]);
  assert.deepEqual(result, { response: 'Fresh answer', synthetic: true });
});

test('askSideQuestionPersistent rejects an empty question before touching the runtime', async () => {
  const factory = createSideQuestionQueryFactory();
  __testing.setQueryFn(factory.queryFn);

  await assert.rejects(
    () => askSideQuestionPersistent({ question: '   ', cwd: process.cwd() }),
    /non-empty question/,
  );
  assert.equal(factory.runtimes.length, 0);
});

test('askSideQuestionPersistent reports unsupported SDK with a stable code', async () => {
  const factory = {
    queryFn({ prompt, options }) {
      const idle = createIdleNext();
      return {
        prompt,
        options,
        closed: false,
        setPermissionMode: async () => {},
        setModel: async () => {},
        setMaxThinkingTokens: async () => {},
        close() { this.closed = true; idle.onClose(); },
        next: idle.next,
      };
    },
  };
  __testing.setQueryFn(factory.queryFn);

  await assert.rejects(
    () => askSideQuestionPersistent({ question: 'Hello', cwd: process.cwd() }),
    (error) => error.code === 'side_question_unsupported' && /not supported/.test(error.message),
  );
});
