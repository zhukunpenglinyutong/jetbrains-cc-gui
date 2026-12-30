import { handleClaudeCommand } from '../channels/claude-channel.js';
import { handleCodexCommand } from '../channels/codex-channel.js';
import { handleGrokCommand } from '../channels/grok-channel.js';
import { handleZcodeCommand } from '../channels/zcode-channel.js';
import {
  sendMessagePersistent,
  sendMessageWithAttachmentsPersistent,
  preconnectPersistent,
  resetRuntimePersistent,
  getContextUsagePersistent,
} from '../services/claude/persistent-query-service.js';
import {
  sendMessagePersistent as grokSendPersistent,
  preconnectPersistent as grokPreconnectPersistent,
  resetRuntimePersistent as grokResetRuntimePersistent,
  getContextUsagePersistent as grokGetContextUsagePersistent,
  getUsagePersistent as grokGetUsagePersistent,
} from '../services/grok/persistent-acp-service.js';
import {
  sendMessagePersistent as zcodeSendPersistent,
  preconnectPersistent as zcodePreconnectPersistent,
  resetRuntimePersistent as zcodeResetRuntimePersistent,
  getContextUsagePersistent as zcodeGetContextUsagePersistent,
  getUsagePersistent as zcodeGetUsagePersistent,
} from '../services/zcode/persistent-zcode-service.js';
import { sendMessagePersistent as piSendPersistent } from '../services/pi/persistent-pi-service.js';
import { sendMessagePersistent as geminiSendPersistent } from '../services/gemini/persistent-agy-service.js';
import {
  codexSendPersistent,
  codexExecutePlanPersistent,
  codexCompactPersistent,
  codexReviewPersistent,
  codexPreconnectPersistent,
} from '../services/codex/persistent-codex-service.js';

// These handlers and Gemini's signal-aware send expose a provider outcome.
// Other commands report through stdout and a plain done envelope, even if
// their handler returns a value.
const resultHandlers = new Map([
  ['pi.send', piSendPersistent],
  ['claude.send', sendMessagePersistent],
  ['claude.sendWithAttachments', sendMessageWithAttachmentsPersistent],
  ['codex.send', codexSendPersistent],
  ['codex.executePlan', codexExecutePlanPersistent],
  ['codex.compact', codexCompactPersistent],
  ['codex.review', codexReviewPersistent],
]);

const commandHandlers = new Map([
  ['claude.preconnect', preconnectPersistent],
  ['claude.resetRuntime', resetRuntimePersistent],
  ['claude.getContextUsage', getContextUsagePersistent],
  ['grok.getContextUsage', grokGetContextUsagePersistent],
  ['grok.getUsage', grokGetUsagePersistent],
  ['grok.send', grokSendPersistent],
  ['grok.preconnect', grokPreconnectPersistent],
  ['grok.resetRuntime', grokResetRuntimePersistent],
  ['zcode.send', zcodeSendPersistent],
  ['zcode.preconnect', zcodePreconnectPersistent],
  ['zcode.resetRuntime', zcodeResetRuntimePersistent],
  ['zcode.getContextUsage', zcodeGetContextUsagePersistent],
  ['zcode.getUsage', zcodeGetUsagePersistent],
  ['codex.preconnect', codexPreconnectPersistent],
]);

function dispatchChannelCommand(provider, command, stdinData) {
  switch (provider) {
    case 'claude':
      return handleClaudeCommand(command, [], stdinData);
    case 'codex':
      return handleCodexCommand(command, [], stdinData);
    case 'grok':
      return handleGrokCommand(command, [], stdinData);
    case 'zcode':
      return handleZcodeCommand(command, [], stdinData);
    default:
      throw new Error(`Unknown provider: ${provider}`);
  }
}

// Return the original operation without awaiting or wrapping its promise.
// The daemon owns the sole queue, request identity and environment lifetime.
export function startSerialCommand(method, params, signal, sendDaemonEvent) {
  // Parse method: "claude.send" -> provider="claude", command="send"
  const dotIndex = method.indexOf('.');
  if (dotIndex < 0) {
    throw new Error(`Invalid method format: ${method}. Expected "provider.command"`);
  }
  const provider = method.substring(0, dotIndex);
  const command = method.substring(dotIndex + 1);

  // Build stdinData from params (mimics what channel-manager.js does)
  const stdinData = { ...params };
  delete stdinData.env; // env is handled separately

  if (method === 'gemini.send') {
    // The monitor outlives the request. Keep its epoch without retaining the prompt or attachments.
    const { runtimeSessionEpoch } = stdinData;
    const operation = geminiSendPersistent(stdinData, {
      signal,
      onBackgroundTasks: (sessionId, tasks) => sendDaemonEvent('task_event', {
        sessionId,
        runtimeSessionEpoch,
        taskEvent: { subtype: 'gemini_background_tasks_changed', session_id: sessionId, tasks },
      }),
    });
    return { provider, operation, returnsResult: true };
  }
  const resultHandler = resultHandlers.get(method);
  if (resultHandler) {
    return { provider, operation: resultHandler(stdinData), returnsResult: true };
  }
  const handler = commandHandlers.get(method);
  const operation = handler
    ? handler(stdinData)
    : dispatchChannelCommand(provider, command, stdinData);
  return { provider, operation, returnsResult: false };
}
