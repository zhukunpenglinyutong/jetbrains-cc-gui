/**
 * Devin channel command handler – keeps Devin-specific logic separated.
 * Devin has no npm SDK: every command drives a short-lived `devin acp`
 * (Agent Client Protocol over stdio) child.
 */
import { sendMessage as devinSendMessage } from '../services/devin/message-service.js';
import { emitSendError, isNonEmptySessionId } from '../utils/marker-protocol.js';
import { isDevinMode } from '../services/devin/devin-utils.js';
import { listModels as devinListModels } from '../services/devin/models-service.js';
import {
  deleteSession as devinDeleteSession,
  getSessionMessages as devinGetSessionMessages,
  listSessions as devinListSessions,
} from '../services/devin/history-service.js';

/**
 * Execute a Devin command.
 * @param {string} command
 * @param {string[]} args
 * @param {object|null} stdinData
 */
export async function handleDevinCommand(command, args, stdinData) {
  if (['listSessions', 'getSessionMessages', 'deleteSession'].includes(command)) {
    if (typeof stdinData?.cwd !== 'string' || !stdinData.cwd.trim()) {
      throw new Error(`Devin ${command} requires the project directory on stdin.`);
    }
    if (command !== 'listSessions' && !isNonEmptySessionId(stdinData.sessionId)) {
      throw new Error(`Devin ${command} requires a valid sessionId.`);
    }
  }
  switch (command) {
    case 'send': {
      // The IDE sends a complete envelope. Never reconstruct a lost follow-up
      // from empty positional arguments or silently default its permissions.
      if (!['message', 'sessionId', 'cwd', 'permissionMode'].every(key => typeof stdinData?.[key] === 'string')
          || !stdinData.cwd.trim() || !isDevinMode(stdinData.permissionMode)
          || (!stdinData.message.trim() && !stdinData.attachments?.length)
          || (stdinData.sessionId !== '' && !isNonEmptySessionId(stdinData.sessionId))
          || ['model', 'reasoningEffort'].some(key => key in stdinData && typeof stdinData[key] !== 'string')
          || ('attachments' in stdinData && !Array.isArray(stdinData.attachments))) {
        emitSendError('Missing or invalid Devin chat input on stdin.', 'Devin');
        return;
      }
      await devinSendMessage(stdinData);
      break;
    }

    case 'listModels':
      await devinListModels({ cwd: stdinData?.cwd || args[0] || '' });
      break;

    case 'listSessions': {
      console.log(JSON.stringify(await devinListSessions(stdinData.cwd)));
      break;
    }

    case 'getSessionMessages': {
      const messages = await devinGetSessionMessages(stdinData.sessionId, stdinData.cwd);
      console.log(JSON.stringify({ success: true, messages }));
      break;
    }

    case 'deleteSession': {
      console.log(JSON.stringify(await devinDeleteSession(stdinData.sessionId, stdinData.cwd)));
      break;
    }

    default:
      throw new Error(`Unknown Devin command: ${command}`);
  }
}

export function getDevinCommandList() {
  return ['send', 'listModels', 'listSessions', 'getSessionMessages', 'deleteSession'];
}
