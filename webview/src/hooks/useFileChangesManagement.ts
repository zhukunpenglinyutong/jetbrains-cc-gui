import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { ClaudeMessage, ToolResultBlock } from '../types';
import { debugLog } from '../utils/debug';
import { readFileReviewReceipt, type FileReviewOrigin } from '../utils/fileReviewReceipt';
import { getRetiredTranscriptSessionId, getSessionTransitionPending, getTranscriptIdentity, getTranscriptSnapshot,
  subscribeTranscript } from '../utils/sessionTransitionState';
import { isAsyncAgentInput } from '../utils/subagentResult';
import { AGENT_TOOL_NAMES, isToolName, normalizeToolName } from '../utils/toolConstants';
import { acknowledgedAgentKey } from './useFileChanges';

/** localStorage prefix for the edit operations acknowledged via Keep All (per session). */
const CONFIRMED_EDITS_PREFIX = 'confirmed-edits-';
/**
 * Superseded Keep All baselines from earlier releases. Both were position-based
 * (a raw array index, then a message identity) and cannot be mapped onto a
 * rebuilt transcript, so they are dropped rather than read back.
 */
const LEGACY_BASELINE_PREFIXES = ['keep-all-base-', 'keep-all-anchor-'] as const;

/** Cap on remembered operation fingerprints per session (oldest are dropped). */
const MAX_CONFIRMED_EDITS = 1000;

export interface UseFileChangesManagementOptions {
  currentSessionId: string | null;
  currentSessionIdRef: RefObject<string | null>;
  currentProviderRef?: RefObject<string>;
  messages: ClaudeMessage[];
  currentProvider?: string;
  fileChangesRef?: RefObject<FileChange[]>;
  getContentBlocks: (message: ClaudeMessage) => any[];
  findToolResult: (toolUseId?: string, messageIndex?: number) => ToolResultBlock | null;
}

export interface FileChange {
  filePath: string;
  operations?: { editKey?: string; ledgerKey?: string }[];
}

/**
 * Read a persisted string list from localStorage, ignoring anything malformed.
 * Shared by the codex review checkpoint and the Claude Keep All acknowledgements
 * — an unreadable list cannot prove that an operation was reviewed, so it reads
 * back empty.
 */
function readReviewCheckpoint(storageKey: string): string[] {
  try {
    const entries = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(entries) && entries.every(entry => typeof entry === 'string') ? entries : [];
  } catch {
    return [];
  }
}

function collectReviewEditKeys(files: FileChange[]): string[] {
  return files.flatMap(file => (file.operations ?? [])
    .flatMap(op => {
      const key = op.editKey ?? op.ledgerKey;
      return key ? [key] : [];
    }));
}

function collectCodexLedgerKeys(files: FileChange[]): string[] {
  return files.flatMap(file => (file.operations ?? []).flatMap(op => op.ledgerKey ? [op.ledgerKey] : []));
}

/**
 * Normalize operation keys passed by the UI. A tagged bridge receipt is
 * validated as a whole by readFileReviewReceipt before it reaches this handler.
 */
function sanitizeReviewKeys(reviewedKeys?: unknown): string[] | undefined {
  if (!Array.isArray(reviewedKeys)) return undefined;
  return reviewedKeys.filter((key): key is string => typeof key === 'string' && key.length > 0);
}

function sameStringArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Merge two acknowledgement lists, keeping order and dropping duplicates. */
function mergeAcknowledged(existing: string[], added: string[]): string[] {
  const merged = new Set(existing);
  for (const key of added) {
    merged.add(key);
  }
  let next = Array.from(merged);
  if (next.length > MAX_CONFIRMED_EDITS) {
    next = next.slice(next.length - MAX_CONFIRMED_EDITS);
  }
  return next;
}

/**
 * Drop the per-file Apply/Reject marks for a session. Keep All acknowledges the
 * whole session so far, so those marks must go with it — the restore effect
 * would otherwise bring them back on the next load and hide later edits to the
 * same file behind a file the user once accepted.
 */
function clearPersistedProcessedFiles(sessionId: string | null): void {
  if (!sessionId) return;
  try {
    localStorage.removeItem(`processed-files-${sessionId}`);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Manages file change tracking: processedFiles, the Keep All acknowledgements,
 * undo/discard handlers, diff result callbacks, and session state restore.
 */
export function useFileChangesManagement({
  currentSessionId,
  currentSessionIdRef,
  currentProviderRef,
  messages,
  currentProvider = 'claude',
  fileChangesRef,
  getContentBlocks,
  findToolResult,
}: UseFileChangesManagementOptions) {
  const transcriptIdentity = useSyncExternalStore(subscribeTranscript, getTranscriptIdentity);
  // List of processed file paths (filtered from fileChanges after Apply/Reject, persisted to localStorage)
  const [processedFiles, setProcessedFiles] = useState<string[]>([]);
  // Ledger keys the user already reviewed (codex), dropped from the ledger before it is built
  const [ignoredLedgerKeys, setIgnoredLedgerKeys] = useState<string[]>([]);
  const ignoredKeysRef = useRef<string[]>([]);
  // Acknowledgements made before the session had an ID to persist them under.
  const pendingConfirmedEditsRef = useRef<{ keys: string[]; transcriptIdentity: string; provider: string } | null>(null);
  const reviewCodexEdits = useCallback((keys: string[], sessionId: string | null = currentSessionId) => {
    if (keys.length === 0) return;
    const targetsCurrent = currentProvider === 'codex' && sessionId === currentSessionId;
    const previous = targetsCurrent ? ignoredKeysRef.current
      : sessionId ? readReviewCheckpoint(`codex-reviewed-edits-${sessionId}`) : [];
    const next = [...new Set<string>([...previous, ...keys])];
    if (sameStringArray(previous, next)) return;
    if (targetsCurrent) {
      ignoredKeysRef.current = next;
      setIgnoredLedgerKeys(next);
      pendingConfirmedEditsRef.current = sessionId ? null : { keys: next, transcriptIdentity, provider: currentProvider };
    }
    if (sessionId) {
      try { localStorage.setItem(`codex-reviewed-edits-${sessionId}`, JSON.stringify(next)); } catch { /* Private storage. */ }
    }
  }, [currentProvider, currentSessionId, transcriptIdentity]);

  // Fingerprints of the edit operations the user acknowledged via Keep All.
  //
  // Keep All marks a moment in time, and the only thing that survives a session
  // reload intact is the operations themselves: the transcript is rebuilt from
  // the backend snapshot and is not isomorphic to the live-assembled array
  // (history can carry messages the live array did not have, after the point
  // that was "last" at Keep All time), so neither an array index nor a message
  // identity can delimit it.
  const [confirmedEdits, setConfirmedEdits] = useState<string[]>([]);

  // Keep All reads the committed transcript when the user acknowledges it.
  const messagesRef = useRef(messages);
  useLayoutEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Ref to always hold the latest acknowledged list, so handlers can compute and
  // persist the next list outside of the state updater.
  const confirmedEditsRef = useRef(confirmedEdits);

  const confirmedEditKeys = useMemo(() => new Set(confirmedEdits), [confirmedEdits]);

  // Ref to always hold the latest processedFiles list, so handlers can compute
  // and persist the next list outside of the state updater.
  const processedFilesRef = useRef(processedFiles);

  const rememberEdits = useCallback((operationKeys: string[], sessionId: string | null, targetsCurrent: boolean) => {
    if (operationKeys.length === 0) return;
    const storageKey = sessionId ? `${CONFIRMED_EDITS_PREFIX}${sessionId}` : null;
    const previous = targetsCurrent ? confirmedEditsRef.current
      : storageKey ? readReviewCheckpoint(storageKey) : [];
    const next = mergeAcknowledged(previous, operationKeys);
    if (targetsCurrent) {
      confirmedEditsRef.current = next;
      setConfirmedEdits(prev => (sameStringArray(prev, next) ? prev : next));
      pendingConfirmedEditsRef.current = sessionId ? null : { keys: next, transcriptIdentity, provider: currentProvider };
    }
    if (storageKey) {
      try {
        localStorage.setItem(storageKey, JSON.stringify(next));
      } catch (e) {
        console.error('Failed to persist reviewed edits:', e);
      }
    }
  }, [currentProvider, transcriptIdentity]);

  const markFilesProcessed = useCallback((filePaths: string[], sessionId: string | null, targetsCurrent: boolean) => {
    if (!filePaths.length) return;
    const prev = targetsCurrent ? processedFilesRef.current
      : sessionId ? readReviewCheckpoint(`processed-files-${sessionId}`) : [];
    const newList = [...new Set([...prev, ...filePaths])];
    if (sameStringArray(prev, newList)) return;

    if (targetsCurrent) {
      processedFilesRef.current = newList;
      setProcessedFiles(newList);
    }

    // Persist to localStorage
    if (sessionId) {
      try {
        localStorage.setItem(
          `processed-files-${sessionId}`,
          JSON.stringify(newList)
        );
      } catch (e) {
        console.error('Failed to persist processed files:', e);
      }
    }
  }, []);

  // An anonymous review can adopt the backend ID while its transcript is still current.
  const resolveReviewSession = useCallback((origin?: FileReviewOrigin): string | null | undefined => {
    if (!origin) return currentSessionId;
    if (origin.sessionId !== null) return origin.sessionId;
    const transcript = getTranscriptSnapshot();
    // A late reply from a cleared transcript still belongs to the session it became.
    if (origin.transcriptIdentity !== undefined && origin.transcriptIdentity !== transcript.identity) {
      return getRetiredTranscriptSessionId(origin.transcriptIdentity);
    }
    if (origin.provider !== (currentProviderRef?.current ?? currentProvider)) return undefined;
    if (origin.transcriptIdentity !== undefined) return transcript.firstSessionId;
    return currentSessionIdRef.current === null && currentSessionId === null ? null : undefined;
  }, [currentSessionId, currentSessionIdRef, currentProvider, currentProviderRef]);

  // Tagged Diff results carry frozen keys. Legacy callbacks can use the current ledger.
  const handleUndoFile = useCallback((filePath: string, reviewedKeys?: string[], origin?: FileReviewOrigin) => {
    const sessionId = resolveReviewSession(origin);
    if (sessionId === undefined) return;
    const provider = origin?.provider ?? currentProvider;
    const targetsCurrent = sessionId === currentSessionId && provider === currentProvider;
    const keys = sanitizeReviewKeys(reviewedKeys);
    const files = () => (fileChangesRef?.current ?? []).filter(file => file.filePath === filePath);
    if (provider === 'codex') {
      reviewCodexEdits(keys ?? (targetsCurrent ? collectCodexLedgerKeys(files()) : []), sessionId);
    } else if (provider === 'gemini') {
      rememberEdits(keys ?? (targetsCurrent ? collectReviewEditKeys(files()) : []), sessionId, targetsCurrent);
    } else if (origin && keys !== undefined) {
      rememberEdits(keys, sessionId, targetsCurrent);
    } else {
      markFilesProcessed([filePath], sessionId, targetsCurrent);
    }
  }, [resolveReviewSession, currentSessionId, currentProvider, fileChangesRef, reviewCodexEdits, rememberEdits, markFilesProcessed]);

  // A batch receipt may contain only the files Java was able to restore.
  const handleDiscardAll = useCallback((files: FileChange[], origin?: FileReviewOrigin) => {
    const sessionId = resolveReviewSession(origin);
    if (sessionId === undefined) return;
    const provider = origin?.provider ?? currentProvider;
    const targetsCurrent = sessionId === currentSessionId && provider === currentProvider;
    if (provider === 'codex') {
      reviewCodexEdits(collectCodexLedgerKeys(files), sessionId);
    } else if (provider === 'gemini') {
      rememberEdits(collectReviewEditKeys(files), sessionId, targetsCurrent);
    } else {
      const keys = files.flatMap(file => (file.operations ?? []).flatMap(op => op.editKey ? [op.editKey] : []));
      rememberEdits(keys, sessionId, targetsCurrent);
      markFilesProcessed(files.filter(file => !file.operations?.some(op => op.editKey)).map(file => file.filePath),
        sessionId, targetsCurrent);
    }
  }, [resolveReviewSession, currentSessionId, currentProvider, reviewCodexEdits, rememberEdits, markFilesProcessed]);

  // Callback for Keep All - acknowledge the given operations so the ledger
  // rebuilds without them (the remaining changes start from a fresh baseline).
  const confirmEdits = useCallback((operationKeys: string[]) => {
    processedFilesRef.current = [];
    setProcessedFiles([]);
    // Keep All acknowledges the session's work as a whole, so the per-file
    // Apply/Reject marks go with it. Cleared before any early return below:
    // a Keep All with nothing new to acknowledge still clears those marks.
    clearPersistedProcessedFiles(currentSessionIdRef.current);

    // Read the id from the ref: a freshly created session receives its id from
    // the backend asynchronously, so the state value can still be stale here.
    rememberEdits(operationKeys, currentSessionIdRef.current, true);
  }, [currentSessionIdRef, rememberEdits]);

  // Callback for Keep All - acknowledge everything the ledger currently holds, so
  // the ledger rebuilds from whatever comes after. Codex records the ledger keys
  // it reviewed; Claude records each operation's content fingerprint (editKey,
  // see editOperationKey), because a transcript position cannot survive a
  // session reload. Reads fileChangesRef (the unfiltered ledger) so files
  // already handled one by one via Apply/Reject are acknowledged too.
  const handleKeepAll = useCallback(() => {
    if (transcriptIdentity !== getTranscriptIdentity() || getSessionTransitionPending() || currentSessionIdRef.current !== currentSessionId
      || (currentProviderRef && currentProviderRef.current !== currentProvider)) return false;
    const files = fileChangesRef?.current ?? [];
    if (currentProvider === 'codex') {
      reviewCodexEdits(collectCodexLedgerKeys(files));
      return true;
    }
    const keys = collectReviewEditKeys(files);
    // A finished agent's sidechain is only fetched once its card is expanded, so
    // its edits may be missing from the ledger; acknowledge the agent itself.
    // shortcut: background agents are skipped because their end is not known here;
    // their unfetched edits still show up later, track task notifications to cover them.
    messagesRef.current.forEach((message, index) => {
      if (message.type !== 'assistant') return;
      for (const block of getContentBlocks(message)) {
        if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue;
        const toolName = normalizeToolName(block.name ?? '');
        if (!isToolName(toolName, AGENT_TOOL_NAMES)) continue;
        const result = findToolResult(block.id, index);
        if (result && !isAsyncAgentInput(block.input, toolName, result)) keys.push(acknowledgedAgentKey(block.id));
      }
    });
    confirmEdits(keys);
    return true;
  }, [transcriptIdentity, currentSessionId, currentSessionIdRef, currentProvider, currentProviderRef, fileChangesRef,
    reviewCodexEdits, confirmEdits, getContentBlocks, findToolResult]);

  const acknowledgeLegacyDiff = (filePath: string) => {
    if (transcriptIdentity === getTranscriptIdentity() && currentSessionIdRef.current === currentSessionId && !getSessionTransitionPending()
      && (!currentProviderRef || currentProviderRef.current === currentProvider)) handleUndoFile(filePath);
  };
  const removeFileFromEdits = useEffectEvent(acknowledgeLegacyDiff);
  const handleDiffReceipt = useEffectEvent((jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      const { filePath, action, error } = data;
      if (typeof filePath !== 'string' || !filePath || (action !== 'APPLY' && action !== 'REJECT')) return;

      const receipt = readFileReviewReceipt(data);
      if (receipt === null) return;
      if (error != null) {
        console.error('[InteractiveDiff] Error:', error);
        if (typeof error === 'string' && (!receipt || (resolveReviewSession(receipt) === currentSessionIdRef.current
          && receipt.provider === (currentProviderRef?.current ?? currentProvider)))) {
          window.addToast?.(error, 'error');
        }
        return;
      }
      if (receipt) handleUndoFile(filePath, receipt.ledgerKeys, receipt);
      else acknowledgeLegacyDiff(filePath);
      debugLog(`[InteractiveDiff] ${action} changes to:`, filePath);
    } catch {
      // JSON parse failed, ignore
    }
  });

  // Register window callbacks for editable diff operations from Java backend
  useEffect(() => {
    // Handle remove file from edits list (legacy callback)
    window.handleRemoveFileFromEdits = (jsonStr: string) => {
      try {
        const data = JSON.parse(jsonStr);
        const filePath = data.filePath;
        if (typeof filePath === 'string' && filePath.length > 0) {
          removeFileFromEdits(filePath);
        }
      } catch {
        // JSON parse failed, ignore
      }
    };

    window.handleDiffResult = (jsonStr: string) => handleDiffReceipt(jsonStr);

    return () => {
      delete window.handleRemoveFileFromEdits;
      delete window.handleDiffResult;
    };
  }, []);

  // Persist at the bridge's assignment boundary. React can batch the first ID
  // and a later clear into one render, losing the outgoing transcript's ID.
  useLayoutEffect(() => subscribeTranscript(() => {
    const pending = pendingConfirmedEditsRef.current;
    if (!pending) return;
    const { identity, firstSessionId } = getTranscriptSnapshot();
    if (pending.transcriptIdentity !== identity) {
      pendingConfirmedEditsRef.current = null;
      return;
    }
    if (!firstSessionId || (currentProviderRef && currentProviderRef.current !== pending.provider)) return;
    pendingConfirmedEditsRef.current = null;
    try {
      const key = pending.provider === 'codex' ? `codex-reviewed-edits-${firstSessionId}`
        : `${CONFIRMED_EDITS_PREFIX}${firstSessionId}`;
      const existing = readReviewCheckpoint(key);
      const keys = pending.provider === 'codex' ? [...new Set([...existing, ...pending.keys])]
        : mergeAcknowledged(existing, pending.keys);
      localStorage.setItem(key, JSON.stringify(keys));
    } catch (e) {
      console.error('Failed to persist reviewed edits:', e);
    }
  }), [currentProviderRef]);

  // Restore the current ledger before bridge receipts can observe the new session.
  useLayoutEffect(() => {
    let nextProcessed: string[] = [];
    let nextIgnored: string[] = [];
    let nextConfirmed: string[] = [];

    if (currentSessionId) {
      if (currentProvider === 'codex') {
        nextIgnored = readReviewCheckpoint(`codex-reviewed-edits-${currentSessionId}`);
      } else {
        // Cleanup old localStorage entries to prevent infinite growth. The session
        // being opened is never evicted, or its Keep All would be lost on this load.
        // shortcut: other sessions go in browser key order, not least recently used;
        // store a timestamp per entry if users start losing marks of recent sessions.
        // Superseded position-based baselines are dropped for every session: they
        // cannot be mapped onto a rebuilt transcript and are never read back.
        const MAX_STORED_SESSIONS = 50;
        const ownKeys = new Set([`processed-files-${currentSessionId}`, `${CONFIRMED_EDITS_PREFIX}${currentSessionId}`]);
        try {
          const storedKeys = Object.keys(localStorage);
          storedKeys.filter((key) => LEGACY_BASELINE_PREFIXES.some((prefix) => key.startsWith(prefix)))
            .forEach((key) => localStorage.removeItem(key));
          const keysToCheck = storedKeys.filter((key) => (
            key.startsWith('processed-files-') || key.startsWith(CONFIRMED_EDITS_PREFIX)
          ));
          if (keysToCheck.length > MAX_STORED_SESSIONS) {
            keysToCheck.filter((key) => !ownKeys.has(key))
              .slice(0, keysToCheck.length - MAX_STORED_SESSIONS)
              .forEach((key) => localStorage.removeItem(key));
          }
        } catch {
          // Ignore cleanup errors
        }

        nextProcessed = readReviewCheckpoint(`processed-files-${currentSessionId}`);
        nextConfirmed = readReviewCheckpoint(`${CONFIRMED_EDITS_PREFIX}${currentSessionId}`);
      }
    }

    processedFilesRef.current = nextProcessed;
    setProcessedFiles(prev => (sameStringArray(prev, nextProcessed) ? prev : nextProcessed));
    ignoredKeysRef.current = nextIgnored;
    setIgnoredLedgerKeys(prev => (sameStringArray(prev, nextIgnored) ? prev : nextIgnored));
    confirmedEditsRef.current = nextConfirmed;
    setConfirmedEdits(prev => (sameStringArray(prev, nextConfirmed) ? prev : nextConfirmed));
  }, [currentSessionId, currentProvider, transcriptIdentity]);

  return {
    processedFiles,
    ignoredLedgerKeys,
    confirmedEditKeys,
    handleUndoFile,
    handleDiscardAll,
    handleKeepAll,
    confirmEdits,
  };
}
