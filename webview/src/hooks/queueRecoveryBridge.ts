import { sendBridgeEvent } from '../utils/bridge';
import type { QueuedMessage } from './useMessageQueue';
import type { Attachment } from '../components/ChatInputBox/types';

export interface QueueBackup {
  owner: string;
  revision: number;
  items: (QueuedMessage & { dispatching?: boolean; error?: string })[];
}

export interface QueueRecoveryReply {
  owner?: string;
  candidates?: QueueBackup[];
  items?: QueuedMessage[];
  revision?: number;
  blobHash?: string;
}

interface Request {
  action: string;
  provider: string;
  sessionId: string | null;
  owner?: string;
  revision?: number;
  items?: unknown[];
  sourceOwners?: string[];
  itemId?: string;
  attachment?: Attachment;
}

/** Each request listens before dispatch; late replies belong only to its originating page. */
export function queueRecoveryRequest(request: Request): Promise<QueueRecoveryReply> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const finish = (error?: string, reply?: QueueRecoveryReply) => {
      window.removeEventListener('queue-recovery-response', receive);
      clearTimeout(timer);
      if (error) reject(new Error(error));
      else resolve(reply ?? {});
    };
    const receive = (event: Event) => {
      const value: unknown = (event as CustomEvent<unknown>).detail;
      if (!value || typeof value !== 'object') return;
      const reply = value as QueueRecoveryReply & { requestId?: string; ok?: boolean; error?: string };
      if (reply.requestId !== requestId) return;
      finish(reply.ok ? undefined : reply.error ?? 'QUEUE_BACKUP_FAILED', reply);
    };
    const timer = setTimeout(() => finish('QUEUE_BACKUP_TIMEOUT'), 30000);
    window.addEventListener('queue-recovery-response', receive);
    if (!sendBridgeEvent('queue_recovery', JSON.stringify({ ...request, requestId }))) finish('QUEUE_BRIDGE_UNAVAILABLE');
  });
}
