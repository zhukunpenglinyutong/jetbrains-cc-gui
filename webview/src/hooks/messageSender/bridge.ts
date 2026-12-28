import type { Attachment } from '../../components/ChatInputBox/types';
import type { UseMessageSenderOptions } from '../useMessageSender';

export type SenderNotifications = Pick<UseMessageSenderOptions, 'addToast' | 't'>;

export function notifyBridgeUnavailable({ addToast, t }: SenderNotifications) {
  addToast(t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' }), 'error');
}

// Context requests and optimistic turns use the same request ID format.
export function createMessageRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `context-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Drop local IDs without altering the order or contents of the files. */
export function bridgeAttachments(attachments?: Attachment[]) {
  if (!Array.isArray(attachments) || !attachments.length) return {};
  return {
    attachments: attachments.map(({ fileName, mediaType, data }) => ({ fileName, mediaType, data })),
  };
}

export function fileTagsFromReferences(references: Record<string, string>) {
  return Object.entries(references).map(([displayPath, absolutePath]) => ({ displayPath, absolutePath }));
}
