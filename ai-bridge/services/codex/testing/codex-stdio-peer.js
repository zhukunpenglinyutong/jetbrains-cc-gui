/**
 * Controllable stdio test peer emulating the Codex app-server wire protocol.
 *
 * Used by protocol, service, and Java integration tests instead of the real
 * CLI so fixtures never touch a real account. Run standalone:
 *
 *   node codex-stdio-peer.js --scenario <name> [--trace <file>] [--quiet]
 *
 * Wire contract (matches the generated types under
 * docs/codex/app-server-protocol/generated):
 *  - client requests:      {id, method, params}          (no `jsonrpc` field)
 *  - responses:            {id, result} or {id, error}
 *  - notifications:        {method, params}
 *  - server requests:      {id, method, params}          (numeric or string id)
 *  - one NDJSON object per line on stdout; stderr is free-form logging.
 *
 * The peer answers `initialize`/`initialized`, then hands every other method
 * to the selected scenario. Scenarios drive the wire with the ctx helpers so
 * tests can stage notifications before responses, reverse requests, duplicate
 * terminal events, abrupt disconnects, and stderr floods.
 */

import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { parse } from 'smol-toml';

export const PEER_PROTOCOL_VERSION = 1;

export const THREAD_ID = 'th-test-root-0001';
export const CHILD_THREAD_ID = 'th-test-child-0002';
export const TURN_ID = 'turn-test-0001';

/** Persisted native history with the same visible item types emitted by streaming. */
export function makeNativeHistoryTurn(turnId = 'history-turn') {
  return { id: turnId, status: 'completed', itemsView: 'full', startedAt: 1, items: [
    { id: `${turnId}:user`, type: 'userMessage', clientId: `${turnId}:client`, content: [{ type: 'text', text: 'inspect' }] },
    { id: `${turnId}:reasoning`, type: 'reasoning', summary: ['Check the history projection'], content: [] },
    { id: `${turnId}:command`, type: 'commandExecution', command: 'git status', cwd: '/tmp/codex-peer', status: 'completed', aggregatedOutput: 'clean', exitCode: 0 },
    { id: `${turnId}:agent`, type: 'agentMessage', text: 'History complete' },
  ] };
}

export function makeThreadStartResponse(params = {}) {
  const sandbox = params.sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' }
    : params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false }
      : { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  return {
    thread: {
      id: params.threadId || THREAD_ID,
      forkedFrom: null,
      parentThreadId: params.threadId === CHILD_THREAD_ID ? THREAD_ID : null,
      name: null,
      createdAt: 0,
      updatedAt: 0,
      source: 'exec',
      provider: null,
      model: params.model || 'test-model',
      modelProvider: 'openai',
      serviceTier: null,
      cwd: params.cwd || '/tmp/codex-peer',
      approvalPolicy: params.approvalPolicy || 'on-request',
      sandbox,
      reasoningEffort: 'medium',
      personality: null,
      ephemeral: false,
      status: { type: 'idle' },
      error: null,
    },
    model: params.model || 'test-model',
    modelProvider: 'openai',
    serviceTier: null,
    cwd: params.cwd || '/tmp/codex-peer',
    approvalPolicy: params.approvalPolicy || 'on-request',
    sandbox,
    reasoningEffort: 'medium',
  };
}

/**
 * Trace recorder shared with Java/React fixtures (see docs/codex/app-server.md).
 * Version 1 lines: {traceVersion, event}. No secrets: only ids, methods,
 * directions, byte counts, and terminal counters are recorded.
 */
export class PeerTrace {
  constructor(filePath) {
    this.filePath = filePath || null;
    this.events = [];
    this.startedAt = Date.now();
    if (this.filePath) {
      try {
        writeFileSync(this.filePath, `{"traceVersion":${PEER_PROTOCOL_VERSION}}\n`, 'utf8');
      } catch { /* caller surface failures via events() */ }
    }
  }

  record(kind, data = {}) {
    const event = {
      traceVersion: PEER_PROTOCOL_VERSION,
      t: Date.now() - this.startedAt,
      kind,
      ...data,
    };
    this.events.push(event);
    if (this.filePath) {
      try {
        appendFileSync(this.filePath, JSON.stringify(event) + '\n', 'utf8');
      } catch { /* non-fatal for the peer */ }
    }
    return event;
  }
}

function turnCompleted(turnId, status = 'completed', threadId = THREAD_ID) {
  return {
    method: 'turn/completed',
    params: {
      threadId,
      turn: { id: turnId, status, error: null },
      usage: null,
    },
  };
}

function normalizedServiceTier(tier) {
  return tier === 'fast' ? 'priority' : tier === null ? 'default' : tier;
}

function nativeProviderOverrides() {
  return Object.assign({}, ...process.argv.flatMap((arg, index, argv) =>
    arg === '-c' ? [parse(argv[index + 1])] : []));
}

export const SCENARIOS = {
  'session-supplier': {
    async onThreadStart(params, ctx) {
      ctx.threadSettings = params;
      ctx.reply(ctx.currentId, makeThreadStartResponse(params));
    },
    async onThreadResume(params, ctx) {
      if (params.threadId === 'th-test-legacy-supplier') {
        const currentModelProvider = nativeProviderOverrides().model_provider;
        if (currentModelProvider !== 'OpenAI') {
          ctx.replyError(ctx.currentId, { code: -32600,
            message: 'This chat uses OpenAI, but the current provider differs',
            data: { type: 'modelProviderMismatch', modelProvider: 'OpenAI', currentModelProvider } });
          return;
        }
      }
      return SCENARIOS['session-supplier'].onThreadStart(params, ctx);
    },
    async onTurnsList(_params, ctx) {
      ctx.reply(ctx.currentId, { data: [{ id: ctx.supplierTurnId, status: 'completed', items: [ctx.supplierPlan] }], nextCursor: null });
    },
    async onTurnStart(params, ctx) {
      const overrides = nativeProviderOverrides();
      const providerId = ctx.threadSettings.modelProvider;
      if (overrides.model_provider !== providerId || !overrides.model_providers?.[providerId]) {
        ctx.replyError(ctx.currentId, { code: -32600,
          message: `This chat uses ${providerId}, but the process provider does not match` });
        return;
      }
      const turnId = `supplier-turn-${randomUUID()}`;
      ctx.supplierTurnId = turnId;
      ctx.supplierPlan = { id: `supplier-plan-${turnId}`, type: 'plan', text: 'authoritative supplier plan', status: 'completed' };
      ctx.reply(ctx.currentId, { turn: { id: turnId } });
      await ctx.sleep(40);
      const entry = overrides.model_providers[providerId];
      ctx.notify({ method: 'item/completed', params: { threadId: params.threadId, turnId,
        item: { id: `supplier-status-${turnId}`, type: 'agentMessage', text: JSON.stringify({
          baseUrl: entry?.base_url, providerId, codexHome: process.env.CODEX_HOME,
          model: params.model, collaborationMode: params.collaborationMode,
          credentialHash: createHash('sha256').update(process.env[entry?.env_key] || '').digest('hex'),
        }) } } });
      ctx.notify({ method: 'item/completed', params: { threadId: params.threadId, turnId, item: ctx.supplierPlan } });
      ctx.notify(turnCompleted(turnId, 'completed', params.threadId));
    },
  },
  'credential-env': {
    async onTurnStart(params, ctx) {
      const configured = Boolean(process.env.CODEMOSS_TEST_NATIVE_KEY);
      if (params.input?.[0]?.text === 'native credential request' && !configured) {
        ctx.replyError(ctx.currentId, { code: -32600, message: 'Missing credential environment CODEMOSS_TEST_NATIVE_KEY' });
        return;
      }
      if (params.input?.[0]?.text === 'native credential failure') {
        ctx.replyError(ctx.currentId, { code: -32600, message: `Fixture rejected credential ${process.env.CODEMOSS_TEST_NATIVE_KEY}` });
        return;
      }
      const turnId = `credential-turn-${ctx.currentId}`;
      ctx.reply(ctx.currentId, { turn: { id: turnId } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId,
        item: { id: 'credential-status', type: 'agentMessage', text: JSON.stringify({ configured }) } } });
      ctx.notify(turnCompleted(turnId));
    },
  },
  'delayed-compact-start': {
    async onCompactStart(_params, ctx) {
      const turnId = `prepared-compact-${ctx.currentId}`;
      ctx.reply(ctx.currentId, {});
      // Remote compaction captures step context before announcing its native turn.
      await ctx.sleep(160);
      if (ctx.finished) return;
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID,
        turn: { id: turnId, status: 'inProgress' } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId,
        item: { id: 'prepared-compaction', type: 'contextCompaction' } } });
      ctx.notify(turnCompleted(turnId));
    },
  },
  'permission-settings': {
    async onThreadStart(params, ctx) {
      ctx.threadSettings = params;
      ctx.reply(ctx.currentId, { thread: { id: THREAD_ID } });
    },
    async onTurnStart(params, ctx) {
      const turnId = `permission-turn-${ctx.currentId}`;
      ctx.reply(ctx.currentId, { turn: { id: turnId } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId,
        item: { id: 'permission-status', type: 'agentMessage', text: JSON.stringify({
          threadSandbox: ctx.threadSettings.sandbox, sandboxPolicy: params.sandboxPolicy,
          approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
        }) } } });
      ctx.notify(turnCompleted(turnId));
    },
  },
  'service-tier': {
    async onTurnStart(params, ctx) {
      if (Object.hasOwn(params, 'serviceTier')) ctx.nativeTier = normalizedServiceTier(params.serviceTier);
      const turnId = `tier-turn-${ctx.currentId}`;
      ctx.reply(ctx.currentId, { turn: { id: turnId } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID,
        turn: { id: turnId, status: 'inProgress' } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId,
        item: { id: 'tier-status', type: 'agentMessage', text: JSON.stringify({ serviceTier: ctx.nativeTier ?? null }) } } });
      ctx.notify(turnCompleted(turnId));
    },
  },
  'streaming-before-terminal': {
    async onTurnStart(_params, ctx) {
      ctx.reply(ctx.currentId, { turn: { id: TURN_ID } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } } });
      ctx.notify({ method: 'item/started', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { id: 'live-answer', itemType: 'agentMessage', content: [] } } });
      for (const delta of ['first', ' and second']) {
        ctx.notify({ method: 'item/agentMessage/delta', params: { threadId: THREAD_ID, turnId: TURN_ID, itemId: 'live-answer', delta } });
      }
      ctx.notify({ method: 'item/reasoning/summaryTextDelta', params: {
        threadId: THREAD_ID, turnId: TURN_ID, itemId: 'live-reasoning', delta: 'live reasoning' } });
      ctx.notify({ method: 'item/started', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { id: 'empty-reasoning', type: 'reasoning', summary: [], content: [] } } });
      const requestId = ctx.nextServerId();
      ctx.serverRequest(requestId, 'item/commandExecution/requestApproval', {
        threadId: THREAD_ID, turnId: TURN_ID, itemId: 'live-command', command: 'fixture', reason: 'hold terminal' });
      await ctx.waitServerResponse(requestId);
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { id: 'live-answer', type: 'agentMessage', text: 'first and second; complete' } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { id: 'live-reasoning', type: 'reasoning', summary: [], content: [] } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { id: 'empty-reasoning', type: 'reasoning', summary: [], content: [] } } });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },
  'session-title': {
    async onThreadStart(params, ctx) {
      ctx.titleOnly = params.ephemeral === true;
      ctx.reply(ctx.currentId, makeThreadStartResponse(params));
    },
    async onTurnStart(_params, ctx) {
      ctx.reply(ctx.currentId, { turn: { id: TURN_ID } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { id: 'answer', type: 'agentMessage', phase: 'final_answer',
          text: ctx.titleOnly ? '{"title":"修复命令卡片"}' : 'Main task complete' } } });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },
  'title-bootstrap-retry': {
    async onThreadStart(params, ctx) {
      if (!params.ephemeral && !ctx.rejectedBootstrap) {
        ctx.rejectedBootstrap = true;
        ctx.replyError(ctx.currentId, { code: -32600, message: 'Retry the opening request' });
        return;
      }
      await SCENARIOS['session-title'].onThreadStart(params, ctx);
    },
    async onTurnStart(params, ctx) {
      await SCENARIOS['session-title'].onTurnStart(params, ctx);
    },
  },
  'early-title': {
    async onThreadStart(params, ctx) {
      ctx.titleOnly = params.ephemeral === true;
      ctx.reply(ctx.currentId, makeThreadStartResponse(params));
    },
    async onTurnStart(_params, ctx) {
      ctx.reply(ctx.currentId, { turn: { id: TURN_ID } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } } });
      if (ctx.titleOnly) {
        ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: TURN_ID,
          item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '{"title":"先行标题"}' } } });
        ctx.notify(turnCompleted(TURN_ID));
        return;
      }
      // Hold the main turn open until the test responds to the approval, so the
      // name arriving meanwhile proves titles no longer wait for the terminal.
      const requestId = ctx.nextServerId();
      ctx.serverRequest(requestId, 'item/commandExecution/requestApproval', {
        threadId: THREAD_ID, turnId: TURN_ID, itemId: 'hold', command: 'fixture', reason: 'hold turn' });
      await ctx.waitServerResponse(requestId);
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Main task complete' } } });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },
  'whole-session-edits': {
    async onThreadRead(params, ctx) {
      if (params.fileChangesOnly !== undefined || params.includeTurns === true || params.excludeTurns !== true) {
        ctx.notify({ method: 'deprecationNotice', params: { summary: 'Full-history hydration is deprecated for paginated threads' } });
        ctx.replyError(ctx.currentId, { code: -32602, message: 'Edit reads must use native pagination' });
        return;
      }
      ctx.reply(ctx.currentId, { thread: { id: params.threadId } });
    },
    async onTurnsList(params, ctx) {
      if (params.cursor !== null && params.cursor !== 'older-edits/+=') {
        ctx.replyError(ctx.currentId, { code: -32602, message: 'Unexpected edit cursor' });
        return;
      }
      const offset = params.cursor === null ? 0 : 30;
      ctx.reply(ctx.currentId, { data: Array.from({ length: offset === 0 ? 30 : 10 }, (_, position) => {
        const index = 39 - offset - position;
        return {
          id: `turn-${index}`, items: [
            { id: `edit-${index}`, type: 'fileChange', status: 'completed', changes: [{ path: `/file-${index}.ts`, kind: 'add', diff: '+created' }] },
            { id: `command-${index}`, type: 'commandExecution', command: 'inspect', aggregatedOutput: 'large output'.repeat(100) },
          ],
        };
      }), nextCursor: offset === 0 ? 'older-edits/+=' : null });
    },
  },
  'image-view': {
    async onTurnStart(_params, ctx) {
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } } });
      const item = { id: 'image-view', type: 'imageView', path: '/workspace/preview.png' };
      ctx.notify({ method: 'item/started', params: { threadId: THREAD_ID, turnId: TURN_ID, item } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: TURN_ID, item } });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },
  /**
   * Notifications for turn/started and the userMessage item arrive BEFORE the
   * turn/start response; the body then streams and the turn completes once.
   */
  'resume-replayed-usage': {
    async onTurnStart(params, ctx) {
      // A cold resume's last-turn usage can reach the connection after this request was dispatched.
      ctx.notify({ method: 'turn/plan/updated', params: { threadId: THREAD_ID,
        turnId: 'restored-previous-turn', plan: [{ step: 'Old turn plan', status: 'completed' }] } });
      ctx.notify({ method: 'turn/diff/updated', params: { threadId: THREAD_ID,
        turnId: 'restored-previous-turn', diff: 'previous turn diff' } });
      ctx.notify({ method: 'thread/tokenUsage/updated', params: {
        threadId: THREAD_ID, turnId: 'restored-previous-turn', tokenUsage: {
          total: { inputTokens: 200, outputTokens: 50 }, last: { inputTokens: 40, outputTokens: 10 },
          modelContextWindow: 272000,
        },
      } });
      const turnId = `resumed-turn-${ctx.currentId}`;
      ctx.notify({ method: 'turn/started', params: {
        threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' },
      } });
      ctx.reply(ctx.currentId, { ...makeThreadStartResponse(params),
        turn: { id: turnId, status: 'inProgress', items: [] } });
      for (const item of [
        { id: 'restored-reasoning', type: 'reasoning', summary: ['Visible restored reasoning'], content: [] },
        { id: 'restored-agent', type: 'agentMessage', text: 'Visible restored response' },
        { id: 'restored-command', type: 'commandExecution', command: 'echo fixture',
          status: 'completed', aggregatedOutput: 'fixture', exitCode: 0 },
      ]) ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item } });
      ctx.notify(turnCompleted(turnId));
    },
  },

  'editor-context': {
    async onTurnStart(params, ctx) {
      const turnId = `context-turn-${ctx.currentId}`;
      ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress', items: [] } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId,
        item: { id: `user-${turnId}`, type: 'userMessage', clientId: params.clientUserMessageId, content: params.input } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId,
        item: { id: `agent-${turnId}`, type: 'agentMessage', text: JSON.stringify(params) } } });
      ctx.notify(turnCompleted(turnId));
    },
  },

  'early-notification': {
    async onTurnStart(params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.notify({
        method: 'item/started',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-user-1', itemType: 'userMessage', clientId: params.clientUserMessageId || null, content: [{ type: 'text', text: 'hi' }] },
        },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-agent-1', itemType: 'agentMessage', content: [{ type: 'text', text: 'Hello from peer' }] },
        },
      });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /**
   * A turn that stays running so a queued message can be steered into it.
   *
   * The test controls whether Codex acknowledges, inserts or holds the write.
   */
  'steer-turn': {
    async onTurnStart(_params, ctx) {
      ctx.steerTurnId = TURN_ID;
      ctx.reply(ctx.currentId, { turn: { id: TURN_ID, status: 'inProgress' } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID,
        turn: { id: TURN_ID, status: 'inProgress' } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { id: 'answer', type: 'agentMessage', text: 'Working on it' } } });
    },
    async onTurnSteer(params, ctx) {
      if (params.expectedTurnId !== ctx.steerTurnId) {
        ctx.replyError(ctx.currentId, { code: -32602, message: 'Expected the active turn' });
        return;
      }
      const text = params.input?.[0]?.text ?? '';
      if (text === 'HOLD_REPLY') return;
      ctx.reply(ctx.currentId, { turnId: ctx.steerTurnId });
      if (text === 'ACK_ONLY') return;
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: ctx.steerTurnId,
        item: { id: 'steer-user', type: 'userMessage', clientId: params.clientUserMessageId, content: params.input } } });
      // The steered message is delivered back as an agent item, so the test can
      // prove the native turn really read it.
      const skills = params.input.filter(item => item.type === 'skill').map(item => item.path);
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: ctx.steerTurnId,
        item: { id: 'steer-answer', type: 'agentMessage', text: ['Steered: ' + text, ...skills].join('\n') } } });
      ctx.steerText = text;
      ctx.notify(turnCompleted(ctx.steerTurnId,
        text.includes('FAIL_TURN') ? 'failed' : 'completed'));
    },
    async onTurnInterrupt(_params, ctx) {
      ctx.notify(turnCompleted(ctx.steerTurnId ?? TURN_ID, 'interrupted'));
    },
  },

  /**
   * A command-approval reverse request (numeric id) during the turn; the turn
   * terminal follows the client's decision reply.
   */
  'reverse-approval': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      const reqId = ctx.nextServerId();
      ctx.serverRequest(reqId, 'item/commandExecution/requestApproval', {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: 'item-cmd-1',
        command: ['npm', 'test'],
        cwd: '/tmp/codex-peer',
        reason: 'fixture approval',
        networkApprovalContext: null,
        additionalPermissions: null,
      });
      const decision = await ctx.waitServerResponse(reqId);
      ctx.notify({
        method: 'item/started',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-cmd-1', itemType: 'commandExecution', command: 'npm test', cwd: '/tmp/codex-peer', status: 'executing' },
        },
      });
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-cmd-1', itemType: 'commandExecution', command: 'npm test', cwd: '/tmp/codex-peer', status: 'completed', aggregatedOutput: 'ok', exitCode: 0 },
        },
      });
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-agent-2', itemType: 'agentMessage', content: [{ type: 'text', text: `decision:${decision}` }] },
        },
      });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /** A verified child asks for approval while the parent turn terminates. */
  'child-interaction': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      const reqId = ctx.nextServerId();
      ctx.serverRequest(reqId, 'item/commandExecution/requestApproval', {
        threadId: CHILD_THREAD_ID,
        turnId: 'turn-child-0001',
        itemId: 'item-child-approval',
        command: ['echo', 'child'],
        cwd: '/tmp/codex-peer',
        reason: 'child fixture approval',
      });
      // The parent may finish while the child request is still actionable.
      ctx.notify(turnCompleted(TURN_ID));
      await ctx.waitServerResponse(reqId);
      ctx.notify({
        method: 'turn/completed',
        params: {
          threadId: CHILD_THREAD_ID,
          turn: { id: 'turn-child-0001', status: 'completed', error: null },
        },
      });
    },
    async onThreadRead(params, ctx) {
      const response = makeThreadStartResponse({ threadId: params?.threadId });
      response.thread.parentThreadId = THREAD_ID;
      ctx.reply(ctx.currentId, response);
    },
  },

  /** File approval follows a native file item carrying a multi-file patch. */
  'file-approval-with-item': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.notify({
        method: 'item/started',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: {
            id: 'item-file-approval',
            type: 'fileChange',
            changes: [
              { path: 'src/added.ts', kind: 'add', diff: '+export const added = true;' },
              { path: 'src/removed.ts', kind: 'delete', diff: '-export const removed = true;' },
              { path: 'src/changed.ts', kind: 'update', diff: '@@ -1 +1 @@' },
            ],
          },
        },
      });
      const reqId = ctx.nextServerId();
      ctx.serverRequest(reqId, 'item/fileChange/requestApproval', {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: 'item-file-approval',
        reason: 'fixture file approval',
      });
      await ctx.waitServerResponse(reqId);
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-file-approval', type: 'fileChange', status: 'completed' },
        },
      });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /** File approval has no cached item; read-only hydration returns no match. */
  'file-approval-missing-item': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      const reqId = ctx.nextServerId();
      ctx.serverRequest(reqId, 'item/fileChange/requestApproval', {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: 'item-file-not-found',
        reason: 'fixture missing preview',
      });
      await ctx.waitServerResponse(reqId);
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /** Native MCP form elicitation with an action/content response union. */
  'mcp-elicitation': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      const reqId = ctx.nextServerId();
      ctx.serverRequest(reqId, 'mcpServer/elicitation/request', {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        serverName: 'fixture-mcp',
        request: {
          mode: 'form',
          message: 'Provide a fixture value',
          requestedSchema: {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value'],
          },
        },
      });
      const response = await ctx.waitServerResponse(reqId);
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-mcp-result', itemType: 'agentMessage', content: [{ type: 'text', text: JSON.stringify(response) }] },
        },
      });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /**
   * Terminal notification is duplicated and a late item follows the terminal.
   */
  'duplicate-terminal': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-agent-3', itemType: 'agentMessage', content: [{ type: 'text', text: 'only once' }] },
        },
      });
      ctx.notify(turnCompleted(TURN_ID));
      ctx.notify(turnCompleted(TURN_ID));
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-agent-4', itemType: 'agentMessage', content: [{ type: 'text', text: 'after terminal' }] },
        },
      });
    },
  },

  /** Child process dies after turn/start was accepted; no terminal arrives. */
  'disconnect-mid-turn': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-agent-5', itemType: 'agentMessage', content: [{ type: 'text', text: 'dying now' }] },
        },
      });
      setImmediate(() => ctx.exit(1, 'disconnect-mid-turn'));
    },
  },

  /** Writes a large stderr flood while the turn keeps making progress. */
  'stderr-flood': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.stderr('#'.repeat(4096) + '\n');
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-agent-6', itemType: 'agentMessage', content: [{ type: 'text', text: 'survived stderr flood' }] },
        },
      });
      ctx.stderr('#'.repeat(4096) + '\n');
      ctx.notify(turnCompleted(TURN_ID));
      for (let i = 0; i < 256; i += 1) {
        ctx.stderr('#'.repeat(4096) + '\n');
      }
    },
  },

  /**
   * A server request reuses the numeric id the client also used for an
   * outstanding request; both directions must resolve independently.
   */
  'numeric-id-collision': {
    async onTurnStart(_params, ctx) {
      // Client request ids start at 1, so this server request id collides with
      // the client's first in-flight request when routed through one map.
      ctx.serverRequest(1, 'item/commandExecution/requestApproval', {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: 'item-cmd-collide',
        command: ['echo', 'collision'],
        cwd: '/tmp/codex-peer',
        reason: null,
        networkApprovalContext: null,
        additionalPermissions: null,
      });
      await ctx.waitServerResponse(1);
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /** Reverse request carrying a string id (type preservation check). */
  'string-id-reverse': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      const reqId = 'server-fixture-77';
      ctx.serverRequest(reqId, 'item/commandExecution/requestApproval', {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: 'item-cmd-str',
        command: ['echo', 'string-id'],
        cwd: '/tmp/codex-peer',
        reason: null,
        networkApprovalContext: null,
        additionalPermissions: null,
      });
      const decision = await ctx.waitServerResponse(reqId);
      ctx.notify(turnCompleted(TURN_ID, decision === 'accept' ? 'completed' : 'interrupted'));
    },
  },

  /**
   * Reverse request with notifications flowing WHILE the approval is open —
   * proves the client reader loop never blocks on a UI wait.
   */
  'reverse-approval-with-traffic': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      const reqId = ctx.nextServerId();
      ctx.serverRequest(reqId, 'item/commandExecution/requestApproval', {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: 'item-cmd-traffic',
        command: ['npm', 'test'],
        cwd: '/tmp/codex-peer',
        reason: null,
        networkApprovalContext: null,
        additionalPermissions: null,
      });
      // Traffic while the approval is open.
      ctx.notify({
        method: 'item/started',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'item-agent-traffic', itemType: 'agentMessage', content: [{ type: 'text', text: 'while approval open' }] },
        },
      });
      await ctx.waitServerResponse(reqId);
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /** A blocking native question exercises the JSON-RPC answer path. */
  'blocking-user-input': {
    async onTurnStart(_params, ctx) {
      ctx.reply(ctx.currentId, { turn: { id: TURN_ID, status: 'inProgress' } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID,
        turn: { id: TURN_ID, status: 'inProgress' } } });
      const requestId = ctx.nextServerId();
      ctx.serverRequest(requestId, 'item/tool/requestUserInput', {
        threadId: THREAD_ID, turnId: TURN_ID, itemId: 'blocking-question',
        questions: [{ id: 'choice', header: 'Test', question: 'Choose A, B or C',
          options: ['A', 'B', 'C'].map(label => ({ label, description: '' })) }],
      });
      const response = await ctx.waitServerResponse(requestId);
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { type: 'agentMessage', id: 'blocking-answer', text: JSON.stringify(response) } } });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /** Codex 0.163 async questions arrive inside agent items, without a reverse RPC. */
  'async-question': {
    async onTurnStart(params, ctx) {
      ctx.asyncQuestionTurnId = `turn-async-${ctx.currentId}`;
      ctx.reply(ctx.currentId, { turn: { id: ctx.asyncQuestionTurnId, status: 'inProgress' } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID,
        turn: { id: ctx.asyncQuestionTurnId, status: 'inProgress' } } });
      const answered = ctx.asyncQuestionSent;
      ctx.asyncQuestionSent = true;
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: ctx.asyncQuestionTurnId,
        item: answered ? { type: 'agentMessage', id: 'async-answer', text: params.input[0].text }
          : { type: 'agentMessage', id: 'async-question', text: 'Choose A, B or C', delivery: 'async',
            questions: [{ title: 'Choose A, B or C', options: ['A', 'B', 'C'] }] } } });
      if (answered || ctx.asyncQuestionCompletes) ctx.notify({ method: 'turn/completed',
        params: { threadId: THREAD_ID, turn: { id: ctx.asyncQuestionTurnId, status: 'completed' } } });
    },
    async onTurnSteer(params, ctx) {
      if (params.expectedTurnId !== ctx.asyncQuestionTurnId) {
        ctx.replyError(ctx.currentId, { code: -32602, message: 'Expected the active question turn' });
        return;
      }
      ctx.reply(ctx.currentId, { turnId: ctx.asyncQuestionTurnId });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: ctx.asyncQuestionTurnId,
        item: { type: 'agentMessage', id: 'async-answer', text: params.input[0].text } } });
      ctx.notify({ method: 'turn/completed', params: { threadId: THREAD_ID,
        turn: { id: ctx.asyncQuestionTurnId, status: 'completed' } } });
    },
  },
  'async-question-completed': {
    async onTurnStart(params, ctx) {
      ctx.asyncQuestionCompletes = true;
      await SCENARIOS['async-question'].onTurnStart(params, ctx);
    },
  },

  /** turn/start is notified but never acknowledged (late-ack fixtures). */
  'never-respond': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      // No ack, no terminal. Late acks can be driven by replying through the
      // fixture harness when the test needs one.
      ctx.rememberPendingAck(ctx.currentId);
    },
  },

  /** Acknowledges each turn with a distinct native id and waits for the test to finish it. */
  'unique-turn': {
    async onTurnStart(_params, ctx) {
      const turnId = `unique-turn-${ctx.currentId}`;
      ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress' } });
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } },
      });
    },
  },

  /**
   * turn/start receives nothing at all — no ack, no notification. This is the
   * "written but identity unknown" fixture for stop semantics.
   */
  'silent-start': {
    async onTurnStart(_params, ctx) {
      ctx.rememberPendingAck(ctx.currentId);
      // Silence. The test can ack later via ackPending.
    },
  },

  /** Emits a JSON message split across two writes, then two in one chunk. */
  'broken-framing': {
    async onThreadStart(_params, ctx) {
      const response = JSON.stringify({ id: ctx.currentId, result: makeThreadStartResponse() });
      const half = Math.floor(response.length / 2);
      ctx.raw(response.slice(0, half));
      await ctx.sleep(20);
      ctx.raw(response.slice(half) + '\n');
      // Two frames inside one chunk must both parse.
      const one = JSON.stringify({ method: 'peer/notice', params: { n: 1 } });
      const two = JSON.stringify({ method: 'peer/notice', params: { n: 2 } });
      ctx.raw(one + '\n' + two + '\n');
    },
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /** Rejects initialize so callers can verify startup failure handling. */
  'initialize-refusal': {
    onInitialize(_params, ctx) {
      ctx.replyError(ctx.currentId, { code: -32000, message: 'peer refuses initialization' });
      ctx.exit(0, 'initialize-refused');
    },
  },

  /** Sends an unknown server request and an unknown notification; continues. */
  'unknown-server-request': {
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      // Unknown notification must not disturb the active turn.
      ctx.notify({
        method: 'peer/__futureFeature',
        params: { opaque: true },
      });
      const reqId = ctx.nextServerId();
      ctx.serverRequest(reqId, 'item/__peerUnknown/requestApproval', { threadId: THREAD_ID });
      await ctx.waitServerResponse(reqId);
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /**
   * Responds to thread/resume with a thread plus metadata-only turns so
   * history paging fixtures can exercise the metadata-only path.
   */
  'resume-metadata-only': {
    async onThreadResume(params, ctx) {
      ctx.reply(ctx.currentId, {
        thread: makeThreadStartResponse(params).thread,
        turns: [],
        hasMoreTurns: true,
        nextCursor: 'cursor-metadata-1',
      });
    },
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /** A loaded idle writer in another server still excludes a cold resume. */
  'resume-writer-conflict': {
    async onThreadResume(params, ctx) {
      ctx.replyError(ctx.currentId, { code: -32600, message: `thread ${params.threadId} already has an active writer` });
    },
  },

  /** Compact remains active until the client explicitly interrupts its native turn. */
  'compact-until-interrupt': {
    async onCompactStart(_params, ctx) {
      ctx.reply(ctx.currentId, {});
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID,
        turn: { id: TURN_ID, status: 'inProgress' } } });
      ctx.notify({ method: 'item/started', params: { threadId: THREAD_ID, turnId: TURN_ID,
        item: { id: 'compact-interrupted-item', type: 'contextCompaction' } } });
    },
  },

  /** A compact item first announced without a turn id fails once its native turn binds. */
  'compact-null-turn-fails': {
    async onCompactStart(_params, ctx) {
      ctx.reply(ctx.currentId, {});
      const turnId = `compact-null-failed-${ctx.currentId}`;
      ctx.notify({ method: 'item/started', params: { threadId: THREAD_ID, turnId: null,
        item: { id: 'compact-null-failed-item', itemType: 'contextCompaction' } } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID,
        turn: { id: turnId, status: 'inProgress' } } });
      ctx.notify({ method: 'turn/completed', params: { threadId: THREAD_ID,
        turn: { id: turnId, status: 'failed', error: { message: 'compact failed' } } } });
    },
  },

  /** Native catalog/history responses used by read-only integration tests. */
  'native-read-only': {
    async onThreadStart(_params, ctx) {
      ctx.reply(ctx.currentId, makeThreadStartResponse());
    },
  },

  /** Large native history fixture whose pages honor the requested limit and cursor. */
  'large-history': {
    async onThreadStart(params, ctx) {
      ctx.reply(ctx.currentId, makeThreadStartResponse(params));
    },
    async onThreadRead(params, ctx) {
      ctx.reply(ctx.currentId, {
        thread: { ...makeThreadStartResponse(params).thread, id: params.threadId || THREAD_ID, turns: [] },
      });
    },
    async onTurnsList(params, ctx) {
      const limit = Math.max(1, Math.min(30, Number(params.limit) || 30));
      const offset = params.cursor == null ? 0 : Number(params.cursor);
      const end = Math.min(30, offset + limit);
      const data = [];
      for (let position = offset; position < end; position += 1) {
        const index = 29 - position;
        data.push({
          id: `large-turn-${index}`,
          status: 'completed',
          items: [{
            id: `large-message-${index}`,
            type: 'agentMessage',
            text: `${String(index).padStart(2, '0')}${'x'.repeat(144 * 1024 - 2)}`,
          }],
        });
      }
      ctx.reply(ctx.currentId, { data, nextCursor: end < 30 ? String(end) : null });
    },
  },

  /** A single native turn that cannot be made small enough to fit one output line. */
  'huge-single-history': {
    async onThreadStart(params, ctx) {
      ctx.reply(ctx.currentId, makeThreadStartResponse(params));
    },
    async onThreadRead(params, ctx) {
      ctx.reply(ctx.currentId, {
        thread: { ...makeThreadStartResponse(params).thread, id: params.threadId || THREAD_ID, turns: [] },
      });
    },
    async onTurnsList(_params, ctx) {
      ctx.reply(ctx.currentId, {
        data: [{
          id: 'huge-turn',
          status: 'completed',
          items: [{ id: 'huge-message', type: 'agentMessage', text: 'h'.repeat(9 * 1024 * 1024) }],
        }],
        nextCursor: null,
      });
    },
  },

  'delivery-boundaries': {
    async onTurnStart(params, ctx) {
      const mode = params.input?.[0]?.text;
      const turnId = 'delivery-turn';
      const itemId = 'delivery-answer';
      const scope = { threadId: THREAD_ID, turnId };
      const bind = () => {
        ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress' } });
        ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } } });
      };
      const item = (method, body) => ctx.notify({ method, params: { ...scope,
        item: { id: itemId, type: 'agentMessage', ...body } } });
      const deltas = identity => {
        for (const delta of ['first', ' tail']) {
          ctx.notify({ method: 'item/agentMessage/delta', params: { ...identity, itemId, delta } });
        }
      };
      if (mode.startsWith('late-bind')) {
        deltas({ threadId: THREAD_ID });
        bind();
        item('item/completed', { text: mode === 'late-bind-empty' ? '' : 'correct' });
      } else {
        bind();
        if (mode === 'authoritative-correction') {
          item('item/completed', { text: 'z'.repeat(9 * 1024 * 1024) });
          item('item/completed', { text: 'small correction' });
          ctx.notify(turnCompleted(turnId));
          return;
        }
        if (mode === 'interrupted-rejected-final') {
          item('item/completed', { text: 'z'.repeat(9 * 1024 * 1024) });
          item('item/updated', { text: 'late draft' });
          ctx.notify(turnCompleted(turnId, 'interrupted'));
          return;
        }
        if (mode === 'placeholder') {
          deltas(scope);
          item('item/updated', { content: [] });
          ctx.notify(turnCompleted(turnId, 'interrupted'));
          return;
        }
        if (mode === 'rejected-final') {
          item('item/completed', { text: 'z'.repeat(9 * 1024 * 1024) });
          item('item/updated', { text: 'late draft' });
        } else if (mode === 'item-cap') {
          for (let i = 0; i < 101_000; i++) {
            ctx.notify({ method: 'turn/diff/updated', params: { ...scope, diff: 'x' } });
          }
          item('item/completed', { text: 'small answer' });
        } else if (mode === 'byte-cap') {
          item('item/completed', { text: 'small answer' });
          const delta = 'x'.repeat(256 * 1024);
          for (let i = 0; i < 270; i++) {
            ctx.notify({ method: 'item/commandExecution/outputDelta', params: { ...scope, itemId: 'tool', delta } });
          }
          // Fill the remaining space below a full chunk with progressively smaller records.
          for (let size = delta.length / 2; size >= 1; size /= 2) {
            ctx.notify({ method: 'item/commandExecution/outputDelta', params: { ...scope, itemId: 'tool', delta: delta.slice(0, size) } });
          }
          for (let i = 0; i < 8; i++) {
            ctx.notify({ method: 'turn/diff/updated', params: { ...scope, diff: 'x' } });
          }
        }
      }
      ctx.notify(turnCompleted(turnId));
    },
  },

  /** Creates stdout backlog, then asks for approval before finishing the turn. */
  'stalled-approval': {
    async onTurnStart(_params, ctx) {
      const turnId = `stalled-approval-${ctx.currentId}`;
      ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress' } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId,
        item: { id: 'backlog-filler', type: 'agentMessage', text: 'f'.repeat(256 * 1024) } } });
      const requestId = ctx.nextServerId();
      ctx.serverRequest(requestId, 'item/commandExecution/requestApproval', {
        threadId: THREAD_ID,
        turnId,
        itemId: 'approval-item',
        command: 'echo ok',
        reason: 'needs approval',
      });
      const response = await ctx.waitServerResponse(requestId);
      ctx.notify({ method: 'serverRequest/resolved', params: { requestId } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId,
        item: { id: 'final-answer', type: 'agentMessage', text: `decision:${response?.decision ?? 'none'}` } } });
      ctx.notify(turnCompleted(turnId));
    },
  },

  /** Produces a single answer larger than one daemon NDJSON line may contain. */
  'oversized-answer': {
    async onTurnStart(_params, ctx) {
      const turnId = `oversized-answer-${ctx.currentId}`;
      ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress' } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } } });
      ctx.notify({ method: 'item/completed', params: { threadId: THREAD_ID, turnId,
        item: { id: 'oversized-final', type: 'agentMessage', text: 'z'.repeat(9 * 1024 * 1024) } } });
      ctx.notify(turnCompleted(turnId));
    },
  },

  /** Deterministic streaming burst used by output-size regression tests and benchmarks. */
  'delta-burst': {
    async onTurnStart(params, ctx) {
      const mode = params.input?.[0]?.text || 'agent-200';
      const turnId = `delta-burst-${ctx.currentId}-${mode}`;
      const identity = { threadId: THREAD_ID, turnId };
      ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress' } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } } });
      if (mode === 'reasoning-200' || mode === 'reasoning-alternating-200') {
        const itemId = `burst-${mode}`;
        ctx.notify({ method: 'item/started', params: { ...identity,
          item: { id: itemId, type: 'reasoning', summary: [], content: [] } } });
        for (let index = 0; index < 200; index += 1) {
          if (mode === 'reasoning-alternating-200') {
            ctx.notify({ method: index % 2 === 0 ? 'item/reasoning/summaryTextDelta' : 'item/reasoning/textDelta',
              params: { ...identity, itemId, delta: index % 2 === 0 ? 's' : 'c' } });
          } else {
            ctx.notify({ method: 'item/reasoning/textDelta', params: { ...identity, itemId, delta: 'r' } });
          }
        }
        ctx.notify({ method: 'item/completed', params: { ...identity,
          item: { id: itemId, type: 'reasoning', summary: [],
            content: mode === 'reasoning-200' ? ['r'.repeat(200)] : [] } } });
      } else {
        const itemId = `burst-${mode}`;
        const count = mode === 'agent-long-2000' ? 2_000 : 200;
        const chunk = mode === 'agent-long-2000' ? 'ab' : 'x';
        ctx.notify({ method: 'item/started', params: { ...identity,
          item: { id: itemId, type: 'agentMessage', content: [] } } });
        for (let index = 0; index < count; index += 1) {
          ctx.notify({ method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: chunk } });
        }
        ctx.notify({ method: 'item/completed', params: { ...identity,
          item: { id: itemId, type: 'agentMessage', text: chunk.repeat(count) } } });
      }
      ctx.notify(turnCompleted(turnId));
    },
  },

  /** Emits an oversized intermediate snapshot before a small authoritative answer. */
  'oversized-snapshot-then-final': {
    async onTurnStart(_params, ctx) {
      const turnId = `oversized-snapshot-${ctx.currentId}`;
      const identity = { threadId: THREAD_ID, turnId, itemId: 'oversized-snapshot-item' };
      ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress' } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } } });
      ctx.notify({ method: 'item/started', params: { ...identity,
        item: { id: identity.itemId, type: 'agentMessage', content: [] } } });
      ctx.notify({ method: 'item/agentMessage/delta', params: { ...identity, delta: 'seed' } });
      for (let index = 0; index < 4; index += 1) {
        ctx.notify({ method: 'item/agentMessage/delta', params: { ...identity, delta: 'o'.repeat(2 * 1024 * 1024) } });
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000));
      ctx.notify({ method: 'item/completed', params: { ...identity,
        item: { id: identity.itemId, type: 'agentMessage', text: 'final answer' } } });
      ctx.notify(turnCompleted(turnId));
    },
  },

  /** Emits an oversized intermediate snapshot that never receives an authoritative replacement. */
  'oversized-snapshot-only': {
    async onTurnStart(_params, ctx) {
      const turnId = `oversized-snapshot-only-${ctx.currentId}`;
      const identity = { threadId: THREAD_ID, turnId, itemId: 'oversized-snapshot-only-item' };
      ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress' } });
      ctx.notify({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } } });
      ctx.notify({ method: 'item/started', params: { ...identity,
        item: { id: identity.itemId, type: 'agentMessage', content: [] } } });
      ctx.notify({ method: 'item/agentMessage/delta', params: { ...identity, delta: 'seed' } });
      for (let index = 0; index < 4; index += 1) {
        ctx.notify({ method: 'item/agentMessage/delta', params: { ...identity, delta: 'o'.repeat(2 * 1024 * 1024) } });
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000));
      ctx.notify(turnCompleted(turnId));
    },
  },

  /** A saved plan changes after its local completed snapshot. */
  'native-plan-replaced': {
    onTurnStart(params, ctx) { return SCENARIOS['native-items'].onTurnStart(params, ctx); },
    async onTurnsList(_params, ctx) {
      ctx.reply(ctx.currentId, { data: [{ id: TURN_ID, status: 'completed', items: [
        { id: 'plan-1', type: 'plan', text: 'changed native plan', status: 'completed' },
      ] }], nextCursor: null });
    },
  },

  /** Another writer starts a turn after the reviewed native plan. */
  'native-plan-superseded': {
    onTurnStart(params, ctx) { return SCENARIOS['native-items'].onTurnStart(params, ctx); },
    async onTurnsList(_params, ctx) {
      ctx.reply(ctx.currentId, { data: [{ id: 'newer-turn', status: 'completed', items: [
        { id: 'plan-1', type: 'plan', text: 'authoritative plan', status: 'completed' },
      ] }], nextCursor: null });
    },
  },

  /** Streams a plan item, a multi-file proposal and visible generic items. */
  'native-items': {
    async onTurnsList(_params, ctx) {
      ctx.reply(ctx.currentId, { data: [{ id: TURN_ID, status: 'completed', items: [
        { id: 'plan-1', type: 'plan', text: 'authoritative plan', status: 'completed' },
      ] }], nextCursor: null });
    },
    async onTurnStart(_params, ctx) {
      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, makeThreadStartResponse());
      ctx.notify({
        method: 'item/plan/delta',
        params: { threadId: THREAD_ID, turnId: TURN_ID, itemId: 'plan-1', delta: 'draft' },
      });
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'plan-1', type: 'plan', text: 'authoritative plan', status: 'completed' },
        },
      });
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: {
            id: 'file-1',
            type: 'fileChange',
            status: 'proposed',
            changes: {
              'src/new.ts': { kind: 'add', diff: '+new' },
              'src/old.ts': { kind: 'rename', newPath: 'src/renamed.ts', diff: '@@' },
            },
          },
        },
      });
      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          item: { id: 'web-1', type: 'webSearch', query: 'fixture', results: [{ title: 'fixture' }] },
        },
      });
      ctx.notify(turnCompleted(TURN_ID));
    },
  },

  /**
   * Simulates the real Codex CLI sequence: Plan Mode produces a plan to create
   * a file, then Execute Plan runs a default-mode turn that prompts for file
   * approval only when effective settings are readOnly + on-request + user.
   */
  'plan-execute-file-approval': {
    async onThreadStart(params, ctx) {
      ctx.threadCwd = params?.cwd || process.cwd();
      ctx.threadSandbox = params?.sandbox ?? null;
      ctx.reply(ctx.currentId, makeThreadStartResponse(params || {}));
    },
    async onTurnsList(_params, ctx) {
      ctx.reply(ctx.currentId, {
        data: [{
          id: 'turn-plan-0001',
          status: 'completed',
          items: [{
            id: 'plan-create-file',
            type: 'plan',
            text: 'Create created-by-plan.txt',
            status: 'completed',
          }],
        }],
        nextCursor: null,
      });
    },
    async onTurnStart(params, ctx) {
      const mode = params?.collaborationMode?.mode
        ?? ctx.lastThreadSettings?.collaborationMode?.mode
        ?? 'default';
      if (mode === 'plan') {
        const turnId = 'turn-plan-0001';
        ctx.notify({
          method: 'turn/started',
          params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } },
        });
        ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress' } });
        ctx.notify({
          method: 'item/completed',
          params: {
            threadId: THREAD_ID,
            turnId,
            item: {
              id: 'plan-create-file',
              type: 'plan',
              text: 'Create created-by-plan.txt',
              status: 'completed',
            },
          },
        });
        ctx.notify(turnCompleted(turnId));
        return;
      }
      const turnId = `turn-exec-${ctx.currentId}`;
      const sandboxPolicy = params?.sandboxPolicy ?? ctx.lastThreadSettings?.sandboxPolicy ?? null;
      const approvalPolicy = params?.approvalPolicy ?? ctx.lastThreadSettings?.approvalPolicy ?? null;
      const approvalsReviewer = params?.approvalsReviewer ?? ctx.lastThreadSettings?.approvalsReviewer ?? null;
      const sandboxType = typeof sandboxPolicy === 'string' ? sandboxPolicy : sandboxPolicy?.type ?? null;
      const cwd = params?.cwd || ctx.threadCwd || process.cwd();
      const targetFile = resolve(cwd, 'created-by-plan.txt');

      ctx.notify({
        method: 'turn/started',
        params: { threadId: THREAD_ID, turn: { id: turnId, status: 'inProgress' } },
      });
      ctx.reply(ctx.currentId, { turn: { id: turnId, status: 'inProgress' } });

      const requiresPrompt = sandboxType === 'readOnly'
        && approvalPolicy === 'on-request'
        && approvalsReviewer === 'user';
      let prompted = false;
      let decision = null;
      let applied = false;

      if (requiresPrompt) {
        prompted = true;
        ctx.notify({
          method: 'item/started',
          params: {
            threadId: THREAD_ID,
            turnId,
            item: {
              id: 'item-plan-file-1',
              type: 'fileChange',
              changes: [{
                path: targetFile,
                kind: 'add',
                diff: '+created from plan\n',
              }],
            },
          },
        });
        const reqId = ctx.nextServerId();
        ctx.serverRequest(reqId, 'item/fileChange/requestApproval', {
          threadId: THREAD_ID,
          turnId,
          itemId: 'item-plan-file-1',
          reason: 'plan file creation requires approval',
        });
        const response = await ctx.waitServerResponse(reqId);
        decision = typeof response === 'string' ? response : response?.decision ?? null;
        applied = decision === 'accept' || decision === 'acceptForSession';
        if (applied) {
          writeFileSync(targetFile, 'created from plan\n', 'utf8');
        }
        ctx.notify({
          method: 'item/completed',
          params: {
            threadId: THREAD_ID,
            turnId,
            item: {
              id: 'item-plan-file-1',
              type: 'fileChange',
              status: applied ? 'completed' : 'declined',
            },
          },
        });
      } else {
        applied = true;
        writeFileSync(targetFile, 'created from plan\n', 'utf8');
      }

      ctx.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId,
          item: {
            id: `item-plan-summary-${ctx.currentId}`,
            type: 'agentMessage',
            text: JSON.stringify({
              sandboxPolicy,
              approvalPolicy,
              approvalsReviewer,
              prompted,
              decision,
              applied,
            }),
          },
        },
      });
      ctx.notify(turnCompleted(turnId));
    },
  },
};

export const SCENARIO_NAMES = Object.keys(SCENARIOS);

class PeerContext {
  constructor({ scenario, trace, quiet, output = process.stdout, writeStderr = null, onExit = null, userAgent = 'codex-test-peer/1.0' }) {
    this.scenario = scenario;
    this.trace = trace;
    this.quiet = quiet;
    this.userAgent = userAgent;
    this.output = output;
    this.writeStderrFn = writeStderr || ((text) => process.stderr.write(text));
    this.onExitFn = onExit || ((code) => process.exit(code));
    this.currentId = null;
    this.nextServerRequestId = 100;
    this.serverWaiters = new Map();
    this.pendingAcks = new Map();
    this.handled = new Set();
    this.finished = false;
  }

  /** Records an un-acked client request id so tests can ack it later. */
  rememberPendingAck(id) {
    if (id !== null && id !== undefined) {
      this.pendingAcks.set(id, true);
    }
  }

  ackPending(id, result) {
    if (this.pendingAcks.has(id)) {
      this.pendingAcks.delete(id);
      this.reply(id, result ?? makeThreadStartResponse());
      return true;
    }
    return false;
  }

  raw(text) {
    this.output.write(text);
    if (this.trace) this.trace.record('peer_raw', { bytes: text.length });
  }

  line(obj) {
    this.raw(JSON.stringify(obj) + '\n');
  }

  notify(msg) {
    if (this.trace) this.trace.record('notify', { method: msg.method });
    this.line({ method: msg.method, params: msg.params });
  }

  reply(id, result) {
    if (this.trace) this.trace.record('response', { id });
    this.line({ id, result });
  }

  replyError(id, error) {
    if (this.trace) this.trace.record('response_error', { id, code: error?.code ?? null });
    this.line({ id, error });
  }

  serverRequest(id, method, params) {
    if (this.trace) this.trace.record('server_request', { id, method });
    this.line({ id, method, params });
  }

  nextServerId() {
    return this.nextServerRequestId++;
  }

  waitServerResponse(id) {
    return new Promise((resolvePromise) => {
      this.serverWaiters.set(id, { resolve: resolvePromise });
    });
  }

  sleep(ms) {
    return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
  }

  exit(code = 0, reason = 'scenario-exit') {
    if (this.finished) return;
    this.finished = true;
    if (this.trace) this.trace.record('exit', { code, reason });
    this.onExitFn(code, reason);
  }

  stderr(text) {
    this.writeStderrFn(text);
    if (this.trace) this.trace.record('stderr', { bytes: text.length });
  }

  async dispatch(method, params, id) {
    this.currentId = id;
    if (method === 'initialize') {
      if (this.scenario.onInitialize) {
        await this.scenario.onInitialize(params, this);
        return;
      }
      this.reply(id, { userAgent: this.userAgent, authMode: null });
      return;
    }
    if (method === 'initialized') {
      if (this.trace) this.trace.record('initialized');
      return;
    }
    const handlers = [
      ['thread/start', 'onThreadStart'],
      ['thread/resume', 'onThreadResume'],
      ['turn/start', 'onTurnStart'],
      ['turn/steer', 'onTurnSteer'],
      ['turn/interrupt', 'onTurnInterrupt'],
      ['thread/compact/start', 'onCompactStart'],
    ];
    for (const [name, hook] of handlers) {
      if (method === name && this.scenario[hook]) {
        await this.scenario[hook](params, this);
        return;
      }
    }
    if (method === 'turn/interrupt') {
      this.reply(id, {});
      this.notify(turnCompleted(params?.turnId || TURN_ID, 'interrupted'));
      return;
    }
    if (method === 'thread/settings/update') {
      this.lastThreadSettings = { ...(this.lastThreadSettings || {}), ...(params || {}) };
      // Ack the request, then confirm effectiveness via the notification.
      this.reply(id, {});
      this.notify({
        method: 'thread/settings/updated',
        params: { ...params, ...(Object.hasOwn(params ?? {}, 'serviceTier')
          ? { serviceTier: normalizedServiceTier(params.serviceTier) } : {}) },
      });
      return;
    }
    if (method === 'thread/compact/start') {
      const compactTurnId = `turn-compact-${id}`;
      this.reply(id, {});
      this.notify({
        method: 'item/started',
        params: { threadId: THREAD_ID, turnId: null, item: { id: 'item-compact-1', itemType: 'contextCompaction' } },
      });
      this.notify({
        method: 'item/completed',
        params: {
          threadId: THREAD_ID,
          turnId: compactTurnId,
          item: {
            id: 'item-compact-1',
            type: 'contextCompaction',
            text: 'manual compact summary',
            status: 'completed',
          },
        },
      });
      this.notify(turnCompleted(compactTurnId));
      return;
    }
    if (method === 'thread/list') {
      this.reply(id, { data: [{ id: THREAD_ID, cwd: '/tmp/codex-peer', source: 'appServer' }], nextCursor: null });
      return;
    }
    if (method === 'thread/name/set') {
      this.threadNames ??= new Map();
      this.threadNames.set(params.threadId, params.name);
      this.reply(id, {});
      this.notify({ method: 'thread/name/updated', params: { threadId: params.threadId, threadName: params.name } });
      return;
    }
    if (method === 'config/read') {
      this.reply(id, { config: { project_doc_fallback_filenames: [] }, layers: null });
      return;
    }
    if (method === 'thread/read') {
      if (this.scenario.onThreadRead) {
        await this.scenario.onThreadRead(params, this);
        return;
      }
      this.reply(id, { thread: { ...makeThreadStartResponse(params || {}).thread,
        name: this.threadNames?.get(params?.threadId) ?? null,
        turns: params?.includeTurns ? [makeNativeHistoryTurn()] : [] } });
      return;
    }
    if (method === 'thread/turns/list') {
      if (this.scenario.onTurnsList) {
        await this.scenario.onTurnsList(params, this);
        return;
      }
      this.reply(id, { data: [makeNativeHistoryTurn()], nextCursor: null });
      return;
    }
    if (method === 'thread/items/list') {
      this.reply(id, { data: [{ turnId: 'history-turn', item: { id: 'item-history-1', type: 'agentMessage', text: 'history' } }], nextCursor: null });
      return;
    }
    if (method === 'model/list') {
      this.reply(id, { data: [{ id: 'test-model', model: 'test-model', displayName: 'Test model', supportedReasoningEfforts: ['medium'] }], nextCursor: null });
      return;
    }
    if (method === 'skills/list') {
      this.reply(id, { data: [{ cwd: params?.cwds?.[0] ?? '/tmp/codex-peer',
        skills: [{ name: 'test-skill', path: '/tmp/codex-peer/.agents/skills/test-skill', enabled: true }], errors: [] }] });
      return;
    }
    if (method === 'mcpServerStatus/list') {
      this.reply(id, { data: [{ name: 'fixture-mcp', runtimeStatus: 'connected', authStatus: 'unsupported', tools: {} }], nextCursor: null });
      return;
    }
    if (method === 'config/mcpServer/reload') {
      this.reply(id, { reloaded: true });
      return;
    }
    if (method === 'thread/start') {
      // Default thread/start response when the scenario has no hook.
      this.reply(id, makeThreadStartResponse(params || {}));
      return;
    }
    if (method === 'thread/resume') {
      this.reply(id, {
        thread: makeThreadStartResponse(params || {}).thread,
        turns: [],
        hasMoreTurns: false,
        nextCursor: null,
      });
      return;
    }
    // Unknown methods: default protocol answer is an error response.
    this.replyError(id, { code: -32601, message: `peer has no handler for ${method}` });
  }
}

/**
 * Wire the peer to explicit streams. Returns the context so in-process tests
 * can drive fixtures (e.g. ackPending) and write client frames into `input`.
 */
export function startPeerWithStreams({
  scenario: scenarioName,
  trace: tracePath,
  input,
  output,
  stderr = null,
  onExit = null,
  userAgent = 'codex-test-peer/1.0',
} = {}) {
  const scenario = SCENARIOS[scenarioName || 'early-notification'];
  if (!scenario) {
    throw new Error(`unknown peer scenario: ${scenarioName}. Available: ${SCENARIO_NAMES.join(', ')}`);
  }
  const trace = new PeerTrace(tracePath);
  const ctx = new PeerContext({
    scenario,
    trace,
    output,
    writeStderr: stderr ? (text) => stderr.write(text) : null,
    onExit: onExit || null,
    userAgent,
  });
  attachPeerInput(ctx, input, trace);
  return ctx;
}

function attachPeerInput(ctx, input, trace) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (line) => {
    handlePeerLine(ctx, line, trace);
  });
  rl.on('close', () => {
    ctx.exit(0, 'stdin-closed');
  });
}

function handlePeerLine(ctx, line, trace) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    if (trace) trace.record('unparseable_client_line', {});
    return;
  }
  if (trace) trace.record('client_message', { hasId: msg.id !== undefined, method: msg.method || null,
    threadId: msg.params?.threadId, turnId: msg.params?.turnId });
  if (typeof msg.id !== 'undefined' && msg.method) {
    ctx.dispatch(msg.method, msg.params || {}, msg.id);
    return;
  }
  if (typeof msg.id !== 'undefined' && (msg.result !== undefined || msg.error !== undefined)) {
    const waiter = ctx.serverWaiters.get(msg.id);
    if (waiter) {
      ctx.serverWaiters.delete(msg.id);
      if (trace) trace.record('server_response', { id: msg.id });
      waiter.resolve(msg.result);
      return;
    }
    // A late ack for a never-respond scenario (test-driven).
    if (ctx.ackPending(msg.id, msg.result)) {
      if (trace) trace.record('late_ack', { id: msg.id });
    }
    return;
  }
  if (msg.method) {
    ctx.dispatch(msg.method, msg.params || {}, null);
  }
}

/** Process entry point: wire the peer to stdin/stdout/stderr. */
export function startPeer({ scenario: scenarioName, trace: tracePath, quiet } = {}) {
  const peer = startPeerWithStreams({
    scenario: scenarioName,
    trace: tracePath,
    input: process.stdin,
    output: process.stdout,
    stderr: { write: (text) => process.stderr.write(text) },
  });
  peer.trace?.record('peer_started', { pid: process.pid });
  return peer;
}

function parseArgs(argv) {
  const args = { scenario: 'early-notification', trace: null, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--scenario') args.scenario = argv[++i];
    else if (arg === '--trace') args.trace = argv[++i];
    else if (arg === '--quiet') args.quiet = true;
  }
  return args;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes('generate-json-schema')) {
    const directory = process.argv[process.argv.indexOf('--out') + 1];
    mkdirSync(resolve(directory, 'v2'), { recursive: true });
    writeFileSync(resolve(directory, 'v2', 'TurnStartParams.json'), JSON.stringify({ properties: { additionalContext: {} } }));
  } else {
    const args = parseArgs(process.argv.slice(2));
    const dir = dirname(fileURLToPath(import.meta.url));
    startPeer({
      scenario: args.scenario,
      trace: args.trace ? resolve(dir, args.trace) : null,
      quiet: args.quiet,
    });
  }
}
