import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { FileChangeSummary } from '../types/fileChanges';
import { sendBridgeEvent, showEditableDiff, undoFileChanges } from '../utils/bridge';
import { readFileReviewReceipt, type FileReviewOrigin } from '../utils/fileReviewReceipt';
import { getFileName } from '../utils/helpers';
import { getSessionTransitionPending, getTranscriptIdentity, getTranscriptSnapshot, subscribeTranscript } from '../utils/sessionTransitionState';

interface FileUndoOptions {
  sessionId: string | null;
  provider: string;
  sessionIdRef: RefObject<string | null>;
  providerRef: RefObject<string>;
  onUndoFile: (filePath: string, keys: string[], origin: FileReviewOrigin) => void;
  onUndoFiles: (files: FileChangeSummary[], origin: FileReviewOrigin) => void;
}

interface PendingUndo {
  kind: 'file' | 'batch';
  origin: FileReviewOrigin;
  files: FileChangeSummary[];
}

function readResult(json: string): Record<string, unknown> | null {
  try {
    const result: unknown = JSON.parse(json);
    return result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const nextRequestId = () => globalThis.crypto?.randomUUID?.() ?? `undo-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const batchFilePayload = ({ filePath, status, operations }: FileChangeSummary) => ({ filePath, status, operations });
function isCurrentOrigin(origin: FileReviewOrigin, sessionId: string | null, provider: string, transcript: ReturnType<typeof getTranscriptSnapshot>): boolean {
  return origin.provider === provider
    && (origin.sessionId === null && origin.transcriptIdentity !== undefined
      ? origin.transcriptIdentity === transcript.identity && (transcript.firstSessionId === null || transcript.firstSessionId === sessionId)
      : origin.sessionId === sessionId);
}

/** Keep submitted undo requests and native Diff receipts alive while the chat view is hidden. */
export function useFileUndo({ sessionId, provider, sessionIdRef, providerRef, onUndoFile, onUndoFiles }: FileUndoOptions) {
  const { t } = useTranslation();
  const transcript = useSyncExternalStore(subscribeTranscript, getTranscriptSnapshot);
  const transcriptIdentity = transcript.identity;
  const pending = useRef(new Map<string, PendingUndo>());
  const [requests, setRequests] = useState<PendingUndo[]>([]);

  const publishRequests = useCallback(() => {
    setRequests([...pending.current.values()]);
  }, []);
  // Even across sessions, only one request can change a given file at a time.
  const undoingFiles = useMemo(() => new Set(requests.flatMap(request => request.files.map(file => file.filePath))), [requests]);
  const isDiscardingAll = requests.some(request =>
    request.kind === 'batch' && isCurrentOrigin(request.origin, sessionId, provider, transcript));
  const origin = useMemo<FileReviewOrigin>(() => sessionId === null
    ? { sessionId, provider, transcriptIdentity } : { sessionId, provider }, [sessionId, provider, transcriptIdentity]);

  // Java may switch the binding before React commits the new chat. Old
  // confirmations must never send paths against the new working directory.
  const canSubmit = useCallback(
    () => transcriptIdentity === getTranscriptIdentity()
      && !getSessionTransitionPending() && sessionIdRef.current === sessionId && providerRef.current === provider,
    [transcriptIdentity, sessionIdRef, providerRef, sessionId, provider],
  );

  const openDiff = useCallback((file: FileChangeSummary) => {
    if (canSubmit()) {
      showEditableDiff(file.filePath, file.operations, file.status, origin.transcriptIdentity);
    }
  }, [canSubmit, origin]);

  const submit = useCallback((kind: PendingUndo['kind'], files: FileChangeSummary[]) => {
    if (!files.length || !canSubmit()) return;
    const paths = new Set(files.map(file => file.filePath));
    for (const request of pending.current.values()) {
      if (request.kind === 'batch' && isCurrentOrigin(request.origin, sessionId, provider, transcript)) return;
      if (request.files.some(file => paths.has(file.filePath))) return;
    }
    const requestId = nextRequestId();
    pending.current.set(requestId, { kind, origin, files });
    publishRequests();
    const { filePath, status, operations } = files[0];
    const sent = kind === 'file' ? undoFileChanges(filePath, status, operations, requestId)
      : sendBridgeEvent('undo_all_file_changes', JSON.stringify({ requestId, files: files.map(batchFilePayload) }));
    if (!sent) {
      pending.current.delete(requestId);
      publishRequests();
      window.addToast?.(t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' }), 'error');
    }
  }, [canSubmit, origin, sessionId, provider, transcript, publishRequests, t]);

  const undoFile = useCallback((file: FileChangeSummary) => submit('file', [file]), [submit]);
  const discardFiles = useCallback((files: FileChangeSummary[]) => submit('batch', files), [submit]);

  const shouldReport = (origin: FileReviewOrigin) => !getSessionTransitionPending()
    && isCurrentOrigin(origin, sessionIdRef.current, providerRef.current, getTranscriptSnapshot());

  const settle = (kind: PendingUndo['kind'], result: Record<string, unknown> | null): PendingUndo | undefined => {
    let id: string | undefined;
    if (result && Object.hasOwn(result, 'requestId')) {
      if (typeof result.requestId !== 'string') return;
      id = result.requestId;
    } else {
      // Legacy and unreadable replies can only settle an unambiguous request.
      for (const [candidate, request] of pending.current) {
        if (request.kind !== kind || (kind === 'file' && result && request.files[0].filePath !== result.filePath)) continue;
        if (id !== undefined) return;
        id = candidate;
      }
    }
    if (id === undefined) return;
    const request = pending.current.get(id);
    if (request?.kind !== kind) return;
    pending.current.delete(id);
    publishRequests();
    return request;
  };

  const reportFileUndo = (filePath: string, success: boolean, error: unknown, origin: FileReviewOrigin) => {
    if (!shouldReport(origin)) return;
    if (success) {
      window.addToast?.(t('statusPanel.undoSuccess', { fileName: getFileName(filePath) }), 'success');
    } else {
      window.addToast?.(t('statusPanel.undoFailed', { error: typeof error === 'string' ? error : 'Unknown error' }), 'error');
    }
  };

  const receiveUndoResult = useEffectEvent((json: string) => {
    const result = readResult(json);
    // Native Diff rejection has its own receipt and can never settle a row undo.
    if (result && !Object.hasOwn(result, 'requestId')) {
      const receipt = readFileReviewReceipt(result);
      if (receipt === null || typeof result.filePath !== 'string' || !result.filePath || typeof result.success !== 'boolean') return;
      if (receipt) {
        if (result.success) onUndoFile(result.filePath, receipt.ledgerKeys, receipt);
        reportFileUndo(result.filePath, result.success, result.error, receipt);
        return;
      }
    }
    const request = settle('file', result);
    if (!request || !result) return;
    const filePath = request.files[0].filePath;
    const success = result.success === true && result.filePath === filePath;
    if (success) onUndoFiles(request.files, request.origin);
    reportFileUndo(filePath, success, result.error, request.origin);
  });

  const receiveDiscardResult = useEffectEvent((json: string) => {
    const result = readResult(json);
    if (result && !Object.hasOwn(result, 'requestId') && typeof result.success !== 'boolean') return;
    const request = settle('batch', result);
    if (!request || !result) return;

    const restored = new Set(Array.isArray(result.successfulFiles) ? result.successfulFiles : []);
    const reviewed = result.success === true ? request.files
      : result.success === false ? request.files.filter(file => restored.has(file.filePath)) : [];
    if (reviewed.length) onUndoFiles(reviewed, request.origin);
    if (!shouldReport(request.origin)) return;
    if (result.success === true) {
      window.addToast?.(t('statusPanel.discardAllSuccess'), 'success');
    } else {
      window.addToast?.(t('statusPanel.discardAllFailed', { error: typeof result.error === 'string' ? result.error : 'Unknown error' }), 'error');
    }
  });

  useEffect(() => {
    window.onUndoFileResult = (json) => receiveUndoResult(json);
    window.onUndoAllFileResult = (json) => receiveDiscardResult(json);
    return () => {
      delete window.onUndoFileResult;
      delete window.onUndoAllFileResult;
    };
  }, []);

  return { undoingFiles, isDiscardingAll, openDiff, undoFile, discardFiles, transcriptIdentity };
}
