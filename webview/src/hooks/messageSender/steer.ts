import { useCallback } from 'react';
import { unsupportedCodexAttachment } from '../../components/ChatInputBox/utils/codexAttachments';
import { restoreQuotes } from '../../components/ChatInputBox/utils/quoteRegistry';
import { sendBridgeEvent } from '../../utils/bridge';
import { messageText } from '../../utils/claudeMessageText';
import { isCodexModelSwitchPending } from '../../utils/codexModelSwitch';
import { getSessionTransitionPending, isTabRecoveryPending } from '../../utils/sessionTransitionState';
import type { MessageDispatchResult, QueuedMessage } from '../useMessageQueue';
import type { UseMessageSenderOptions } from '../useMessageSender';
import { bridgeAttachments, fileTagsFromReferences, notifyBridgeUnavailable } from './bridge';

// Mirrors SessionHandler.MAX_STEER_TEXT_CHARS. Ordinary turns have a separate limit.
const MAX_STEER_TEXT_CHARS = 200_000;

/**
 * Identity a steer is dispatched under (contract 2.1). The steerId is the
 * webview-generated attempt id that every layer must echo back unchanged.
 */
export interface SteerMessageOptions {
  steerId: string;
  /** Codex requires the session id supplied by the current capability reply. */
  sessionId?: string;
  /** Required for Codex and captured from the current turn's capability reply. */
  runtimeSessionEpoch?: string;
  /**
   * Native thread/turn captured from the capability probe at click time. A
   * stale pair makes the daemon refuse instead of writing into a later turn.
   */
  threadId?: string;
  turnId?: string;
}

/**
 * Inject a queued message into the live turn instead of waiting for the
 * turn to finish.
 *
 * The text is built exactly like `executeMessage` does, but the quotes are
 * restored from the queued item's snapshot first: the input prunes quote
 * tokens once the message leaves it, so without `restoreQuotes` a steered
 * message would reach the CLI with its quoted code replaced by an empty
 * string (R2-4).
 *
 * This path deliberately does not touch the loading state or add an
 * optimistic bubble: the running turn keeps streaming, and the transcript
 * row is owned by the steer receipt flow.
 */
export function useSteerMessage({ addToast, t, currentProvider, tabRecoveryApplied }: UseMessageSenderOptions) {
  return useCallback((
    item: QueuedMessage,
    opts: SteerMessageOptions,
  ): MessageDispatchResult => {
    if (isTabRecoveryPending(tabRecoveryApplied) || getSessionTransitionPending()
      || (currentProvider === 'codex' && isCodexModelSwitchPending())) return 'blocked';
    // The input pruned these once the message left it; restore before the
    // tokens are expanded or the quote text becomes an empty string (R2-4).
    restoreQuotes(item.quotes);
    const text = messageText(item.content, currentProvider === 'claude' ? item.fileReferences : undefined);
    if (text.length > MAX_STEER_TEXT_CHARS) {
      addToast(t('chat.steer.rejected.message_too_large'), 'warning');
      return 'blocked';
    }
    const attachments = item.attachments;
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

    if (!text && !hasAttachments) return 'handled';

    if (currentProvider === 'codex') {
      const unsupported = unsupportedCodexAttachment(attachments);
      if (unsupported) {
        addToast(t('chat.codexImageRequired', { file: unsupported.fileName }), 'warning');
        return 'blocked';
      }
      // turn/steer acknowledges skill identities without loading the instructions.
      if (item.skills?.length) {
        addToast(t('chat.steer.rejected.skill_requires_turn'), 'info');
        return 'blocked';
      }
    }
    const fileTags = item.fileTags ?? fileTagsFromReferences(item.fileReferences ?? {});
    const payload = JSON.stringify({
      steerId: opts.steerId,
      ...(currentProvider === 'codex' ? { provider: currentProvider } : {}),
      ...(currentProvider === 'codex' && fileTags.length ? { fileTags } : {}),
      text,
      ...bridgeAttachments(attachments),
      sessionId: opts.sessionId ?? '',
      runtimeSessionEpoch: opts.runtimeSessionEpoch ?? '',
      ...(opts.threadId ? { threadId: opts.threadId } : {}),
      ...(opts.turnId ? { turnId: opts.turnId } : {}),
    });
    if (!sendBridgeEvent('steer_message', payload)) {
      // Without the bridge no receipt can ever arrive, so fail here instead of
      // leaving the row waiting on a timer.
      notifyBridgeUnavailable({ addToast, t });
      return 'blocked';
    }
    return 'started';
  }, [addToast, t, currentProvider, tabRecoveryApplied]);
}
