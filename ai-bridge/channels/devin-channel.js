/**
 * Devin channel command handler – keeps Devin-specific logic separated.
 * Devin has no npm SDK: every command drives a short-lived `devin acp`
 * (Agent Client Protocol over stdio) child.
 */
import { sendMessage as devinSendMessage } from '../services/devin/message-service.js';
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
  switch (command) {
    case 'send': {
      const input = stdinData && stdinData.message !== undefined
        ? stdinData
        : { message: args[0], sessionId: args[1], cwd: args[2], model: args[3], reasoningEffort: args[4] };
      await devinSendMessage({
        message: input.message ?? '',
        sessionId: input.sessionId || '',
        cwd: input.cwd || '',
        model: input.model || '',
        reasoningEffort: input.reasoningEffort || '',
        permissionMode: input.permissionMode || '',
        attachments: input.attachments || [],
      });
      break;
    }

    case 'listModels':
      await devinListModels({ cwd: stdinData?.cwd || args[0] || '' });
      break;

    case 'listSessions': {
      const cwd = stdinData?.cwd || args[0] || process.cwd();
      console.log(JSON.stringify(await devinListSessions(cwd)));
      break;
    }

    case 'getSessionMessages': {
      const sessionId = stdinData?.sessionId || args[0] || '';
      const cwd = stdinData?.cwd || args[1] || process.cwd();
      if (!sessionId) throw new Error('getSessionMessages requires sessionId');
      const messages = await devinGetSessionMessages(sessionId, cwd);
      console.log(JSON.stringify({ success: true, messages }));
      break;
    }

    case 'deleteSession': {
      const sessionId = stdinData?.sessionId || args[0] || '';
      if (!sessionId) throw new Error('deleteSession requires sessionId');
      console.log(JSON.stringify(await devinDeleteSession(sessionId, stdinData?.cwd || args[1] || '')));
      break;
    }

    default:
      throw new Error(`Unknown Devin command: ${command}`);
  }
}

export function getDevinCommandList() {
  return ['send', 'listModels', 'listSessions', 'getSessionMessages', 'deleteSession'];
}
