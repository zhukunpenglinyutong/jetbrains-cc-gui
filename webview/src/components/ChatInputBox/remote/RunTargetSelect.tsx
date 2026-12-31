import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useDropdownPosition } from '../../../hooks/useDropdownPosition';
import type { SshConnection } from '../../../types/sshConnection';
import { remoteTargetsStore } from '../../sshConnections/remoteTargetsStore';
import { SshConnectionDialog } from '../../sshConnections/SshConnectionDialog';

const RELATIVE_INLINE_BLOCK_STYLE: React.CSSProperties = { position: 'relative', display: 'inline-block' };
const CHEVRON_ICON_STYLE: React.CSSProperties = { fontSize: '10px', marginLeft: '2px' };
const DROPDOWN_STYLE: React.CSSProperties = {
  position: 'absolute',
  bottom: '100%',
  marginBottom: '4px',
  zIndex: 10000,
  maxWidth: 'calc(100vw - 16px)',
  minWidth: '240px',
  overflowX: 'hidden',
};
const OPTION_INFO_STYLE: React.CSSProperties = { display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, overflow: 'hidden' };
const OPTION_TEXT_STYLE: React.CSSProperties = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' };

/** `user@host:/dir`, with the port only when it is not 22. */
export function describeConnection(connection: SshConnection): string {
  const port = connection.port && connection.port !== 22 ? `:${connection.port}` : '';
  return `${connection.user}@${connection.host}${port} · ${connection.remoteDir}`;
}

/**
 * "Runs on" picker: run the Claude session on this machine or on a saved SSH
 * connection. The choice is made before the first message and kept afterwards,
 * because the session's transcript lives on the machine it ran on.
 */
export const RunTargetSelect = () => {
  const { t } = useTranslation();
  const state = useSyncExternalStore(remoteTargetsStore.subscribe, remoteTargetsStore.getSnapshot);
  const [isOpen, setIsOpen] = useState(false);
  const [dialog, setDialog] = useState<{ open: boolean; connection: SshConnection | null }>({ open: false, connection: null });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const { positionedStyle, recalculate } = useDropdownPosition({
    buttonRef,
    dropdownRef,
    preferredAlignment: 'right',
  });

  useEffect(() => {
    remoteTargetsStore.refresh();
  }, []);

  const selected = state.connections.find((connection) => connection.id === state.selectedId) ?? null;
  // A deleted connection still shows as remote, so a send fails loudly instead of running here.
  const isRemote = state.selectedId !== '';
  const label = selected ? selected.name : isRemote ? t('remoteTarget.missing') : t('remoteTarget.local');

  const handleToggle = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    const nextOpen = !isOpen;
    setIsOpen(nextOpen);
    if (nextOpen) {
      // The lock changes when the first message is sent; read it fresh.
      remoteTargetsStore.refresh();
      recalculate();
    }
  }, [isOpen, recalculate]);

  const handleSelect = useCallback((connectionId: string) => {
    if (state.locked) return;
    remoteTargetsStore.select(connectionId);
    setIsOpen(false);
  }, [state.locked]);

  const openDialog = useCallback((connection: SshConnection | null) => {
    setIsOpen(false);
    setDialog({ open: true, connection });
  }, []);

  const closeDialog = useCallback(() => setDialog({ open: false, connection: null }), []);

  const handleSaved = useCallback((connection: SshConnection, isNew: boolean) => {
    setDialog({ open: false, connection: null });
    if (isNew && !state.locked) {
      remoteTargetsStore.select(connection.id);
    }
  }, [state.locked]);

  const handleDelete = useCallback((connection: SshConnection) => {
    setDialog({ open: false, connection: null });
    remoteTargetsStore.remove(connection.id);
  }, []);

  useEffect(() => {
    if (!isOpen) return undefined;
    let armed = false;
    const timer = setTimeout(() => { armed = true; }, 0);
    const handleClickOutside = (e: MouseEvent) => {
      if (!armed) return;
      if (
        dropdownRef.current && !dropdownRef.current.contains(e.target as Node)
        && buttonRef.current && !buttonRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen]);

  useLayoutEffect(() => {
    if (isOpen) recalculate();
  }, [isOpen, recalculate, state.connections.length]);

  const optionKeyDown = (action: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      action();
    }
  };

  const title = isRemote
    ? t('remoteTarget.runsOnRemote', { target: selected ? describeConnection(selected) : label })
    : t('remoteTarget.runsOnLocal');

  return (
    <div style={RELATIVE_INLINE_BLOCK_STYLE}>
      <button
        ref={buttonRef}
        className={`selector-button${isRemote ? ' run-target-remote' : ''}`}
        onClick={handleToggle}
        title={title}
        data-testid="run-target-button"
      >
        <span className={`codicon ${isRemote ? 'codicon-remote' : 'codicon-device-desktop'}`} />
        <span className="selector-button-text">{label}</span>
        <span className={`codicon codicon-chevron-${isOpen ? 'up' : 'down'}`} style={CHEVRON_ICON_STYLE} />
      </button>

      {isOpen && (
        <div ref={dropdownRef} className="selector-dropdown run-target-dropdown" style={{ ...DROPDOWN_STYLE, ...positionedStyle }}>
          <div className="run-target-heading">{t('remoteTarget.runsOn')}</div>
          {state.locked && (
            <div className="run-target-locked" data-testid="run-target-locked">
              <span className="codicon codicon-lock-small" />
              {t('remoteTarget.locked')}
            </div>
          )}

          <div
            data-testid="run-target-option-local"
            className={`selector-option ${!isRemote ? 'selected' : ''} ${state.locked ? 'disabled' : ''}`}
            role="button"
            tabIndex={0}
            aria-disabled={state.locked}
            onClick={() => handleSelect('')}
            onKeyDown={optionKeyDown(() => handleSelect(''))}
          >
            <span className="codicon codicon-device-desktop" />
            <div style={OPTION_INFO_STYLE}>
              <span style={OPTION_TEXT_STYLE}>{t('remoteTarget.local')}</span>
              <span className="mode-description" style={OPTION_TEXT_STYLE}>{t('remoteTarget.localDescription')}</span>
            </div>
            {!isRemote && <span className="codicon codicon-check check-mark" />}
          </div>

          {state.connections.length > 0 && <div className="run-target-heading">{t('remoteTarget.sshConnections')}</div>}
          {state.connections.map((connection) => {
            const isSelected = connection.id === state.selectedId;
            return (
              <div
                key={connection.id}
                data-testid={`run-target-option-${connection.id}`}
                className={`selector-option run-target-option ${isSelected ? 'selected' : ''} ${state.locked ? 'disabled' : ''}`}
                role="button"
                tabIndex={0}
                aria-disabled={state.locked}
                title={describeConnection(connection)}
                onClick={() => handleSelect(connection.id)}
                onKeyDown={optionKeyDown(() => handleSelect(connection.id))}
              >
                <span className="codicon codicon-terminal" />
                <div style={OPTION_INFO_STYLE}>
                  <span style={OPTION_TEXT_STYLE}>{connection.name}</span>
                  <span className="mode-description" style={OPTION_TEXT_STYLE}>{describeConnection(connection)}</span>
                </div>
                <button
                  type="button"
                  className="run-target-edit"
                  data-testid={`run-target-edit-${connection.id}`}
                  title={t('remoteTarget.edit')}
                  aria-label={t('remoteTarget.edit')}
                  onClick={(e) => {
                    e.stopPropagation();
                    openDialog(connection);
                  }}
                >
                  <span className="codicon codicon-edit" />
                </button>
                {isSelected && <span className="codicon codicon-check check-mark" />}
              </div>
            );
          })}

          <div className="run-target-divider" />
          <div
            data-testid="run-target-add"
            className="selector-option"
            role="button"
            tabIndex={0}
            onClick={() => openDialog(null)}
            onKeyDown={optionKeyDown(() => openDialog(null))}
          >
            <span className="codicon codicon-add" />
            <span>{t('remoteTarget.add')}</span>
          </div>
        </div>
      )}

      <SshConnectionDialog
        isOpen={dialog.open}
        connection={dialog.connection}
        onClose={closeDialog}
        onSaved={handleSaved}
        onDelete={handleDelete}
      />
    </div>
  );
};

export default RunTargetSelect;
