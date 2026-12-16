import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ClaudeMessage, CodexHistoryPageInfo } from '../types';
import { sendBridgeEvent } from '../utils/bridge';

interface Prompt {
  id: string;
  turn: number;
  text: string;
}

export interface HistorySelection {
  prompt: Prompt;
  messages: ClaudeMessage[];
}

export interface DirectoryPage {
  provider: string;
  revision: number;
  info: CodexHistoryPageInfo;
  loadedIds?: ReadonlySet<string>;
}

const EMPTY: Prompt[] = [];
let serial = 0;

// One transfer per chat window. Each response is local to its request and can
// never enter the stream, the send queue or the normal prepend cursor.
function read(provider: string, sessionId: string, prompt: Prompt | null, done: (rows: unknown[] | null) => void) {
  const requestId = `directory-${Date.now()}-${++serial}`;
  const chunks: string[] = [];
  let expected: number | undefined;
  const timer = window.setTimeout(() => finish(null), 120_000);
  function cancel() {
    window.clearTimeout(timer);
    if (window.receiveHistoryDirectory === receive) delete window.receiveHistoryDirectory;
  }
  function finish(rows: unknown[] | null) {
    cancel();
    done(rows);
  }
  const receive: NonNullable<Window['receiveHistoryDirectory']> = (id, index, count, chunk) => {
    if (id !== requestId || window.receiveHistoryDirectory !== receive) return;
    expected ??= Number(count);
    if (chunks.length !== Number(index) || Number(count) !== expected || !Number.isSafeInteger(expected)
      || expected < 1 || typeof chunk !== 'string') return finish(null);
    chunks.push(chunk);
    if (chunks.length !== expected) return;
    let rows: unknown;
    try { rows = JSON.parse(chunks.join('')); } catch { return finish(null); }
    finish(Array.isArray(rows) ? rows : null);
  };
  window.receiveHistoryDirectory = receive;
  const sent = sendBridgeEvent(prompt ? 'load_history_turn' : 'load_turn_directory', JSON.stringify({
    requestId, provider, sessionId, ...(prompt && { turn: prompt.turn, id: prompt.id }),
  }));
  if (!sent) finish(null);
  return cancel;
}

function validPrompt(value: unknown): value is Prompt {
  const row = value as Prompt | null;
  return !!row && typeof row.id === 'string' && !!row.id && typeof row.text === 'string'
    && Number.isSafeInteger(row.turn) && row.turn >= 0;
}

export function useHistoryDirectory(provider: string, sessionId: string | null, page?: DirectoryPage) {
  const enabled = page?.provider === provider && page.info.sessionId === sessionId && page.info.hasMore;
  const [entries, setEntries] = useState(EMPTY);
  const [selection, setSelection] = useState<HistorySelection | null>(null);
  const [status, setStatus] = useState<'index' | 'turn' | 'failed' | null>(null);
  const cancelRead = useRef<(() => void) | undefined>(undefined);
  const failedTurn = useRef<Prompt | null>(null);
  const [attempt, setAttempt] = useState(0);
  // A native index reads every older page of the thread. Build it only after
  // the directory opens for this conversation.
  const scope = `${provider}:${sessionId}`;
  const [opened, setOpened] = useState<string | null>(null);
  const wanted = page?.info.source !== 'native' || opened === scope;
  const load = useCallback(() => setOpened(scope), [scope]);

  useLayoutEffect(() => {
    failedTurn.current = null;
    setEntries(EMPTY);
    setSelection(null);
    setStatus(null);
    if (!enabled || !sessionId || !wanted) return;
    setStatus('index');
    cancelRead.current = read(provider, sessionId, null, rows => {
      if (!rows || !rows.every(validPrompt)) return setStatus('failed');
      setEntries(rows);
      setStatus(null);
    });
    return () => cancelRead.current?.();
  }, [enabled, wanted, provider, sessionId, page?.revision, attempt]);

  // Normal prepends replace indexed prompts with real messages. Native pages
  // can overlap, so use their IDs rather than subtracting the page size.
  const earlier = useMemo(() => {
    if (!enabled || !page) return EMPTY;
    return page.info.source === 'native'
      ? entries.filter(entry => !page.loadedIds?.has(entry.id))
      : entries.filter(entry => entry.turn < page.info.fromTurn);
  }, [enabled, entries, page]);
  const selectedIndex = useMemo(() => selection ? earlier.indexOf(selection.prompt) : -1, [selection, earlier]);
  const cancel = useCallback(() => {
    if (status === 'turn' || (status === 'failed' && entries.length)) {
      cancelRead.current?.();
      setStatus(null);
    }
  }, [status, entries]);
  const open = useCallback((index: number) => {
    const prompt = earlier[index];
    if (!prompt || !sessionId) return;
    cancelRead.current?.();
    failedTurn.current = null;
    if (selection?.prompt === prompt) {
      setSelection({ ...selection });
      setStatus(null);
      return;
    }
    setStatus('turn');
    cancelRead.current = read(provider, sessionId, prompt, rows => {
      const messages = rows as ClaudeMessage[] | null;
      if (!messages?.some(row => row?.type === 'user' && typeof row.raw === 'object' && row.raw?.uuid === prompt.id)) {
        failedTurn.current = prompt;
        return setStatus('failed');
      }
      setSelection({ prompt, messages });
      setStatus(null);
    });
  }, [earlier, sessionId, provider, selection]);
  const clear = useCallback(() => { cancel(); setSelection(null); }, [cancel]);
  function retry() {
    const index = failedTurn.current ? earlier.indexOf(failedTurn.current) : -1;
    if (index >= 0) open(index);
    else setAttempt(previous => previous + 1);
  }
  return {
    available: !!enabled, earlier, selectedIndex, selection: selectedIndex >= 0 ? selection : null,
    status, load, open, cancel, retry, clear,
  };
}

export type HistoryDirectory = ReturnType<typeof useHistoryDirectory>;
