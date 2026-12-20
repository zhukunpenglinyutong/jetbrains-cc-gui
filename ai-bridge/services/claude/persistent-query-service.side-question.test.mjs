// Isolate credentials before the runtime caches the user's home directory.
import './testing/cli-login-home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  __testing,
  askSideQuestionPersistent,
} from './persistent-query-service.js';
import { testHomeDir } from './testing/cli-login-home.js';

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
        setModelCalls: [],
        setPermissionMode: async () => {},
        setModel: async (model) => { runtime.setModelCalls.push(model); runtime.currentModel = model; },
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
  const [ask] = factory.runtimes[0].sideQuestions;
  assert.equal(factory.runtimes[0].sideQuestions.length, 1);
  assert.equal(ask.question, 'What does foo mean?');
  assert.ok(ask.options.signal instanceof AbortSignal);
  assert.deepEqual(ask.options.history, [{ question: 'Earlier question', response: 'Earlier answer' }]);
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
  const [ask] = factory.runtimes[0].sideQuestions;
  assert.equal(ask.question, 'Quick question');
  assert.ok(ask.options.signal instanceof AbortSignal);
  assert.equal(ask.options.history, undefined);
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

function withSupplierConfig(providers, run) {
  const configPath = path.join(testHomeDir, '.codemoss', 'config.json');
  const original = fs.readFileSync(configPath, 'utf8');
  fs.writeFileSync(configPath, JSON.stringify({ claude: { current: '__cli_login__', providers } }), 'utf8');
  return Promise.resolve().then(run).finally(() => {
    fs.writeFileSync(configPath, original, 'utf8');
  });
}

const supplierProviders = {
  p1: { settingsConfig: { env: {
    ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'supplier-a-sonnet', ANTHROPIC_DEFAULT_OPUS_MODEL: 'supplier-a-opus',
  } } },
  p2: { settingsConfig: { env: {
    ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'supplier-b-sonnet', ANTHROPIC_DEFAULT_OPUS_MODEL: 'supplier-b-opus',
  } } },
};

test('askSideQuestionPersistent rebuilds an idle runtime when the supplier changes', async () => {
  await withSupplierConfig(supplierProviders, async () => {
    const factory = createSideQuestionQueryFactory({ response: 'B answer', synthetic: false });
    __testing.setQueryFn(factory.queryFn);
    const firstContext = await __testing.buildRequestContext({
      sessionId: 'sess-supplier-switch', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
      supplierId: 'p1', model: 'claude-sonnet-4-6', permissionMode: 'default',
    });
    await __testing.acquireRuntime(firstContext);

    const result = await askSideQuestionPersistent({
      sessionId: 'sess-supplier-switch', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
      supplierId: 'p2', model: 'claude-opus-4-6', question: 'Which supplier?',
    });

    assert.equal(result.response, 'B answer');
    assert.equal(factory.runtimes.length, 2, 'supplier change must not reuse the old runtime');
    assert.equal(factory.runtimes[0].closed, true);
    assert.deepEqual(factory.runtimes[0].sideQuestions, []);
    assert.equal(factory.runtimes[1].options.model, 'supplier-b-opus');
    assert.equal(factory.runtimes[1].options.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'supplier-b-opus');
    assert.deepEqual(factory.runtimes[1].sideQuestions.map(call => call.question), ['Which supplier?']);
  });
});

test('askSideQuestionPersistent rejects a deleted supplier instead of reusing the idle runtime', async () => {
  await withSupplierConfig(supplierProviders, async () => {
    const factory = createSideQuestionQueryFactory();
    __testing.setQueryFn(factory.queryFn);
    const context = await __testing.buildRequestContext({
      sessionId: 'sess-deleted-supplier', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
      supplierId: 'p1', model: 'claude-sonnet-4-6', permissionMode: 'default',
    });
    await __testing.acquireRuntime(context);

    await assert.rejects(
      () => askSideQuestionPersistent({
        sessionId: 'sess-deleted-supplier', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
        supplierId: 'deleted-supplier', model: 'claude-sonnet-4-6', question: 'Hello?',
      }),
      (error) => error.code === 'SESSION_SUPPLIER_UNAVAILABLE',
    );
    assert.equal(factory.runtimes.length, 1);
    assert.equal(factory.runtimes[0].closed, false);
    assert.deepEqual(factory.runtimes[0].sideQuestions, []);
  });
});

test('askSideQuestionPersistent reuses a same-supplier idle runtime and switches the model', async () => {
  await withSupplierConfig(supplierProviders, async () => {
    const factory = createSideQuestionQueryFactory({ response: 'Opus answer', synthetic: false });
    __testing.setQueryFn(factory.queryFn);
    const context = await __testing.buildRequestContext({
      sessionId: 'sess-model-switch', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
      supplierId: 'p1', model: 'claude-sonnet-4-6', permissionMode: 'default',
    });
    await __testing.acquireRuntime(context);

    await askSideQuestionPersistent({
      sessionId: 'sess-model-switch', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
      supplierId: 'p1', model: 'claude-opus-4-6', question: 'Which model?',
    });

    assert.equal(factory.runtimes.length, 1, 'same supplier and context window reuses the runtime');
    assert.deepEqual(factory.runtimes[0].setModelCalls, ['supplier-a-opus']);
    assert.equal(factory.runtimes[0].currentModel, 'supplier-a-opus');
  });
});

test('askSideQuestionPersistent rebuilds an idle runtime when the context window or project trust changes', async () => {
  await withSupplierConfig(supplierProviders, async () => {
    const factory = createSideQuestionQueryFactory({ response: 'ok', synthetic: false });
    __testing.setQueryFn(factory.queryFn);
    const context = await __testing.buildRequestContext({
      sessionId: 'sess-context-window', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
      supplierId: 'p1', model: 'claude-sonnet-4-6', permissionMode: 'default', projectTrusted: true,
    });
    await __testing.acquireRuntime(context);
    assert.deepEqual(factory.runtimes[0].options.settingSources, ['user', 'project', 'local']);

    await askSideQuestionPersistent({
      sessionId: 'sess-context-window', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
      supplierId: 'p1', model: 'claude-sonnet-4-6[1m]', permissionMode: 'default', projectTrusted: false,
      question: 'With 1M?',
    });

    assert.equal(factory.runtimes.length, 2, 'context window or trust change must rebuild');
    assert.equal(factory.runtimes[1].options.model, 'supplier-a-sonnet[1m]');
    assert.deepEqual(factory.runtimes[1].options.settingSources, ['user']);
  });
});

test('askSideQuestionPersistent fails safely when an active turn uses another supplier', async () => {
  await withSupplierConfig(supplierProviders, async () => {
    const factory = createSideQuestionQueryFactory();
    __testing.setQueryFn(factory.queryFn);
    const context = await __testing.buildRequestContext({
      sessionId: 'sess-active-binding', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
      supplierId: 'p1', model: 'claude-sonnet-4-6', permissionMode: 'default',
    });
    const runtime = await __testing.acquireRuntime(context);
    runtime.activeTurnCount = 1;
    __testing.setActiveTurnRuntime(runtime);
    try {
      await assert.rejects(
        () => askSideQuestionPersistent({
          sessionId: 'sess-active-binding', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
          supplierId: 'p2', model: 'claude-opus-4-6', question: 'Wrong supplier?',
        }),
        (error) => error.code === 'side_question_runtime_busy',
      );
      assert.equal(runtime.closed, false, 'the active turn runtime must not be replaced');
      assert.deepEqual(factory.runtimes[0].sideQuestions, []);
      assert.deepEqual(factory.runtimes[0].setModelCalls, [], 'the active turn binding must not be reconfigured');

      const result = await askSideQuestionPersistent({
        sessionId: 'sess-active-binding', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
        supplierId: 'p1', model: 'claude-sonnet-4-6', question: 'Same binding?',
      });
      assert.equal(result.response, '42');
      assert.equal(factory.runtimes.length, 1);
      assert.deepEqual(factory.runtimes[0].setModelCalls, []);
    } finally {
      runtime.activeTurnCount = 0;
      __testing.setActiveTurnRuntime(null);
    }
  });
});

test('askSideQuestionPersistent keeps the runtime alive during idle cleanup until the answer settles', async () => {
  let releaseAnswer;
  const pendingAnswer = new Promise((resolve) => { releaseAnswer = resolve; });
  const factory = {
    runtimes: [],
    queryFn({ prompt, options }) {
      const idle = createIdleNext();
      const runtime = {
        prompt,
        options,
        closed: false,
        setPermissionMode: async () => {},
        setModel: async () => {},
        setMaxThinkingTokens: async () => {},
        askSideQuestion: () => pendingAnswer,
        close() { this.closed = true; idle.onClose(); },
        next: idle.next,
      };
      factory.runtimes.push(runtime);
      return runtime;
    },
  };
  __testing.setQueryFn(factory.queryFn);
  const context = await __testing.buildRequestContext({
    sessionId: 'sess-idle-guard', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
    model: 'claude-sonnet-4-6', permissionMode: 'default',
  });
  const runtime = await __testing.acquireRuntime(context);

  const ask = askSideQuestionPersistent({
    sessionId: 'sess-idle-guard', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
    model: 'claude-sonnet-4-6', question: 'Still there?',
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runtime.pendingSideQuestions, 1);

  // Simulate the idle threshold passing while the SDK call is still pending.
  runtime.lastUsedAt = Date.now() - 61_000;
  await __testing.cleanupSessionRuntimes();
  assert.equal(runtime.closed, false, 'a pending side question must protect the runtime from idle cleanup');

  releaseAnswer({ response: 'Still here', synthetic: false });
  assert.deepEqual(await ask, { response: 'Still here', synthetic: false });
  assert.equal(runtime.pendingSideQuestions, undefined);
  assert.equal(runtime.closed, false);

  runtime.lastUsedAt = Date.now() - 61_000;
  await __testing.cleanupSessionRuntimes();
  assert.equal(runtime.closed, true, 'cleanup resumes after the side question completes');
});

test('askSideQuestionPersistent releases the idle protection when the SDK call fails', async () => {
  const factory = createSideQuestionQueryFactory(() => { throw new Error('side_question_failed'); });
  __testing.setQueryFn(factory.queryFn);
  const context = await __testing.buildRequestContext({
    sessionId: 'sess-idle-error', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
    model: 'claude-sonnet-4-6', permissionMode: 'default',
  });
  const runtime = await __testing.acquireRuntime(context);

  await assert.rejects(
    () => askSideQuestionPersistent({
      sessionId: 'sess-idle-error', runtimeSessionEpoch: 'e1', cwd: process.cwd(),
      model: 'claude-sonnet-4-6', question: 'Fail?',
    }),
    /side_question_failed/,
  );
  assert.equal(runtime.pendingSideQuestions, undefined);

  runtime.lastUsedAt = Date.now() - 61_000;
  await __testing.cleanupSessionRuntimes();
  assert.equal(runtime.closed, true);
});

test('a side question started together with a restored-session send shares one runtime', async () => {
  const { createScriptedQuery, RESULT_OK, settleReader } = await import('./testing/scripted-query.js');
  const { sendMessagePersistent } = await import('./persistent-query-service.js');
  const queries = [];
  __testing.setQueryFn((args) => {
    const query = createScriptedQuery(args, [[RESULT_OK], [RESULT_OK]]);
    query.askSideQuestion = async (question) => ({ response: `side:${question}`, synthetic: false });
    query.interrupt = async () => {};
    queries.push(query);
    return query;
  });
  const params = {
    sessionId: 'sess-restored-race', runtimeSessionEpoch: 'race-epoch', cwd: process.cwd(),
    model: 'claude-sonnet-4-6', permissionMode: 'default',
  };
  try {
    const [sendResult, sideResult] = await Promise.all([
      sendMessagePersistent({ ...params, message: 'hello' }),
      askSideQuestionPersistent({ ...params, question: 'Concurrent?' }),
    ]);
    assert.deepEqual(sendResult, { outcome: 'completed' });
    assert.deepEqual(sideResult, { response: 'side:Concurrent?', synthetic: false });
    assert.equal(queries.length, 1, 'the side question must not replace the main runtime');
    assert.equal(queries[0].inputs.length, 1, 'the side question must not enter the main input stream');
    await settleReader();
  } finally {
    await __testing.resetState();
  }
});

const restored = {
  sessionId: 'side-first', runtimeSessionEpoch: 'original', cwd: process.cwd(),
  model: 'claude-sonnet-4-6', permissionMode: 'default', streaming: true,
};

test('a side question without effort cannot inherit an old runtime effort', async () => {
  const factory = createSideQuestionQueryFactory();
  __testing.setQueryFn(factory.queryFn);
  const request = { ...restored, model: 'auto/glm', question: 'Explain' };
  const runtime = await __testing.acquireRuntime(await __testing.buildRequestContext({
    ...request, reasoningEffort: 'high',
  }));
  assert.equal(runtime.currentEffort, 'high');
  runtime.activeTurnCount = 1;
  try {
    await assert.rejects(askSideQuestionPersistent(request), { code: 'side_question_runtime_busy' });
    assert.equal(runtime.closed, false);
  } finally {
    runtime.activeTurnCount = 0;
  }
  await askSideQuestionPersistent(request);
  assert.equal(factory.runtimes.length, 2);
  assert.equal(factory.runtimes[0].closed, true);
  assert.equal(factory.runtimes[1].options.effort, undefined);
  assert.equal(factory.runtimes[1].sideQuestions.length, 1);
});

for (const restart of [false, true]) {
  test(`a pending restored side question survives a main send (restart=${restart})`, async () => {
    const { sendMessagePersistent } = await import('./persistent-query-service.js');
    const { createScriptedQuery, RESULT_OK, settleReader } = await import('./testing/scripted-query.js');
    const queries = [];
    let answer;
    __testing.setQueryFn(args => {
      const query = createScriptedQuery(args, [[RESULT_OK]]);
      const close = query.close;
      query.close = () => { query.closed = true; close(); };
      query.askSideQuestion = () => new Promise(resolve => { answer = resolve; });
      queries.push(query);
      return query;
    });
    const side = askSideQuestionPersistent({ ...restored, question: 'Question' });
    await settleReader();
    assert.equal(queries[0].options.includePartialMessages, true);
    const main = sendMessagePersistent({ ...restored, message: 'main', streaming: !restart });
    await settleReader();
    assert.ok(!queries[0].closed, 'do not replace the answering query');
    if (!restart) assert.equal(queries[0].inputs.length, 1, 'compatible sends need not wait');
    answer({ response: 'done' });
    assert.equal((await side).response, 'done');
    assert.equal((await main).outcome, 'completed');
    assert.equal(queries.length, restart ? 2 : 1);
    assert.equal(queries.at(-1).inputs.length, 1);
  });
}

for (const mode of ['missing', 'rejected', 'stalled']) {
  test(`a ${mode} model switch cannot send to the old model or hold the session lock`, async t => {
    const factory = createSideQuestionQueryFactory();
    __testing.setQueryFn(factory.queryFn);
    const runtime = await __testing.acquireRuntime(await __testing.buildRequestContext(restored));
    if (mode === 'missing') delete runtime.query.setModel;
    if (mode === 'rejected') runtime.query.setModel = async () => { throw new Error('switch rejected'); };
    if (mode === 'stalled') {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      runtime.query.setModel = () => new Promise(() => {});
    }
    const rejected = assert.rejects(
      askSideQuestionPersistent({ ...restored, model: 'claude-opus-4-6', question: 'Hello' }),
      error => error.code === 'side_question_model_failed',
    );
    if (mode === 'stalled') {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(120_001);
      t.mock.timers.reset();
    }
    await rejected;
    assert.deepEqual(runtime.query.sideQuestions, []);
    assert.equal(runtime.pendingSideQuestions, undefined);
    const next = await __testing.acquireRuntime(await __testing.buildRequestContext(restored));
    assert.equal(next.closed, false);
  });
}

test('a stale epoch cannot replace an idle session', async () => {
  const factory = createSideQuestionQueryFactory();
  __testing.setQueryFn(factory.queryFn);
  const runtime = await __testing.acquireRuntime(await __testing.buildRequestContext(restored));
  await assert.rejects(askSideQuestionPersistent({
    ...restored, runtimeSessionEpoch: 'earlier', question: 'stale?',
  }), /session changed/);
  assert.equal(runtime.closed, false);
  assert.deepEqual(runtime.query.sideQuestions, []);
});

test('an idle context probe without an epoch is rebuilt for the bound side question', async () => {
  const factory = createSideQuestionQueryFactory();
  __testing.setQueryFn(factory.queryFn);
  const probe = await __testing.acquireRuntime(await __testing.buildRequestContext({
    ...restored, runtimeSessionEpoch: null,
  }));
  const result = await askSideQuestionPersistent({ ...restored, question: 'After /context' });
  assert.equal(result.response, '42');
  assert.equal(probe.closed, true);
  assert.equal(factory.runtimes.length, 2);
});

test('timing out a side question aborts its SDK request and releases the reservation', async t => {
  const factory = createSideQuestionQueryFactory();
  __testing.setQueryFn(factory.queryFn);
  const runtime = await __testing.acquireRuntime(await __testing.buildRequestContext(restored));
  let signal;
  runtime.query.askSideQuestion = (_, options) => {
    signal = options.signal;
    return new Promise(() => {});
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rejected = assert.rejects(
    askSideQuestionPersistent({ ...restored, question: 'timeout?' }),
    error => error.code === 'side_question_timeout',
  );
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(240_001);
  t.mock.timers.reset();
  await rejected;
  assert.equal(signal.aborted, true);
  assert.equal(runtime.pendingSideQuestions, undefined);
  assert.equal(runtime.closed, false);
});
