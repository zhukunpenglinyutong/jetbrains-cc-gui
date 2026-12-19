import { memo } from 'react';
import type { TFunction } from 'i18next';
import type { ClaudeMessage } from '../../types';
import { formatTime } from '../../utils/helpers';

/** Shared copy icon SVG used by both user and assistant message copy buttons */
const CopyIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path d="M4 4l0 8a2 2 0 0 0 2 2l8 0a2 2 0 0 0 2 -2l0 -8a2 2 0 0 0 -2 -2l-8 0a2 2 0 0 0 -2 2zm2 0l8 0l0 8l-8 0l0 -8z" fill="currentColor" fillOpacity="0.9"/>
    <path d="M2 2l0 8l-2 0l0 -8a2 2 0 0 1 2 -2l8 0l0 2l-8 0z" fill="currentColor" fillOpacity="0.6"/>
  </svg>
);

interface CopyButtonProps {
  className?: string;
  isCopied: boolean;
  onClick: () => void;
  copyLabel: string;
  copySuccessText: string;
}

const CopyButton = memo(function CopyButton({
  className,
  isCopied,
  onClick,
  copyLabel,
  copySuccessText,
}: CopyButtonProps) {
  return (
    <button
      type="button"
      className={`message-copy-btn${className ? ` ${className}` : ''} ${isCopied ? 'copied' : ''}`}
      onClick={onClick}
      title={copyLabel}
      aria-label={copyLabel}
    >
      <span className="copy-icon">
        <CopyIcon />
      </span>
      <span className="copy-tooltip">{copySuccessText}</span>
    </button>
  );
});

/** Quote icon (chat bubble with a right-arrow) used by the message quote button */
const QuoteIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path d="M2 3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6l-3 3v-3H3a1 1 0 0 1-1-1z" fill="currentColor" fillOpacity="0.6"/>
    <path d="M7.5 4.5l2.5 2.5-2.5 2.5M5 7h5" stroke="var(--bg-secondary)" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>
);

interface QuoteButtonProps {
  className?: string;
  isQuoted: boolean;
  onClick: () => void;
  quoteLabel: string;
  quoteSuccessText: string;
}

const QuoteButton = memo(function QuoteButton({
  className,
  isQuoted,
  onClick,
  quoteLabel,
  quoteSuccessText,
}: QuoteButtonProps) {
  return (
    <button
      type="button"
      className={`message-copy-btn message-quote-btn${className ? ` ${className}` : ''} ${isQuoted ? 'copied' : ''}`}
      onClick={onClick}
      title={quoteLabel}
      aria-label={quoteLabel}
    >
      <span className="copy-icon">
        <QuoteIcon />
      </span>
      <span className="copy-tooltip">{quoteSuccessText}</span>
    </button>
  );
});

interface UserMessageHeaderProps {
  messageType: ClaudeMessage['type'];
  timestamp?: string | number;
  hasCopyableText: boolean;
  isQuoted: boolean;
  isCopied: boolean;
  /** The CLI folded this steer into the running turn. */
  isSteered?: boolean;
  /** The steer was dispatched but the CLI has not folded it yet. */
  isSteerPending?: boolean;
  isSteerDeferred?: boolean;
  /**
   * Settled by a backstop (TTL / turn end) rather than a fold receipt: the CLI
   * may never have taken it, so the badge must not claim it was inserted.
   */
  isSteerUnconfirmed?: boolean;
  onQuote: () => void;
  onCopy: () => void;
  t: TFunction;
}

/** Timestamp and copy button for user messages */
export const UserMessageHeader = memo(function UserMessageHeader({
  messageType,
  timestamp,
  hasCopyableText,
  isQuoted,
  isCopied,
  isSteered = false,
  isSteerPending = false,
  isSteerDeferred = false,
  isSteerUnconfirmed = false,
  onQuote,
  onCopy,
  t,
}: UserMessageHeaderProps) {
  if (messageType !== 'user') return null;
  const date = new Date(timestamp ?? NaN);
  const displayTime = formatTime(date);
  return (
    <div className="message-header-row">
      {displayTime && <time className="message-timestamp-header" dateTime={date.toISOString()} title={date.toLocaleString()}>{displayTime}</time>}
      {isSteered && !isSteerUnconfirmed && (
        <span className="message-steer-badge message-steer-badge-delivered">
          {t('chat.steer.badgeSteered', { defaultValue: 'Inserted into this turn' })}
        </span>
      )}
      {isSteerDeferred && (
        <span className="message-steer-badge message-steer-badge-deferred">
          {t('chat.steer.badgeDeferred', { defaultValue: 'Started a separate turn' })}
        </span>
      )}
      {isSteerUnconfirmed && (
        <span className="message-steer-badge message-steer-badge-unconfirmed">
          {t('chat.steer.badgeUnconfirmed', { defaultValue: 'Sent, not confirmed' })}
        </span>
      )}
      {isSteerPending && (
        <span className="message-steer-badge message-steer-badge-pending">
          {t('chat.steer.badgePending', { defaultValue: 'Inserting into this turn…' })}
        </span>
      )}
      {hasCopyableText && (
        <>
          <QuoteButton
            className="message-copy-btn-inline"
            isQuoted={isQuoted}
            onClick={onQuote}
            quoteLabel={t('markdown.quoteMessage', 'Quote message')}
            quoteSuccessText={t('markdown.quoteSuccess', 'Quoted!')}
          />
          <CopyButton
            className="message-copy-btn-inline"
            isCopied={isCopied}
            onClick={onCopy}
            copyLabel={t('markdown.copyMessage')}
            copySuccessText={t('markdown.copySuccess')}
          />
        </>
      )}
    </div>
  );
});

interface AssistantMessageActionsProps {
  messageType: ClaudeMessage['type'];
  isMessageStreaming: boolean;
  hasCopyableText: boolean;
  isQuoted: boolean;
  isCopied: boolean;
  onQuote: () => void;
  onCopy: () => void;
  t: TFunction;
}

/** Copy and quote buttons for assistant messages only */
export const AssistantMessageActions = memo(function AssistantMessageActions({
  messageType,
  isMessageStreaming,
  hasCopyableText,
  isQuoted,
  isCopied,
  onQuote,
  onCopy,
  t,
}: AssistantMessageActionsProps) {
  if (messageType !== 'assistant' || isMessageStreaming || !hasCopyableText) return null;
  return (
    <>
      <QuoteButton
        isQuoted={isQuoted}
        onClick={onQuote}
        quoteLabel={t('markdown.quoteMessage', 'Quote message')}
        quoteSuccessText={t('markdown.quoteSuccess', 'Quoted!')}
      />
      <CopyButton
        isCopied={isCopied}
        onClick={onCopy}
        copyLabel={t('markdown.copyMessage')}
        copySuccessText={t('markdown.copySuccess')}
      />
    </>
  );
});

/** Role label for non-user/assistant messages — hidden for notification types */
export const MessageRoleLabel = memo(function MessageRoleLabel({
  messageType,
}: {
  messageType: ClaudeMessage['type'];
}) {
  if (
    messageType === 'assistant' || messageType === 'user'
    || messageType === 'notification' || messageType === 'task_notification'
  ) {
    return null;
  }
  return (
    <div className="message-role-label">
      {messageType}
    </div>
  );
});
