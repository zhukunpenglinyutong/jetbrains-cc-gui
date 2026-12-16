import { Menu } from '@base-ui/react/menu';
import type { TFunction } from 'i18next';
import type { HistorySessionSummary } from '../../types';
import { stopPropagationHandler } from './historyItemUtils';

export interface HistoryItemActionsProps {
  session: HistorySessionSummary;
  isRegeneratingTitle: boolean;
  isActiveSession: boolean;
  isCopied: boolean;
  isCopyFailed: boolean;
  t: TFunction;
  onEditStart: (sessionId: string, currentTitle: string) => void;
  onExport: (sessionId: string, title: string) => void;
  onDelete: (sessionId: string) => void;
  onFavorite: (sessionId: string) => void;
  onRegenerate: (sessionId: string) => void;
  onCopySessionId: (sessionId: string) => void;
  onConvertToCliSession: (sessionId: string) => void;
}

export function HistoryItemActions({
  session, isRegeneratingTitle, isActiveSession, isCopied, isCopyFailed, t,
  onEditStart, onExport, onDelete, onFavorite, onRegenerate, onCopySessionId, onConvertToCliSession,
}: HistoryItemActionsProps) {
  const { sessionId, title, entrypoint, isFavorited } = session;
  // Only these Claude entrypoints can be rewritten. Never race an active JSONL writer.
  const convertible = session.provider === 'claude' && !isActiveSession && !session.running
    && (entrypoint === 'sdk-cli' || entrypoint === 'claude-vscode');
  const label = t('history.moreActions');
  return (
    <div className="history-action-buttons" onClick={stopPropagationHandler}>
      <Menu.Root modal={false}>
        <Menu.Trigger className="history-more" aria-label={label} title={label}>
          <span className={`codicon ${isRegeneratingTitle ? 'codicon-loading codicon-modifier-spin' : 'codicon-more'}`} />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner align="end" sideOffset={4} className="history-menu-position">
            <Menu.Popup className="history-menu" aria-label={label}>
              <Menu.Item onClick={() => onFavorite(sessionId)}>
                <span className={`codicon ${isFavorited ? 'codicon-star-full' : 'codicon-star-empty'}`} />
                {t(isFavorited ? 'history.unfavoriteSession' : 'history.favoriteSession')}
              </Menu.Item>
              <Menu.Item onClick={() => onEditStart(sessionId, title)}>
                <span className="codicon codicon-edit" />{t('history.editTitle')}
              </Menu.Item>
              {session.provider === 'claude' && !session.hasCustomTitle && (
                <Menu.Item disabled={isRegeneratingTitle} onClick={() => onRegenerate(sessionId)}>
                  <span className={`codicon ${isRegeneratingTitle ? 'codicon-loading codicon-modifier-spin' : 'codicon-refresh'}`} />
                  {t('history.regenerateTitle')}
                </Menu.Item>
              )}
              <Menu.Separator />
              <Menu.Item closeOnClick={false} onClick={() => onCopySessionId(sessionId)}
                title={sessionId} aria-label={t('history.copySessionId')}>
                <span className={`codicon ${isCopied ? 'codicon-check' : isCopyFailed ? 'codicon-error' : 'codicon-copy'}`} />
                <span aria-live="polite">{t(isCopied ? 'history.sessionIdCopied' : isCopyFailed ? 'history.copyFailed' : 'history.copyId')}</span>
                <code>{sessionId.slice(0, 8)}</code>
              </Menu.Item>
              {convertible && (
                <Menu.Item onClick={() => onConvertToCliSession(sessionId)} aria-label={t('history.convertToCliSession')}>
                  <span className="codicon codicon-arrow-swap" />{t('history.convertButton')}
                </Menu.Item>
              )}
              <Menu.Item onClick={() => onExport(sessionId, title)}>
                <span className="codicon codicon-arrow-down" />{t('history.exportSession')}
              </Menu.Item>
              <Menu.Separator />
              <Menu.Item className="history-delete-btn" disabled={session.running}
                title={session.running ? t('history.sessionInUse') : undefined} onClick={() => onDelete(sessionId)}>
                <span className="codicon codicon-trash" />{t('history.deleteSession')}
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
}
