import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CliCardDetails } from './CliCardMeta';
import DshCardHeader from './DshCardHeader';
import DshMoreMenu from './DshMoreMenu';
import DshStatusBadge from './DshStatusBadge';
import type { DshStateKey, DshStatusPayload } from './dshTypes';
import { useCliMetaOverflow } from './useCliMetaOverflow';
import styles from './style.module.less';

/**
 * DSH host connection card (Settings → CLI).
 *
 * Talks to the Java DshHostHandler:
 *   sendToJava('get_dsh_status')  → window.updateDshStatus(json)
 *   sendToJava('start_dsh_host')  → window.updateDshStatus(json)
 *   sendToJava('stop_dsh_host')   → window.updateDshStatus(json)
 *   sendToJava('save_dsh_settings:<json>') → persists {autoStart} etc.
 *
 * DSH (DeepSeek Harness) runs as one persistent local `dsh web` host; the
 * plugin adopts an already-running host and never kills adopted processes.
 */

const DSH_STATUS_TIMEOUT_MS = 30_000;

const sendToJava = (message: string) => {
  if (window.sendToJava) {
    window.sendToJava(message);
  }
};

const parsePayload = (dataOrStr: string | DshStatusPayload): DshStatusPayload | null => {
  if (typeof dataOrStr !== 'string') {
    return dataOrStr && typeof dataOrStr === 'object' ? dataOrStr : null;
  }
  try {
    return JSON.parse(dataOrStr) as DshStatusPayload;
  } catch {
    return null;
  }
};

interface DshConnectionCardProps {
  /** Nested under the DeepSeek Harness group — role row, not a second product. */
  nested?: boolean;
}

const DshConnectionCard = ({ nested = false }: DshConnectionCardProps) => {
  const { t } = useTranslation();
  const [status, setStatus] = useState<DshStatusPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCommand = useRef<'get_dsh_status' | 'start_dsh_host'>('get_dsh_status');

  const clearPendingTimeout = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const request = useCallback(
    (command: 'get_dsh_status' | 'start_dsh_host' | 'stop_dsh_host') => {
      clearPendingTimeout();
      // Only an explicit start can be retried as a start. A failed stop or
      // status check must never cause a host to be launched.
      retryCommand.current = command === 'start_dsh_host' ? command : 'get_dsh_status';
      setBusy(true);
      sendToJava(command);
      timeoutRef.current = setTimeout(() => {
        timeoutRef.current = null;
        setBusy(false);
      }, DSH_STATUS_TIMEOUT_MS);
    },
    [clearPendingTimeout],
  );

  useEffect(() => {
    const previous = window.updateDshStatus;
    window.updateDshStatus = (dataOrStr) => {
      clearPendingTimeout();
      const parsed = parsePayload(dataOrStr);
      if (parsed) {
        // Lifecycle replies omit the CLI probe. Keep only installation facts,
        // allowing each reply to replace the connection, ownership and error.
        setStatus((prev) => parsed.installed === undefined && prev
          ? { installed: prev.installed, version: prev.version, bin: prev.bin, ...parsed }
          : parsed);
      }
      setBusy(false);
      previous?.(dataOrStr as string);
    };
    request('get_dsh_status');
    return () => {
      window.updateDshStatus = previous;
      clearPendingTimeout();
    };
  }, [request, clearPendingTimeout]);

  const toggleAutoStart = useCallback(
    (next: boolean) => {
      retryCommand.current = 'get_dsh_status';
      sendToJava(`save_dsh_settings:${JSON.stringify({ autoStart: next })}`);
      setStatus((prev) =>
        prev ? { ...prev, settings: { ...prev.settings, autoStart: next } } : prev,
      );
    },
    [],
  );

  const origin = status?.origin || '';
  const ownership = status?.ownership;

  let stateKey: DshStateKey;
  if (!status) {
    stateKey = 'checking';
  } else if (status.hostRunning) {
    stateKey = 'connected';
  } else if (status.installed === false) {
    stateKey = 'notInstalled';
  } else if (status.error) {
    stateKey = 'connectionFailed';
  } else {
    stateKey = 'notRunning';
  }

  const retry = stateKey === 'connectionFailed';
  const canOpenWebUi = stateKey === 'connected' && Boolean(origin);
  const canStop = stateKey === 'connected' && ownership === 'spawned';
  const hint = t('settings.cli.dsh.hint');
  const rowHint = nested ? t('settings.cli.dsh.rowHint') : hint;
  const connectedModel = [status?.describe?.provider, status?.describe?.model].filter(Boolean).join('/');
  const connectedDetails = stateKey === 'connected' && origin ? [origin, connectedModel].filter(Boolean).join(' · ') : '';
  const meta = connectedDetails || status?.error || rowHint;
  const detailText = connectedDetails || status?.error || hint;
  const disclosure = useCliMetaOverflow(meta, detailText !== meta);

  return (
    <div
      className={styles.hostRow}
      data-testid="dsh-host-card"
    >
      <div className={styles.cliRow}>
        <DshCardHeader
          nested={nested}
          status={status}
          meta={meta}
          fullTooltip={detailText}
          disclosure={disclosure}
        />

        <div className={styles.cliActions}>
          <DshStatusBadge busy={busy} stateKey={stateKey} ownership={ownership} />

          {stateKey === 'notRunning' || retry ? (
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy}
              onClick={() => request(retry ? retryCommand.current : 'start_dsh_host')}
            >
              <span className={`codicon ${retry ? 'codicon-refresh' : 'codicon-play'}`} aria-hidden="true" />
              {retry ? t('common.retry') : t('settings.cli.dsh.startHost')}
            </button>
          ) : null}

          <DshMoreMenu
            busy={busy}
            status={status}
            origin={origin}
            canOpenWebUi={canOpenWebUi}
            canStop={canStop}
            onStopHost={() => request('stop_dsh_host')}
            onToggleAutoStart={toggleAutoStart}
          />
        </div>
      </div>
      <CliCardDetails id={disclosure.detailsId} expanded={disclosure.expanded} description={detailText} />
    </div>
  );
};

export default DshConnectionCard;
